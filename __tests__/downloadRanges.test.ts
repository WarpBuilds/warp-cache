import * as core from '@actions/core'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as http from 'http'
import * as os from 'os'
import * as path from 'path'
import * as net from 'net'
import {
  downloadCacheChunksConcurrent,
  downloadCacheHttpClientConcurrent
} from '../src/internal/downloadUtils.js'

const MiB = 1024 * 1024
// Three 4 MiB ranges and a short tail.
const body = crypto.randomBytes(12 * MiB + 12345)

type Handler = (
  start: number,
  end: number,
  res: http.ServerResponse,
  n: number
) => void

interface Fake {
  url: string
  starts: number[]
  ifMatch: (string | undefined)[]
  open: () => number
  close: () => Promise<void>
}

// A range server over body. handler decides how each range request is
// answered; n counts range requests so far. The size probe (bytes=0-0) is
// always answered at once.
async function fakeServer(
  handler: Handler,
  probe?: (res: http.ServerResponse) => void
): Promise<Fake> {
  const starts: number[] = []
  const ifMatch: (string | undefined)[] = []
  const sockets = new Set<import('net').Socket>()
  let n = 0
  const server = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '')
    if (!m) {
      res.statusCode = 400
      res.end()
      return
    }
    const start = Number(m[1])
    const end = Math.min(Number(m[2]), body.length - 1)
    res.setHeader('ETag', '"v1"')
    res.setHeader('Content-Range', `bytes ${start}-${end}/${body.length}`)
    res.setHeader('Content-Length', String(end - start + 1))
    res.statusCode = 206
    if (start === 0 && end === 0) {
      if (probe) probe(res)
      else res.end(body.subarray(0, 1))
      return
    }
    starts.push(start)
    ifMatch.push(req.headers['if-match'])
    handler(start, end, res, n++)
  })
  server.on('connection', s => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const {port} = server.address() as net.AddressInfo
  return {
    url: `http://127.0.0.1:${port}/obj`,
    starts,
    ifMatch,
    open: () => sockets.size,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }
}

function fast(start: number, end: number, res: http.ServerResponse): void {
  res.end(body.subarray(start, end + 1))
}

// Sends the range in 64 KiB chunks, one every everyMs.
function trickle(
  start: number,
  end: number,
  res: http.ServerResponse,
  everyMs: number
): void {
  let at = start
  const t = setInterval(() => {
    const to = Math.min(at + 64 * 1024, end + 1)
    res.write(body.subarray(at, to))
    at = to
    if (at > end) {
      clearInterval(t)
      res.end()
    }
  }, everyMs)
  res.on('close', () => clearInterval(t))
}

let dir: string
let archive: string
let fake: Fake | undefined

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ranges-'))
  archive = path.join(dir, 'cache.tzst')
})

afterEach(async () => {
  await fake?.close()
  fake = undefined
  fs.rmSync(dir, {recursive: true, force: true})
})

function whole(): boolean {
  return Buffer.compare(fs.readFileSync(archive), body) === 0
}

test('a fast download is whole', async () => {
  fake = await fakeServer(fast)
  await downloadCacheHttpClientConcurrent(fake.url, archive, {
    timeoutInMs: 300,
    segmentTimeoutInMs: 10000
  })
  expect(whole()).toBe(true)
  expect(fake.starts.sort((a, b) => a - b)).toEqual(
    [0, 4, 8, 12].map(x => x * MiB)
  )
  // Every range asks for the version the size probe saw.
  expect(fake.ifMatch).toEqual(['"v1"', '"v1"', '"v1"', '"v1"'])
})

test('a slow but steady range is left to finish', async () => {
  // 4 MiB at 64 KiB every 40 ms takes about 2.6 s, far past the 300 ms stall
  // limit, but bytes never stop for 300 ms.
  fake = await fakeServer((start, end, res) =>
    start === 4 * MiB ? trickle(start, end, res, 40) : fast(start, end, res)
  )
  await downloadCacheHttpClientConcurrent(fake.url, archive, {
    timeoutInMs: 300,
    segmentTimeoutInMs: 20000
  })
  expect(whole()).toBe(true)
  expect(fake.starts.filter(s => s >= 4 * MiB && s < 8 * MiB)).toEqual([
    4 * MiB
  ])
})

test('a range dropped mid-body resumes from the bytes it has', async () => {
  let dropped = false
  fake = await fakeServer((start, end, res) => {
    if (start === 0 && !dropped) {
      dropped = true
      res.write(body.subarray(0, MiB), () => res.socket?.destroy())
      return
    }
    fast(start, end, res)
  })
  await downloadCacheHttpClientConcurrent(fake.url, archive, {
    timeoutInMs: 300,
    segmentTimeoutInMs: 10000
  })
  expect(whole()).toBe(true)
  // The retry asked for the rest of the range, not the whole of it again. Bytes
  // that came but were not yet read when the connection dropped are asked for
  // again.
  const starts = fake.starts.filter(s => s < 4 * MiB)
  expect(starts.length).toBe(2)
  expect(starts[0]).toBe(0)
  expect(starts[1]).toBeGreaterThan(MiB / 2)
  expect(starts[1]).toBeLessThanOrEqual(MiB)
})

test('a stalled range is cut and resumed, and its connection closed', async () => {
  let stalled: http.ServerResponse | undefined
  let stalledClosed = false
  fake = await fakeServer((start, end, res) => {
    if (start === 8 * MiB && !stalled) {
      stalled = res
      res.on('close', () => (stalledClosed = true))
      res.write(body.subarray(start, start + 100 * 1024))
      return // and send nothing more
    }
    fast(start, end, res)
  })
  await downloadCacheHttpClientConcurrent(fake.url, archive, {
    timeoutInMs: 300,
    segmentTimeoutInMs: 10000
  })
  expect(whole()).toBe(true)
  expect(fake.starts.filter(s => s >= 8 * MiB && s < 12 * MiB)).toEqual([
    8 * MiB,
    8 * MiB + 100 * 1024
  ])
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(stalledClosed).toBe(true)
})

test('a server error is retried', async () => {
  let failed = false
  fake = await fakeServer((start, end, res) => {
    if (start === 4 * MiB && !failed) {
      failed = true
      res.statusCode = 503
      res.removeHeader('Content-Range')
      res.removeHeader('Content-Length')
      res.end()
      return
    }
    fast(start, end, res)
  })
  await downloadCacheHttpClientConcurrent(fake.url, archive, {
    timeoutInMs: 300,
    segmentTimeoutInMs: 10000
  })
  expect(whole()).toBe(true)
})

test('a refused range fails the download at once and stops the rest', async () => {
  fake = await fakeServer((start, end, res) => {
    if (start === 0) {
      res.statusCode = 403
      res.removeHeader('Content-Range')
      res.removeHeader('Content-Length')
      res.end()
      return
    }
    trickle(start, end, res, 100)
  })
  const began = Date.now()
  await expect(
    downloadCacheHttpClientConcurrent(fake.url, archive, {
      timeoutInMs: 5000,
      segmentTimeoutInMs: 60000
    })
  ).rejects.toThrow('Cache range request answered 403')
  expect(Date.now() - began).toBeLessThan(3000)
  // Requests sent with the refused one may still land, but none is sent after
  // it: each range is asked for at most once.
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(new Set(fake.starts).size).toBe(fake.starts.length)
  expect(fake.starts.length).toBeLessThanOrEqual(4)
  expect(fake.open()).toBe(0)
})

test('a download that outlives its budget fails and closes its connections', async () => {
  // Every attempt at the last range sends a little and stalls.
  fake = await fakeServer((start, end, res) => {
    if (start >= 12 * MiB) {
      res.write(body.subarray(start, start + 1024))
      return
    }
    fast(start, end, res)
  })
  const began = Date.now()
  await expect(
    downloadCacheHttpClientConcurrent(fake.url, archive, {
      timeoutInMs: 200,
      segmentTimeoutInMs: 1500
    })
  ).rejects.toThrow('did not finish within 2 s')
  const took = Date.now() - began
  expect(took).toBeGreaterThanOrEqual(1400)
  expect(took).toBeLessThan(4000)
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(fake.open()).toBe(0)
})

test('a size probe dropped after its headers does not hang the restore', async () => {
  fake = await fakeServer(fast, res => {
    res.flushHeaders()
    setTimeout(() => res.socket?.destroy(), 20)
  })
  await downloadCacheHttpClientConcurrent(fake.url, archive, {
    timeoutInMs: 300,
    segmentTimeoutInMs: 5000
  })
  expect(whole()).toBe(true)
})

test('a range that never gets headers is bounded by the budget', async () => {
  // The last range's requests are never answered at all.
  fake = await fakeServer((start, end, res) => {
    if (start >= 12 * MiB) return
    fast(start, end, res)
  })
  const began = Date.now()
  await expect(
    downloadCacheHttpClientConcurrent(fake.url, archive, {
      timeoutInMs: 5000,
      segmentTimeoutInMs: 1000
    })
  ).rejects.toThrow('did not finish within 1 s')
  expect(Date.now() - began).toBeLessThan(2000)
})

test('a failed range does not wait on another range stuck before headers', async () => {
  fake = await fakeServer((start, end, res) => {
    if (start === 0) {
      setTimeout(() => {
        res.statusCode = 403
        res.removeHeader('Content-Range')
        res.removeHeader('Content-Length')
        res.end()
      }, 200)
      return
    }
    // Every other range waits forever for its headers.
  })
  const began = Date.now()
  await expect(
    downloadCacheHttpClientConcurrent(fake.url, archive, {
      timeoutInMs: 10000,
      segmentTimeoutInMs: 60000
    })
  ).rejects.toThrow('Cache range request answered 403')
  expect(Date.now() - began).toBeLessThan(1500)
})

test('a range answered with the wrong bytes fails the download', async () => {
  fake = await fakeServer((start, end, res) => {
    if (start === 4 * MiB) {
      res.setHeader('Content-Range', `bytes ${start}-${start}/${body.length}`)
      res.removeHeader('Content-Length')
      res.end(body.subarray(start, end + 1))
      return
    }
    fast(start, end, res)
  })
  await expect(
    downloadCacheHttpClientConcurrent(fake.url, archive, {
      timeoutInMs: 300,
      segmentTimeoutInMs: 10000
    })
  ).rejects.toThrow(`answered "bytes ${4 * MiB}-${4 * MiB}/${body.length}"`)
})

test('a size probe that never answers is bounded by the budget', async () => {
  fake = await fakeServer(fast, () => {
    // never answer
  })
  const began = Date.now()
  await expect(
    downloadCacheHttpClientConcurrent(fake.url, archive, {
      timeoutInMs: 10000,
      segmentTimeoutInMs: 500
    })
  ).rejects.toThrow('did not finish within 1 s')
  expect(Date.now() - began).toBeLessThan(1500)
})

test('a budget of 0 keeps the default instead of failing at once', async () => {
  fake = await fakeServer(fast)
  await downloadCacheHttpClientConcurrent(fake.url, archive, {
    timeoutInMs: 300,
    segmentTimeoutInMs: 0
  })
  expect(whole()).toBe(true)
})

function answer(res: http.ServerResponse, status: number): void {
  res.statusCode = status
  res.removeHeader('Content-Range')
  res.removeHeader('Content-Length')
  res.end()
}

test('an archive that changes mid-download fails the download', async () => {
  // A range dropped part way, then the object is replaced: the resumed
  // request's If-Match no longer holds.
  let dropped = false
  fake = await fakeServer((start, end, res) => {
    if (start === 0 && !dropped) {
      dropped = true
      res.write(body.subarray(0, 16), () => res.socket?.destroy())
      return
    }
    if (start === 16) return answer(res, 412)
    fast(start, end, res)
  })
  await expect(
    downloadCacheHttpClientConcurrent(fake.url, archive, {
      timeoutInMs: 300,
      segmentTimeoutInMs: 10000
    })
  ).rejects.toThrow('The cache archive changed while it was downloading')
})

test('throttling on the size probe and on a range is retried', async () => {
  let probes = 0
  let failed = false
  fake = await fakeServer(
    (start, end, res) => {
      if (start === 4 * MiB && !failed) {
        failed = true
        return answer(res, 429)
      }
      fast(start, end, res)
    },
    res => {
      if (probes++ === 0) return answer(res, 429)
      res.end(body.subarray(0, 1))
    }
  )
  await downloadCacheHttpClientConcurrent(fake.url, archive, {
    timeoutInMs: 300,
    segmentTimeoutInMs: 20000
  })
  expect(whole()).toBe(true)
  expect(probes).toBe(2)
}, 15000)

test('a size probe that keeps failing reports its status', async () => {
  fake = await fakeServer(fast, res => answer(res, 503))
  await expect(
    downloadCacheHttpClientConcurrent(fake.url, archive, {
      timeoutInMs: 300,
      segmentTimeoutInMs: 30000
    })
  ).rejects.toThrow('Cache size request answered 503')
}, 20000)

test('a refused size probe reports its status', async () => {
  fake = await fakeServer(fast, res => answer(res, 403))
  await expect(
    downloadCacheHttpClientConcurrent(fake.url, archive, {
      timeoutInMs: 300,
      segmentTimeoutInMs: 10000
    })
  ).rejects.toThrow('Cache size request answered 403')
}, 15000)

test('a stalled range is cut even when the server never closes', async () => {
  // A raw server that leaves its side open after the client half-closes, so
  // only the stall timer can end the stalled body.
  let first = true
  const server = net.createServer({allowHalfOpen: true}, sock => {
    sock.on('error', () => undefined)
    let buf = ''
    sock.on('data', d => {
      buf += d.toString('latin1')
      while (buf.includes('\r\n\r\n')) {
        const head = buf.slice(0, buf.indexOf('\r\n\r\n'))
        buf = buf.slice(buf.indexOf('\r\n\r\n') + 4)
        const [, start, end] = /bytes=(\d+)-(\d+)/.exec(head)!.map(Number)
        sock.write(
          `HTTP/1.1 206 Partial Content\r\nETag: "v1"\r\nContent-Range: bytes ${start}-${end}/${body.length}\r\nContent-Length: ${end - start + 1}\r\n\r\n`
        )
        if (start === 4 * MiB && first) {
          first = false
          sock.write(body.subarray(start, start + 1000))
          continue // never send the rest, never close
        }
        sock.write(body.subarray(start, end + 1))
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const {port} = server.address() as net.AddressInfo
  try {
    await downloadCacheHttpClientConcurrent(
      `http://127.0.0.1:${port}/o`,
      archive,
      {timeoutInMs: 300, segmentTimeoutInMs: 5000}
    )
    expect(whole()).toBe(true)
  } finally {
    server.close()
  }
})

// Chunks of different sizes, as the cache service lists them: two that span
// several ranges, one exactly a range long, and a short last one.
const chunkBodies = [5 * MiB + 3, 4 * MiB, 9 * MiB + 5, 300 * 1024 + 1].map(n =>
  crypto.randomBytes(n)
)

type ChunkHandler = (
  chunk: number,
  start: number,
  end: number,
  res: http.ServerResponse
) => void

interface ChunkFake {
  urls: string[]
  requests: {chunk: number; start: number; ifMatch?: string}[]
  maxInFlight: () => number
  close: () => Promise<void>
}

// Serves each body at its own path, with a query like a signed URL's.
async function chunkServer(
  bodies: Buffer[],
  handler: ChunkHandler = (chunk, start, end, res) =>
    res.end(bodies[chunk].subarray(start, end + 1))
): Promise<ChunkFake> {
  const requests: ChunkFake['requests'] = []
  const sockets = new Set<net.Socket>()
  let inFlight = 0
  let maxInFlight = 0
  const server = http.createServer((req, res) => {
    const chunk = Number(/^\/c\/(\d+)\?/.exec(req.url ?? '')?.[1])
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '')
    if (!(chunk in bodies) || !m) {
      res.statusCode = 400
      res.end()
      return
    }
    const size = bodies[chunk].length
    const start = Number(m[1])
    const end = Math.min(Number(m[2]), size - 1)
    requests.push({chunk, start, ifMatch: req.headers['if-match']})
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    res.on('close', () => inFlight--)
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
    res.setHeader('Content-Length', String(end - start + 1))
    res.statusCode = 206
    handler(chunk, start, end, res)
  })
  server.on('connection', s => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const {port} = server.address() as net.AddressInfo
  return {
    urls: bodies.map((_, i) => `http://127.0.0.1:${port}/c/${i}?verify=t`),
    requests,
    maxInFlight: () => maxInFlight,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }
}

let chunkFake: ChunkFake | undefined
afterEach(async () => {
  await chunkFake?.close()
  chunkFake = undefined
})

// The chunks as downloadCacheChunks hands them over, numbered from 1.
function listed(
  fake: ChunkFake,
  bodies = chunkBodies
): {url: string; size: number; chunk: number}[] {
  return bodies.map((b, i) => ({
    url: fake.urls[i],
    size: b.length,
    chunk: i + 1
  }))
}

function startsOf(fake: ChunkFake, chunk: number): number[] {
  return fake.requests
    .filter(r => r.chunk === chunk)
    .map(r => r.start)
    .sort((a, b) => a - b)
}

test('a chunked download writes every chunk at its offset', async () => {
  chunkFake = await chunkServer(chunkBodies)
  await downloadCacheChunksConcurrent(listed(chunkFake), archive, {
    timeoutInMs: 300,
    segmentTimeoutInMs: 10000
  })
  expect(
    Buffer.compare(fs.readFileSync(archive), Buffer.concat(chunkBodies))
  ).toBe(0)
  // One request per chunk, no size probe, no If-Match.
  for (let i = 0; i < chunkBodies.length; i++) {
    expect(startsOf(chunkFake, i)).toEqual([0])
  }
  expect(chunkFake.requests.map(r => r.ifMatch)).toEqual(
    Array(chunkBodies.length).fill(undefined)
  )
})

test('the chunks share about ten connections', async () => {
  const bodies = Array.from({length: 30}, (_, i) =>
    crypto.randomBytes(64 * 1024 + i)
  )
  chunkFake = await chunkServer(bodies, (chunk, start, end, res) => {
    setTimeout(() => res.end(bodies[chunk].subarray(start, end + 1)), 100)
  })
  await downloadCacheChunksConcurrent(listed(chunkFake, bodies), archive, {
    timeoutInMs: 1000,
    segmentTimeoutInMs: 10000
  })
  expect(Buffer.compare(fs.readFileSync(archive), Buffer.concat(bodies))).toBe(
    0
  )
  expect(chunkFake.maxInFlight()).toBe(10)
})

test('a chunk dropped mid-body resumes at its offset', async () => {
  let dropped = false
  chunkFake = await chunkServer(chunkBodies, (chunk, start, end, res) => {
    if (chunk === 2 && start === 0 && !dropped) {
      dropped = true
      res.write(chunkBodies[2].subarray(0, 5 * MiB), () =>
        res.socket?.destroy()
      )
      return
    }
    res.end(chunkBodies[chunk].subarray(start, end + 1))
  })
  await downloadCacheChunksConcurrent(listed(chunkFake), archive, {
    timeoutInMs: 300,
    segmentTimeoutInMs: 10000
  })
  expect(
    Buffer.compare(fs.readFileSync(archive), Buffer.concat(chunkBodies))
  ).toBe(0)
  const starts = startsOf(chunkFake, 2)
  expect(starts.length).toBe(2)
  expect(starts[0]).toBe(0)
  expect(starts[1]).toBeGreaterThan(4 * MiB)
  expect(starts[1]).toBeLessThanOrEqual(5 * MiB)
})

test('a chunk whose size is not the listed one fails the download', async () => {
  chunkFake = await chunkServer(chunkBodies)
  const chunks = listed(chunkFake)
  chunks[3].size += 10
  const real = chunkBodies[3].length
  await expect(
    downloadCacheChunksConcurrent(chunks, archive, {
      timeoutInMs: 300,
      segmentTimeoutInMs: 10000
    })
  ).rejects.toThrow(
    `Cache chunk 4 range request for bytes 0-${real + 9} answered "bytes 0-${real - 1}/${real}"`
  )
})

test('a refused chunk fails the download at once', async () => {
  chunkFake = await chunkServer(chunkBodies, (chunk, start, end, res) => {
    if (chunk === 1) return answer(res, 403)
    res.end(chunkBodies[chunk].subarray(start, end + 1))
  })
  const began = Date.now()
  await expect(
    downloadCacheChunksConcurrent(listed(chunkFake), archive, {
      timeoutInMs: 5000,
      segmentTimeoutInMs: 60000
    })
  ).rejects.toThrow('Cache chunk 2 range request answered 403')
  expect(Date.now() - began).toBeLessThan(3000)
})

test('a chunked download is bounded by the whole-download budget', async () => {
  // The last chunk's requests are never answered.
  chunkFake = await chunkServer(chunkBodies, (chunk, start, end, res) => {
    if (chunk === 3) return
    res.end(chunkBodies[chunk].subarray(start, end + 1))
  })
  const began = Date.now()
  await expect(
    downloadCacheChunksConcurrent(listed(chunkFake), archive, {
      timeoutInMs: 5000,
      segmentTimeoutInMs: 1000
    })
  ).rejects.toThrow('did not finish within 1 s')
  expect(Date.now() - began).toBeLessThan(2000)
})

afterEach(() => {
  jest.restoreAllMocks()
})

// Storage, serving the same chunks as the CDN in chunkFake.
let storage: ChunkFake | undefined
afterEach(async () => {
  await storage?.close()
  storage = undefined
})

// The CDN's answer for a chunk that crawls: 64 KiB every everyMs.
function crawl(
  data: Buffer,
  start: number,
  end: number,
  res: http.ServerResponse,
  everyMs = 100
): void {
  let at = start
  const t = setInterval(() => {
    const to = Math.min(at + 64 * 1024, end + 1)
    res.write(data.subarray(at, to))
    at = to
    if (at > end) {
      clearInterval(t)
      res.end()
    }
  }, everyMs)
  res.on('close', () => clearInterval(t))
}

function withDirect(
  cdn: ChunkFake,
  direct: ChunkFake,
  bodies = chunkBodies
): (ReturnType<typeof listed>[0] & {directUrl: string})[] {
  return listed(cdn, bodies).map((c, i) => ({
    ...c,
    directUrl: direct.urls[i]
  }))
}

test('the rest of a crawling chunk comes from storage', async () => {
  const info = jest.spyOn(core, 'info').mockImplementation(() => {})
  let cut = false
  chunkFake = await chunkServer(chunkBodies, (chunk, start, end, res) => {
    if (chunk !== 2) {
      res.end(chunkBodies[chunk].subarray(start, end + 1))
      return
    }
    res.on('close', () => (cut = !res.writableFinished))
    crawl(chunkBodies[2], start, end, res)
  })
  storage = await chunkServer(chunkBodies)
  const began = Date.now()
  await downloadCacheChunksConcurrent(withDirect(chunkFake, storage), archive, {
    timeoutInMs: 30000,
    segmentTimeoutInMs: 60000
  })
  // The crawl alone would take over 14 s.
  expect(Date.now() - began).toBeLessThan(8000)
  expect(
    Buffer.compare(fs.readFileSync(archive), Buffer.concat(chunkBodies))
  ).toBe(0)
  expect([...new Set(storage.requests.map(r => r.chunk))]).toEqual([2])
  expect(Math.min(...startsOf(storage, 2))).toBeGreaterThanOrEqual(MiB)
  expect(startsOf(chunkFake, 2)).toEqual([0])
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(cut).toBe(true)
  expect(info.mock.calls.flat()).toContain(
    'Cache download asked storage directly for the rest of 1 slow chunk(s)'
  )
}, 20000)

test('a chunk that crawls from storage too comes in pieces, all at once', async () => {
  const one = [crypto.randomBytes(20 * MiB)]
  chunkFake = await chunkServer(one, (_, start, end, res) =>
    crawl(one[0], start, end, res, 40)
  )
  storage = await chunkServer(one, (_, start, end, res) =>
    crawl(one[0], start, end, res, 40)
  )
  const began = Date.now()
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, one),
    archive,
    {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
  )
  // Either request alone would take over 12 s.
  expect(Date.now() - began).toBeLessThan(9000)
  expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
  // Even pieces of what was left after 3 s, however much that was.
  const starts = startsOf(storage, 0)
  const rest = one[0].length - starts[0]
  const count = Math.floor(rest / (4 * MiB))
  expect(count).toBeGreaterThan(1)
  expect(starts).toEqual(
    Array.from(
      {length: count},
      (_, i) => starts[0] + Math.floor((rest * i) / count)
    )
  )
  expect(storage.maxInFlight()).toBe(count)
}, 20000)

// A 12 MiB chunk whose CDN stops at 1 MiB. Once told to go on, it gets to 8 MiB,
// past the first of storage's two pieces, then drops and refuses.
function stopsThenRefuses(
  data: Buffer,
  onRefused: () => void
): {handler: ChunkHandler; goOn: () => void} {
  let asked = 0
  const cdn = {
    handler: ((_, start, _end, res) => {
      if (asked++ > 0) {
        answer(res, 403)
        return onRefused()
      }
      res.write(data.subarray(start, MiB))
      cdn.goOn = () => {
        res.write(data.subarray(MiB, 8 * MiB))
        // Closes once those bytes are sent.
        res.socket?.end()
      }
    }) as ChunkHandler,
    goOn: (): void => {}
  }
  return cdn
}

test('a piece storage refuses is left to the CDN, and the others go on', async () => {
  const one = [crypto.randomBytes(12 * MiB)]
  let finish = (): void => {}
  const cdn = stopsThenRefuses(one[0], () => finish())
  chunkFake = await chunkServer(one, cdn.handler)
  storage = await chunkServer(one, (_, start, end, res) => {
    if (end < one[0].length - 1) {
      answer(res, 403)
      setTimeout(() => cdn.goOn(), 200)
      return
    }
    res.write(one[0].subarray(start, 9 * MiB))
    finish = () => res.end(one[0].subarray(9 * MiB, end + 1))
  })
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, one),
    archive,
    {timeoutInMs: 15000, segmentTimeoutInMs: 60000}
  )
  expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
  expect(startsOf(storage, 0).length).toBe(2)
}, 20000)

test('the last piece refused ends the others and leaves the chunk to the CDN', async () => {
  const one = [crypto.randomBytes(12 * MiB)]
  // The CDN stops at 1 MiB until storage's other piece is cut.
  let finish = (): void => {}
  chunkFake = await chunkServer(one, (_, start, end, res) => {
    res.write(one[0].subarray(start, MiB))
    finish = () => res.end(one[0].subarray(MiB, end + 1))
  })
  storage = await chunkServer(one, (_, start, end, res) => {
    if (end === one[0].length - 1) {
      setTimeout(() => answer(res, 403), 200)
      return
    }
    res.on('close', () => finish())
    crawl(one[0], start, end, res)
  })
  const began = Date.now()
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, one),
    archive,
    {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
  )
  // The other piece alone would take over 8 s.
  expect(Date.now() - began).toBeLessThan(6000)
  expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
  expect(startsOf(storage, 0).length).toBe(2)
}, 20000)

test('a piece refused after the CDN brought it does not matter', async () => {
  const one = [crypto.randomBytes(12 * MiB)]
  let refuse = (): void => {}
  let finish = (): void => {}
  const cdn = stopsThenRefuses(one[0], () => {
    refuse()
    setTimeout(() => finish(), 200)
  })
  chunkFake = await chunkServer(one, cdn.handler)
  storage = await chunkServer(one, (_, start, end, res) => {
    if (end < one[0].length - 1) {
      refuse = () => answer(res, 403)
      return
    }
    res.write(one[0].subarray(start, 9 * MiB))
    finish = () => res.end(one[0].subarray(9 * MiB, end + 1))
    setTimeout(() => cdn.goOn(), 200)
  })
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, one),
    archive,
    {timeoutInMs: 15000, segmentTimeoutInMs: 60000}
  )
  expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
  expect(startsOf(storage, 0).length).toBe(2)
}, 20000)

test.each(['storage', 'the CDN'])(
  'a chunk with a part both refuse, %s first, fails at once',
  async first => {
    const one = [crypto.randomBytes(12 * MiB)]
    let drop = (): void => {}
    let refuse = (): void => {}
    let asked = 0
    chunkFake = await chunkServer(one, (_, start, _end, res) => {
      if (asked++ > 0) {
        answer(res, 403)
        setTimeout(() => refuse(), 200)
        return
      }
      res.write(one[0].subarray(start, MiB))
      drop = () => res.socket?.destroy()
    })
    // The second piece never answers.
    storage = await chunkServer(one, (_, _start, end, res) => {
      if (end === one[0].length - 1) return
      if (first === 'storage') answer(res, 404)
      else refuse = () => answer(res, 404)
      setTimeout(() => drop(), 200)
    })
    await expect(
      downloadCacheChunksConcurrent(
        withDirect(chunkFake, storage, one),
        archive,
        {timeoutInMs: 15000, segmentTimeoutInMs: 60000}
      )
    ).rejects.toThrow('answered 404')
  },
  20000
)

test('a full disk fails the download while storage is throttled', async () => {
  const one = [crypto.randomBytes(12 * MiB)]
  let more = (): void => {}
  chunkFake = await chunkServer(one, (_, start, _end, res) => {
    res.write(one[0].subarray(start, MiB))
    more = () => res.write(one[0].subarray(MiB, 2 * MiB))
  })
  const file = await fs.promises.open(archive, 'w')
  const handles = Object.getPrototypeOf(file)
  await file.close()
  let write: jest.SpyInstance | undefined
  storage = await chunkServer(one, (_, _start, _end, res) => {
    answer(res, 429)
    write ??= jest
      .spyOn(handles, 'write')
      .mockRejectedValue(new Error('ENOSPC: no space left on device'))
    more()
  })
  await expect(
    downloadCacheChunksConcurrent(
      withDirect(chunkFake, storage, one),
      archive,
      {
        timeoutInMs: 15000,
        segmentTimeoutInMs: 60000
      }
    )
  ).rejects.toThrow('ENOSPC')
}, 20000)

test('a chunk the CDN and storage hold between them is done', async () => {
  const one = [crypto.randomBytes(12 * MiB)]
  const cdn = stopsThenRefuses(one[0], () => {})
  chunkFake = await chunkServer(one, cdn.handler)
  // Storage keeps failing the first piece.
  storage = await chunkServer(one, (_, start, end, res) => {
    if (end < one[0].length - 1) return answer(res, 503)
    res.end(one[0].subarray(start, end + 1))
    cdn.goOn()
  })
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, one),
    archive,
    {timeoutInMs: 15000, segmentTimeoutInMs: 10000}
  )
  expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
  expect(new Set(startsOf(storage, 0)).size).toBe(2)
}, 20000)

test.each(['the wrong length', 'no length'])(
  'a piece answered with %s is not used',
  async length => {
    const one = [crypto.randomBytes(6 * MiB)]
    chunkFake = await chunkServer(one, (_, start, end, res) =>
      crawl(one[0], start, end, res, 45)
    )
    // The start of the chunk, under the piece's Content-Range.
    storage = await chunkServer(one, (_, start, end, res) => {
      if (length === 'no length') res.removeHeader('Content-Length')
      else res.setHeader('Content-Length', String(one[0].length))
      res.write(one[0].subarray(0, end - start + 1))
    })
    await downloadCacheChunksConcurrent(
      withDirect(chunkFake, storage, one),
      archive,
      {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
    )
    expect(storage.requests.length).toBe(1)
    expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
  },
  20000
)

test.each([12 * MiB, MiB])(
  'a chunk the CDN resumes from its start, as %i bytes, comes from storage',
  async length => {
    const one = [crypto.randomBytes(12 * MiB)]
    let asked = 0
    chunkFake = await chunkServer(one, (_, start, _end, res) => {
      if (asked++ === 0) {
        res.write(one[0].subarray(start, MiB))
        res.socket?.end()
        return
      }
      // The chunk's start, under the rest's Content-Range.
      res.setHeader('Content-Length', String(length))
      res.write(one[0].subarray(0, MiB))
    })
    storage = await chunkServer(one)
    await downloadCacheChunksConcurrent(
      withDirect(chunkFake, storage, one),
      archive,
      {timeoutInMs: 15000, segmentTimeoutInMs: 60000}
    )
    expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
  },
  20000
)

test('a chunk without a direct link is asked again after a wrong length', async () => {
  const one = [crypto.randomBytes(2 * MiB)]
  let asked = 0
  chunkFake = await chunkServer(one, (_, start, end, res) => {
    if (asked++ > 0) {
      res.end(one[0].subarray(start, end + 1))
      return
    }
    res.setHeader('Content-Length', String(MiB))
    res.end(Buffer.alloc(MiB))
  })
  await downloadCacheChunksConcurrent(listed(chunkFake, one), archive, {
    timeoutInMs: 15000,
    segmentTimeoutInMs: 10000
  })
  expect(startsOf(chunkFake, 0)).toEqual([0, 0])
  expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
})

test('a crawling chunk the CDN finishes first does not wait for storage', async () => {
  const one = [crypto.randomBytes(3 * MiB)]
  chunkFake = await chunkServer(one, (_, start, end, res) =>
    crawl(one[0], start, end, res)
  )
  storage = await chunkServer(one, () => {}) // no headers, ever
  const began = Date.now()
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, one),
    archive,
    {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
  )
  expect(Date.now() - began).toBeLessThan(8000)
  expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
  expect(storage.requests.length).toBe(1)
}, 20000)

test('a chunk stuck before its headers comes from storage', async () => {
  const one = [crypto.randomBytes(3 * MiB)]
  chunkFake = await chunkServer(one, () => {})
  storage = await chunkServer(one)
  const began = Date.now()
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, one),
    archive,
    {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
  )
  expect(Date.now() - began).toBeLessThan(8000)
  expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
}, 20000)

test('a crawling chunk storage refuses is left to the CDN', async () => {
  const one = [crypto.randomBytes(3 * MiB)]
  chunkFake = await chunkServer(one, (_, start, end, res) =>
    crawl(one[0], start, end, res)
  )
  storage = await chunkServer(one, (_c, _s, _e, res) => answer(res, 403))
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, one),
    archive,
    {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
  )
  expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
  expect(storage.requests.length).toBe(1)
}, 20000)

// The CDN crawls, then drops the chunk at 4 s and refuses it from then on.
function crawlThenRefuse(data: Buffer): ChunkHandler {
  let asked = false
  return (_, start, end, res) => {
    if (asked) return answer(res, 403)
    asked = true
    crawl(data, start, end, res)
    setTimeout(() => res.socket?.destroy(), 4000)
  }
}

test('a crawling chunk the CDN then refuses still comes from storage', async () => {
  const one = [crypto.randomBytes(6 * MiB)]
  chunkFake = await chunkServer(one, crawlThenRefuse(one[0]))
  // Storage takes from 3 s to about 6 s, so the CDN fails while it is going.
  storage = await chunkServer(one, (_, start, end, res) =>
    crawl(one[0], start, end, res, 40)
  )
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, one),
    archive,
    {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
  )
  expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
  expect(startsOf(chunkFake, 0).length).toBe(2)
}, 20000)

test('a crawling chunk both the CDN and storage refuse fails the download', async () => {
  const one = [crypto.randomBytes(6 * MiB)]
  chunkFake = await chunkServer(one, crawlThenRefuse(one[0]))
  storage = await chunkServer(one, (_c, _s, _e, res) => answer(res, 403))
  await expect(
    downloadCacheChunksConcurrent(
      withDirect(chunkFake, storage, one),
      archive,
      {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
    )
  ).rejects.toThrow('Cache chunk 1 range request answered 403')
}, 20000)

test('chunks the CDN refuses come from storage, one request each', async () => {
  const info = jest.spyOn(core, 'info').mockImplementation(() => {})
  chunkFake = await chunkServer(chunkBodies, (_c, _s, _e, res) =>
    answer(res, 403)
  )
  storage = await chunkServer(chunkBodies)
  const began = Date.now()
  await downloadCacheChunksConcurrent(withDirect(chunkFake, storage), archive, {
    timeoutInMs: 30000,
    segmentTimeoutInMs: 60000
  })
  expect(Date.now() - began).toBeLessThan(2500)
  expect(
    Buffer.compare(fs.readFileSync(archive), Buffer.concat(chunkBodies))
  ).toBe(0)
  const every = chunkBodies.map((_, i) => i)
  expect(chunkFake.requests.map(r => r.chunk).sort()).toEqual(every)
  expect(storage.requests.map(r => r.chunk).sort()).toEqual(every)
  expect(info.mock.calls.flat()).toContain(
    `Cache download asked storage directly for ${every.length} chunk(s) the CDN refused`
  )
}, 20000)

test('nothing the CDN sent of a chunk it then refuses is kept', async () => {
  const one = [crypto.randomBytes(6 * MiB)]
  const stop = MiB + 777
  chunkFake = await chunkServer(one, (_, start, _end, res) => {
    const n = chunkFake!.requests.length
    if (n > 2) return answer(res, 403)
    // The second answer has the right range by its headers and the wrong bytes.
    if (n === 2) res.removeHeader('Content-Length')
    res.write(one[0].subarray(0, n === 1 ? stop : 512 * 1024), () =>
      setTimeout(() => res.socket?.destroy(), 200)
    )
  })
  storage = await chunkServer(one)
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, one),
    archive,
    {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
  )
  expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
  // The CDN went on from the last byte it sent, though less than a write came
  // before it stopped.
  expect(startsOf(chunkFake, 0)).toEqual([0, stop, stop + 512 * 1024])
  expect(startsOf(storage, 0)).toEqual([0])
}, 20000)

test('a refused chunk that crawls from storage is not asked for again', async () => {
  const one = [crypto.randomBytes(6 * MiB)]
  chunkFake = await chunkServer(one, (_c, _s, _e, res) => answer(res, 403))
  storage = await chunkServer(one, (_, start, end, res) =>
    crawl(one[0], start, end, res, 50)
  )
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, one),
    archive,
    {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
  )
  expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
  expect(startsOf(storage, 0)).toEqual([0])
}, 20000)

test('a chunk both the CDN and storage refuse fails the download at once', async () => {
  chunkFake = await chunkServer(chunkBodies, (_c, _s, _e, res) =>
    answer(res, 403)
  )
  storage = await chunkServer(chunkBodies, (_c, _s, _e, res) =>
    answer(res, 404)
  )
  const began = Date.now()
  await expect(
    downloadCacheChunksConcurrent(withDirect(chunkFake, storage), archive, {
      timeoutInMs: 30000,
      segmentTimeoutInMs: 60000
    })
  ).rejects.toThrow('range request answered 404')
  expect(Date.now() - began).toBeLessThan(2500)
}, 20000)

test('a chunk the CDN sends too much of fails, and storage is not asked', async () => {
  const one = [crypto.randomBytes(6 * MiB)]
  chunkFake = await chunkServer(one, (_, start, _end, res) => {
    if (start === 0) {
      res.write(one[0].subarray(0, MiB), () => res.socket?.destroy())
      return
    }
    // The right range by its headers, but the whole chunk in the body.
    res.removeHeader('Content-Length')
    res.write(one[0].subarray(0, 6 * MiB - start))
    setTimeout(() => res.end(one[0].subarray(6 * MiB - start)), 300)
  })
  storage = await chunkServer(one)
  await expect(
    downloadCacheChunksConcurrent(
      withDirect(chunkFake, storage, one),
      archive,
      {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
    )
  ).rejects.toThrow('sent more than')
  expect(storage.requests.length).toBe(0)
}, 20000)

test('a chunk the CDN keeps failing is not asked of storage', async () => {
  const one = [crypto.randomBytes(6 * MiB)]
  const now = Date.now
  let skipped = 0
  jest.spyOn(Date, 'now').mockImplementation(() => now() + skipped)
  chunkFake = await chunkServer(one, (_c, _s, _e, res) => {
    // The two minutes a range may bring nothing are over by its second answer.
    if (chunkFake!.requests.length === 2) skipped = 121000
    answer(res, 503)
  })
  storage = await chunkServer(one)
  await expect(
    downloadCacheChunksConcurrent(
      withDirect(chunkFake, storage, one),
      archive,
      {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
    )
  ).rejects.toThrow('brought no data for 120 s')
  expect(storage.requests.length).toBe(0)
}, 20000)

test.each([
  ['after', 0, 300],
  ['before', 600, 300]
])(
  'the CDN reaching what storage has %s a refusal ends a chunk at once',
  async (_name, refusedAt, reachedAt) => {
    const one = [crypto.randomBytes(12 * MiB)]
    let cdn: http.ServerResponse | undefined
    chunkFake = await chunkServer(one, (_, start, _end, res) => {
      if (start > 0) return
      cdn = res
      res.write(one[0].subarray(0, MiB))
    })
    storage = await chunkServer(one, (_, start, end, res) => {
      if (start > MiB) {
        res.end(one[0].subarray(start, end + 1))
        return
      }
      // Refused, so the CDN has to bring it. It does, and then sends no more.
      setTimeout(() => answer(res, 403), refusedAt)
      setTimeout(() => cdn?.write(one[0].subarray(MiB, end + 1)), reachedAt)
    })
    const began = Date.now()
    await downloadCacheChunksConcurrent(
      withDirect(chunkFake, storage, one),
      archive,
      {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
    )
    expect(Date.now() - began).toBeLessThan(6000)
    expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
    expect(storage.requests.length).toBe(2)
  },
  20000
)

test('storage is not asked while another chunk waits for a connection', async () => {
  const two = [crypto.randomBytes(3 * MiB), crypto.randomBytes(MiB)]
  chunkFake = await chunkServer(two, (chunk, start, end, res) => {
    if (chunk === 0) crawl(two[0], start, end, res)
    else res.end(two[1].subarray(start, end + 1))
  })
  storage = await chunkServer(two)
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, two),
    archive,
    {timeoutInMs: 30000, segmentTimeoutInMs: 60000, downloadConcurrency: 1}
  )
  expect(Buffer.compare(fs.readFileSync(archive), Buffer.concat(two))).toBe(0)
  expect(storage.requests).toEqual([])
}, 20000)

test('storage is not asked when every chunk is as slow', async () => {
  const slow = [1, 3, 3].map(n => crypto.randomBytes(n * MiB))
  chunkFake = await chunkServer(slow, (chunk, start, end, res) =>
    crawl(slow[chunk], start, end, res)
  )
  storage = await chunkServer(slow)
  // The first chunk finishes before the others have been slow for 3 s.
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, slow),
    archive,
    {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
  )
  expect(Buffer.compare(fs.readFileSync(archive), Buffer.concat(slow))).toBe(0)
  expect(storage.requests).toEqual([])
}, 20000)

test('chunks that are all stuck come from storage, one at a time', async () => {
  const stuck = [crypto.randomBytes(MiB), crypto.randomBytes(MiB)]
  chunkFake = await chunkServer(stuck, () => {}) // no headers, ever
  storage = await chunkServer(stuck, (chunk, start, end, res) =>
    crawl(stuck[chunk], start, end, res, 40)
  )
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, stuck),
    archive,
    {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
  )
  expect(Buffer.compare(fs.readFileSync(archive), Buffer.concat(stuck))).toBe(0)
  expect(storage.requests.map(r => r.chunk).sort()).toEqual([0, 1])
  expect(storage.maxInFlight()).toBe(1)
}, 20000)

test('a chunk storage refuses does not keep it from the next one', async () => {
  const two = [crypto.randomBytes(4 * MiB), crypto.randomBytes(4 * MiB)]
  chunkFake = await chunkServer(two, (chunk, start, end, res) =>
    crawl(two[chunk], start, end, res)
  )
  let refused: number | undefined
  storage = await chunkServer(two, (chunk, start, end, res) => {
    refused ??= chunk
    if (chunk === refused) answer(res, 403)
    else res.end(two[chunk].subarray(start, end + 1))
  })
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, two),
    archive,
    {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
  )
  expect(Buffer.compare(fs.readFileSync(archive), Buffer.concat(two))).toBe(0)
  expect(storage.requests.map(r => r.chunk).sort()).toEqual([0, 1])
}, 20000)

// A signed URL's query, as the cache service hands them out.
const signature = 'verify=1797340000-SECRETMAC&X-Amz-Signature=SECRETSIG'

function logged(debug: jest.SpyInstance): string {
  return debug.mock.calls.flat().join('\n')
}

test('a chunk request that times out before its headers logs no part of its URL', async () => {
  const debug = jest.spyOn(core, 'debug').mockImplementation(() => {})
  let first = true
  chunkFake = await chunkServer(chunkBodies, (chunk, start, end, res) => {
    if (chunk === 1 && first) {
      first = false
      return // no headers, ever
    }
    res.end(chunkBodies[chunk].subarray(start, end + 1))
  })
  const chunks = listed(chunkFake).map(c => ({
    ...c,
    url: c.url.replace('verify=t', signature)
  }))
  await downloadCacheChunksConcurrent(chunks, archive, {
    timeoutInMs: 300,
    segmentTimeoutInMs: 10000
  })
  expect(
    Buffer.compare(fs.readFileSync(archive), Buffer.concat(chunkBodies))
  ).toBe(0)
  const logs = logged(debug)
  expect(logs).toContain('Cache chunk 2 range at byte 0: request timeout')
  expect(logs).not.toContain('SECRET')
  expect(logs).not.toContain('verify=')
})

test('a size probe that times out before its headers reports no part of its URL', async () => {
  const debug = jest.spyOn(core, 'debug').mockImplementation(() => {})
  fake = await fakeServer(fast, () => {
    // never answer
  })
  await expect(
    downloadCacheHttpClientConcurrent(`${fake.url}?${signature}`, archive, {
      timeoutInMs: 300,
      segmentTimeoutInMs: 60000
    })
  ).rejects.toThrow(/^Cache size request failed: request timeout$/)
  const logs = logged(debug)
  expect(logs).toContain('Cache size request attempt 1: request timeout')
  expect(logs).not.toContain('SECRET')
  expect(logs).not.toContain('verify=')
}, 20000)

const bigBody = crypto.randomBytes(64 * MiB)

// Serves bigBody as one chunk, writing it as fast as the connection takes it,
// and counts the bytes the connection has taken.
async function streamingServer(): Promise<() => number> {
  let taken = 0
  chunkFake = await chunkServer([bigBody], (chunk, start, end, res) => {
    let at = start
    const more = (): void => {
      while (at <= end) {
        const piece = bigBody.subarray(at, Math.min(at + 256 * 1024, end + 1))
        at += piece.length
        if (!res.write(piece, () => (taken += piece.length))) {
          res.once('drain', more)
          return
        }
      }
      res.end()
    }
    more()
  })
  return () => taken
}

// Makes the first archive write wait for hold before it starts, as a slow
// disk would; the writes after it go straight through.
async function slowFirstWrite(hold: () => Promise<void>): Promise<void> {
  const handle = await fs.promises.open(archive, 'w')
  await handle.close()
  const proto = Object.getPrototypeOf(handle)
  const write = proto.write
  let first = true
  jest.spyOn(proto, 'write').mockImplementation(async function (
    this: unknown,
    ...args: unknown[]
  ) {
    if (first) {
      first = false
      await hold()
    }
    return write.apply(this, args)
  })
}

async function downloadBigBody(timeoutInMs: number): Promise<void> {
  await downloadCacheChunksConcurrent(
    [{url: chunkFake!.urls[0], size: bigBody.length, chunk: 1}],
    archive,
    {timeoutInMs, segmentTimeoutInMs: 30000}
  )
  expect(Buffer.compare(fs.readFileSync(archive), bigBody)).toBe(0)
}

test('a slow disk holds the body back on the connection, not in memory', async () => {
  const taken = await streamingServer()
  let takenWhileHeld = -1
  await slowFirstWrite(async () => {
    // Held until the whole body has come or a second has passed.
    for (let t = 0; t < 1000 && taken() < bigBody.length; t += 20) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    takenWhileHeld = taken()
  })
  await downloadBigBody(5000)
  // While the first write waited, the connection took what fits in its socket
  // buffers and one read (about 1 MiB here), nowhere near the 64 MiB body.
  expect(takenWhileHeld).toBeLessThan(bigBody.length / 2)
})

test('time spent waiting on the disk is not a stall', async () => {
  await streamingServer()
  await slowFirstWrite(async () => {
    await new Promise(resolve => setTimeout(resolve, 1000))
  })
  await downloadBigBody(300)
  // One request: the second spent on the disk was not taken for a stalled
  // connection, so nothing was cut and resumed.
  expect(startsOf(chunkFake!, 0)).toEqual([0])
})

test('the archive is written a MiB at a time', async () => {
  await streamingServer()
  const handle = await fs.promises.open(archive, 'w')
  await handle.close()
  const write = jest.spyOn(Object.getPrototypeOf(handle), 'write')
  await downloadBigBody(5000)
  expect(write.mock.calls.length).toBeLessThanOrEqual(bigBody.length / MiB)
})

test('a chunk is done only once the disk has all of it', async () => {
  const one = [crypto.randomBytes(6 * MiB)]
  chunkFake = await chunkServer(one, (_, start, end, res) =>
    crawl(one[0], start, end, res)
  )
  storage = await chunkServer(one)
  const handle = await fs.promises.open(archive, 'w')
  await handle.close()
  const proto = Object.getPrototypeOf(handle)
  const write = proto.write
  jest.spyOn(proto, 'write').mockImplementation(async function (
    this: unknown,
    ...args: unknown[]
  ) {
    await new Promise(resolve => setTimeout(resolve, 200))
    return write.apply(this, args)
  })
  await downloadCacheChunksConcurrent(
    withDirect(chunkFake, storage, one),
    archive,
    {timeoutInMs: 30000, segmentTimeoutInMs: 60000}
  )
  expect(storage.requests.length).toBeGreaterThan(0)
  expect(Buffer.compare(fs.readFileSync(archive), one[0])).toBe(0)
}, 20000)
