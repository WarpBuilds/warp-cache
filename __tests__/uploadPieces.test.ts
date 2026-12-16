import * as core from '@actions/core'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as http from 'http'
import * as os from 'os'
import * as path from 'path'
import {AddressInfo} from 'net'
import * as cacheUtils from '../src/internal/cacheUtils.js'
import {
  putTimeoutMs,
  uploadConcurrency,
  uploadFileToS3
} from '../src/internal/uploadUtils.js'

const MiB = 1024 * 1024

interface PutRequest {
  piece: number
  ifNoneMatch?: string
  body: Buffer
}

interface PutServer {
  urls: string[]
  bodies: Map<number, Buffer>
  requests: PutRequest[]
  // Pieces whose connection closed before they were answered.
  dropped: number[]
  started: () => number
  maxInFlight: () => number
  close: () => Promise<void>
}

// How a test answers a PUT itself: it gets the piece, which of that piece's
// requests this is (from 1) and the body, and returns true if it answered (or
// chose never to).
type Answer = (
  piece: number,
  attempt: number,
  body: Buffer,
  res: http.ServerResponse
) => boolean

// Answers PUT /<piece>?<signature> after delayMs with ETag "etag-<piece>", or
// with 412 to an If-None-Match: * PUT of a piece it has. answer may answer
// first.
async function putServer(
  pieces: number,
  delayMs: number,
  answer?: Answer
): Promise<PutServer> {
  const bodies = new Map<number, Buffer>()
  const requests: PutRequest[] = []
  const dropped: number[] = []
  const attempts = new Map<number, number>()
  let started = 0
  let inFlight = 0
  let maxInFlight = 0
  const server = http.createServer((req, res) => {
    const piece = Number(new URL(req.url ?? '', 'http://x').pathname.slice(1))
    started++
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    res.on('close', () => {
      inFlight--
      if (!res.writableEnded) dropped.push(piece)
    })
    const parts: Buffer[] = []
    req.on('data', (b: Buffer) => parts.push(b))
    req.on('end', () => {
      const body = Buffer.concat(parts)
      const ifNoneMatch = req.headers['if-none-match']
      requests.push({piece, ifNoneMatch, body})
      const attempt = (attempts.get(piece) ?? 0) + 1
      attempts.set(piece, attempt)
      const respond = (): void => {
        if (answer?.(piece, attempt, body, res)) return
        if (ifNoneMatch === '*' && bodies.has(piece)) {
          res.statusCode = 412
          res.end()
          return
        }
        bodies.set(piece, body)
        res.setHeader('ETag', `"etag-${piece}"`)
        res.end()
      }
      if (delayMs > 0) setTimeout(respond, delayMs)
      else respond()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const {port} = server.address() as AddressInfo
  return {
    urls: Array.from(
      {length: pieces},
      (_, i) =>
        `http://127.0.0.1:${port}/${i + 1}?X-Amz-Signature=SECRETSIG${i + 1}`
    ),
    bodies,
    requests,
    dropped,
    started: () => started,
    maxInFlight: () => maxInFlight,
    close: async () =>
      new Promise<void>(resolve => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
}

function fail(res: http.ServerResponse, status: number, body = ''): true {
  res.statusCode = status
  res.end(body)
  return true
}

let dir: string
let archive: string
let fake: PutServer | undefined

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pieces-'))
  archive = path.join(dir, 'cache.tzst')
})

afterEach(async () => {
  jest.useRealTimers()
  jest.restoreAllMocks()
  await fake?.close()
  fake = undefined
  fs.rmSync(dir, {recursive: true, force: true})
})

function bodiesOf(server: PutServer, pieces: number): Buffer {
  return Buffer.concat(
    Array.from({length: pieces}, (_, i) => server.bodies.get(i + 1)!)
  )
}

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
  expect(Buffer.compare(bodiesOf(fake, 40), body)).toBe(0)
  expect(fake.bodies.get(1)!.length).toBe(pieceSize)
  expect(fake.bodies.get(40)!.length).toBe(body.length - 39 * pieceSize)
  expect(fake.maxInFlight()).toBe(16)
})

test('big pieces lower how many are in flight', () => {
  expect(uploadConcurrency(32 * MiB, 160)).toBe(16)
  expect(uploadConcurrency(64 * MiB, 100)).toBe(8)
  expect(uploadConcurrency(256 * MiB, 20)).toBe(2)
  expect(uploadConcurrency(1536 * MiB, 1)).toBe(1)
  expect(uploadConcurrency(MiB, 3)).toBe(3)
  // The caller's concurrency, still under the 512 MiB budget.
  expect(uploadConcurrency(32 * MiB, 160, 2)).toBe(2)
  expect(uploadConcurrency(MiB, 160, 32)).toBe(32)
  expect(uploadConcurrency(256 * MiB, 20, 8)).toBe(2)
})

test("the caller's concurrency is honoured", async () => {
  fs.writeFileSync(archive, crypto.randomBytes(20 * 1024))
  fake = await putServer(20, 50)
  await uploadFileToS3(fake.urls, archive, false, 3)
  expect(fake.maxInFlight()).toBe(3)
})

test('each worker reads its pieces into one buffer of its own', async () => {
  const body = crypto.randomBytes(40 * 1000 + 7)
  fs.writeFileSync(archive, body)
  fake = await putServer(40, 10)
  const pieceSize = Math.ceil(body.length / 40)
  // Count only the uploader's own buffers: Node's HTTP stack allocates others
  // of the same size on some versions.
  const allocUnsafe = Buffer.allocUnsafe.bind(Buffer)
  let fromUploader = 0
  jest.spyOn(Buffer, 'allocUnsafe').mockImplementation((size: number) => {
    if (size === pieceSize && /uploadUtils/.test(new Error().stack ?? '')) {
      fromUploader++
    }
    return allocUnsafe(size)
  })
  await uploadFileToS3(fake.urls, archive, false, 4)
  expect(fromUploader).toBe(4)
  expect(Buffer.compare(bodiesOf(fake, 40), body)).toBe(0)
})

test('a refused piece fails the upload and starts no new pieces', async () => {
  fs.writeFileSync(archive, crypto.randomBytes(60 * 1024))
  fake = await putServer(
    60,
    50,
    (piece, _, __, res) => piece === 5 && fail(res, 403)
  )

  await expect(uploadFileToS3(fake.urls, archive)).rejects.toThrow(
    'Cache service responded with 403 during upload chunk.'
  )
  // The first sixteen start together; once piece 5 fails, only pieces already in flight
  // or picked up before the failure came back are sent.
  expect(fake.started()).toBeLessThan(60)
  expect(fake.started()).toBeLessThanOrEqual(32)
  // A 403 is not retried.
  expect(fake.requests.filter(r => r.piece === 5).length).toBe(1)
})

test('a failed PUT logs neither its signed URL nor the bytes it sent', async () => {
  const debug = jest.spyOn(core, 'debug').mockImplementation(() => {})
  fs.writeFileSync(archive, Buffer.alloc(4096, 'archive-bytes '))
  fake = await putServer(2, 0, (piece, _, __, res) =>
    piece === 2 && fail(res, 403, '<Error><Code>SECRETBODY</Code></Error>')
  )

  await expect(uploadFileToS3(fake.urls, archive)).rejects.toThrow(
    'Cache service responded with 403 during upload chunk.'
  )
  const logs = debug.mock.calls.flat().join('\n')
  expect(logs).toContain('Cache piece 2 attempt 1 failed: status 403')
  for (const leak of [
    'SECRET',
    'X-Amz',
    '127.0.0.1',
    'archive-bytes',
    '"type":"Buffer"'
  ]) {
    expect(logs).not.toContain(leak)
  }
})

test('a PUT that never answers is aborted when another piece fails', async () => {
  fs.writeFileSync(archive, crypto.randomBytes(2 * 1024))
  // Piece 1 is never answered; piece 2 is refused a little later.
  fake = await putServer(2, 200, (piece, _, __, res) =>
    piece === 1 ? true : fail(res, 403)
  )
  const began = Date.now()
  await expect(uploadFileToS3(fake.urls, archive)).rejects.toThrow(
    'Cache service responded with 403 during upload chunk.'
  )
  expect(Date.now() - began).toBeLessThan(2000)
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(fake.dropped).toEqual([1])
})

test('a PUT that never answers is cut at its deadline and retried', async () => {
  const body = crypto.randomBytes(3000)
  fs.writeFileSync(archive, body)
  // Only setTimeout is faked: the PUT's deadline. The backoff before the retry
  // and the sockets keep real time.
  jest.useFakeTimers({
    doNotFake: [
      'Date',
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval'
    ]
  })
  let seen: () => void = () => undefined
  const firstSeen = new Promise<void>(resolve => (seen = resolve))
  fake = await putServer(1, 0, (_, attempt) => {
    if (attempt > 1) return false
    seen()
    return true // never answered
  })

  const upload = uploadFileToS3(fake.urls, archive)
  await firstSeen
  jest.advanceTimersByTime(putTimeoutMs(body.length))
  jest.useRealTimers()

  expect(await upload).toEqual([{ETag: '"etag-1"', PartNumber: 1}])
  expect(fake.requests.length).toBe(2)
  expect(fake.dropped).toEqual([1])
})

test('a PUT gets a minute and a half per 32 MiB piece, scaled by its size', () => {
  expect(putTimeoutMs(32 * MiB)).toBe(94000)
  expect(putTimeoutMs(256 * MiB)).toBe(542000)
  expect(putTimeoutMs(1)).toBe(31000)
})

test('a read error fails the upload instead of escaping it', async () => {
  fs.writeFileSync(archive, crypto.randomBytes(4096))
  fake = await putServer(2, 0)
  const handle = await fs.promises.open(archive, 'r')
  await handle.close()
  jest
    .spyOn(Object.getPrototypeOf(handle), 'read')
    .mockRejectedValue(
      Object.assign(new Error('EIO: i/o error, read'), {code: 'EIO'})
    )

  await expect(uploadFileToS3(fake.urls, archive)).rejects.toThrow(
    'Cache upload failed because file read failed with EIO: i/o error, read'
  )
  expect(fake.started()).toBe(0)
})

test('a piece cut short by a shrunken archive fails before its PUT', async () => {
  const body = crypto.randomBytes(4000)
  fs.writeFileSync(archive, body)
  fake = await putServer(4, 0)
  // The archive is 100 bytes shorter than when its size was taken.
  jest
    .spyOn(cacheUtils, 'getArchiveFileSizeInBytes')
    .mockReturnValue(body.length + 100)

  await expect(uploadFileToS3(fake.urls, archive, true)).rejects.toThrow(
    'piece 4 has 925 of its 1025 bytes'
  )
  expect(fake.requests.filter(r => r.piece === 4)).toEqual([])
})

test('a PUT that fails with a 503 or a dropped connection is retried with the same bytes', async () => {
  const body = crypto.randomBytes(8 * 1024 + 5)
  fs.writeFileSync(archive, body)
  fake = await putServer(8, 0, (piece, attempt, _, res) => {
    if (piece === 3 && attempt === 1) return fail(res, 503)
    if (piece === 5 && attempt === 1) {
      res.socket?.destroy()
      return true
    }
    if (piece === 6 && attempt < 3) return fail(res, 429)
    return false
  })

  const parts = await uploadFileToS3(fake.urls, archive)

  expect(parts.map(p => p.ETag)).toEqual(
    Array.from({length: 8}, (_, i) => `"etag-${i + 1}"`)
  )
  expect(Buffer.compare(bodiesOf(fake, 8), body)).toBe(0)
  for (const [piece, tries] of [
    [3, 2],
    [5, 2],
    [6, 3]
  ]) {
    const sent = fake.requests.filter(r => r.piece === piece)
    expect(sent.length).toBe(tries)
    for (const r of sent) {
      expect(r.body.equals(fake.bodies.get(piece)!)).toBe(true)
    }
  }
}, 15000)

test('a piece that keeps failing fails the upload after four attempts', async () => {
  fs.writeFileSync(archive, crypto.randomBytes(1024))
  fake = await putServer(1, 0, (_, __, ___, res) => fail(res, 500))
  await expect(uploadFileToS3(fake.urls, archive)).rejects.toThrow(
    'Cache service responded with 500 during upload chunk.'
  )
  expect(fake.requests.length).toBe(4)
}, 15000)

test('chunk PUTs send If-None-Match: *, multipart part uploads do not', async () => {
  fs.writeFileSync(archive, crypto.randomBytes(6 * 1024))
  fake = await putServer(6, 0)
  await uploadFileToS3(fake.urls, archive, true)
  expect(fake.requests.map(r => r.ifNoneMatch)).toEqual(Array(6).fill('*'))

  await fake.close()
  fake = await putServer(6, 0)
  await uploadFileToS3(fake.urls, archive, false)
  expect(fake.requests.map(r => r.ifNoneMatch)).toEqual(
    Array(6).fill(undefined)
  )
})

test('a retried chunk PUT answered 412 takes the MD5 of its bytes as its ETag', async () => {
  const body = crypto.randomBytes(3 * 1024 + 1)
  fs.writeFileSync(archive, body)
  // Piece 2's first PUT is stored but its answer is lost, so the retry finds
  // the chunk there and is answered 412.
  fake = await putServer(3, 0, (piece, attempt, sent, res) => {
    if (piece !== 2 || attempt !== 1) return false
    fake!.bodies.set(2, sent)
    res.socket?.destroy()
    return true
  })

  const parts = await uploadFileToS3(fake.urls, archive, true)

  const md5 = crypto
    .createHash('md5')
    .update(body.subarray(1025, 2050))
    .digest('hex')
  expect(parts).toEqual([
    {ETag: '"etag-1"', PartNumber: 1},
    {ETag: `"${md5}"`, PartNumber: 2},
    {ETag: '"etag-3"', PartNumber: 3}
  ])
  expect(fake.requests.filter(r => r.piece === 2).length).toBe(2)
}, 15000)

test('a 412 on a first chunk PUT, or on any multipart part upload, fails', async () => {
  fs.writeFileSync(archive, crypto.randomBytes(1024))
  fake = await putServer(1, 0, (_, __, ___, res) => fail(res, 412))
  await expect(uploadFileToS3(fake.urls, archive, true)).rejects.toThrow(
    'Cache service responded with 412 during upload chunk.'
  )
  expect(fake.requests.length).toBe(1)

  await fake.close()
  fake = await putServer(1, 0, (_, attempt, __, res) =>
    attempt === 1 ? fail(res, 503) : fail(res, 412)
  )
  await expect(uploadFileToS3(fake.urls, archive, false)).rejects.toThrow(
    'Cache service responded with 412 during upload chunk.'
  )
  expect(fake.requests.length).toBe(2)
}, 15000)
