import * as crypto from 'crypto'
import * as fs from 'fs'
import * as http from 'http'
import * as os from 'os'
import * as path from 'path'
import {AddressInfo} from 'net'
import {
  uploadConcurrency,
  uploadFileToS3
} from '../src/internal/uploadUtils.js'

const MiB = 1024 * 1024

interface PutServer {
  urls: string[]
  bodies: Map<number, Buffer>
  started: () => number
  maxInFlight: () => number
  close: () => Promise<void>
}

// Answers PUT /<piece> after delayMs with ETag "etag-<piece>", or with failStatus for failPiece.
async function putServer(
  pieces: number,
  delayMs: number,
  failPiece?: number,
  failStatus = 500
): Promise<PutServer> {
  const bodies = new Map<number, Buffer>()
  let started = 0
  let inFlight = 0
  let maxInFlight = 0
  const server = http.createServer((req, res) => {
    const piece = Number(req.url?.slice(1))
    started++
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    const parts: Buffer[] = []
    req.on('data', (b: Buffer) => parts.push(b))
    req.on('end', () => {
      setTimeout(() => {
        inFlight--
        if (piece === failPiece) {
          res.statusCode = failStatus
          res.end()
          return
        }
        bodies.set(piece, Buffer.concat(parts))
        res.setHeader('ETag', `"etag-${piece}"`)
        res.end()
      }, delayMs)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const {port} = server.address() as AddressInfo
  return {
    urls: Array.from(
      {length: pieces},
      (_, i) => `http://127.0.0.1:${port}/${i + 1}`
    ),
    bodies,
    started: () => started,
    maxInFlight: () => maxInFlight,
    close: async () =>
      new Promise<void>(resolve => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
}

let dir: string
let archive: string
let fake: PutServer | undefined

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pieces-'))
  archive = path.join(dir, 'cache.tzst')
})

afterEach(async () => {
  await fake?.close()
  fake = undefined
  fs.rmSync(dir, {recursive: true, force: true})
})

test('every piece is uploaded with its bytes, sixteen at a time', async () => {
  const body = crypto.randomBytes(40 * 64 * 1024 + 123)
  fs.writeFileSync(archive, body)
  fake = await putServer(40, 50)

  const parts = await uploadFileToS3(fake.urls, archive)

  expect(parts.map(p => p.PartNumber)).toEqual(
    Array.from({length: 40}, (_, i) => i + 1)
  )
  expect(parts.map(p => p.ETag)).toEqual(
    Array.from({length: 40}, (_, i) => `"etag-${i + 1}"`)
  )
  const pieceSize = Math.ceil(body.length / 40)
  const uploaded = Buffer.concat(
    Array.from({length: 40}, (_, i) => fake!.bodies.get(i + 1)!)
  )
  expect(Buffer.compare(uploaded, body)).toBe(0)
  expect(fake.bodies.get(1)!.length).toBe(pieceSize)
  expect(fake.maxInFlight()).toBe(16)
})

test('big pieces lower how many are in flight', () => {
  expect(uploadConcurrency(32 * MiB, 160)).toBe(16)
  expect(uploadConcurrency(64 * MiB, 100)).toBe(8)
  expect(uploadConcurrency(256 * MiB, 20)).toBe(2)
  expect(uploadConcurrency(1536 * MiB, 1)).toBe(1)
  expect(uploadConcurrency(MiB, 3)).toBe(3)
})

test('a failed piece fails the upload and starts no new pieces', async () => {
  fs.writeFileSync(archive, crypto.randomBytes(60 * 1024))
  fake = await putServer(60, 50, 5)

  await expect(uploadFileToS3(fake.urls, archive)).rejects.toThrow(
    'Cache service responded with 500 during upload chunk.'
  )
  // The first sixteen start together; once piece 5 fails, only pieces already in flight
  // or picked up before the failure came back are sent.
  expect(fake.started()).toBeLessThan(60)
  expect(fake.started()).toBeLessThanOrEqual(32)
})
