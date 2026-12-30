import * as core from '@actions/core'
import {HttpClient, HttpClientResponse} from '@actions/http-client'
import {IncomingMessage} from 'http'
import {setTimeout as delay} from 'timers/promises'
import {BlockBlobClient} from '@azure/storage-blob'
import * as buffer from 'buffer'
import * as fs from 'fs'
import * as stream from 'stream'
import * as util from 'util'

import * as utils from './cacheUtils.js'
import {SocketTimeout} from './constants.js'
import {DownloadOptions} from '../options.js'
import {retryHttpClientResponse} from './requestUtils.js'

import {Storage, TransferManager} from '@google-cloud/storage'
import {ChildProcessWithoutNullStreams, spawn} from 'child_process'

type TransferProgressEvent = {loadedBytes: number}

/**
 * Pipes the body of a HTTP response to a stream
 *
 * @param response the HTTP response
 * @param output the writable stream
 */
async function pipeResponseToStream(
  response: HttpClientResponse,
  output: NodeJS.WritableStream,
  progress?: DownloadProgress
): Promise<void> {
  const pipeline = util.promisify(stream.pipeline)
  await pipeline(
    response.message,
    new stream.Transform({
      transform(chunk, encoding, callback) {
        if (progress) {
          progress.setReceivedBytes(
            progress.getTransferredBytes() + chunk.length
          )
        }
        this.push(chunk)
        callback()
      }
    }),
    output
  )
}

/**
 * Class for tracking the download state and displaying stats.
 */
export class DownloadProgress {
  contentLength: number
  segmentIndex: number
  segmentSize: number
  segmentOffset: number
  receivedBytes: number
  startTime: number
  displayedComplete: boolean
  timeoutHandle?: ReturnType<typeof setTimeout>

  constructor(contentLength: number) {
    this.contentLength = contentLength
    this.segmentIndex = 0
    this.segmentSize = 0
    this.segmentOffset = 0
    this.receivedBytes = 0
    this.displayedComplete = false
    this.startTime = Date.now()
  }

  /**
   * Progress to the next segment. Only call this method when the previous segment
   * is complete.
   *
   * @param segmentSize the length of the next segment
   */
  nextSegment(segmentSize: number): void {
    this.segmentOffset = this.segmentOffset + this.segmentSize
    this.segmentIndex = this.segmentIndex + 1
    this.segmentSize = segmentSize
    this.receivedBytes = 0

    core.debug(
      `Downloading segment at offset ${this.segmentOffset} with length ${this.segmentSize}...`
    )
  }

  /**
   * Sets the number of bytes received for the current segment.
   *
   * @param receivedBytes the number of bytes received
   */
  setReceivedBytes(receivedBytes: number): void {
    this.receivedBytes = receivedBytes
  }

  /**
   * Returns the total number of bytes transferred.
   */
  getTransferredBytes(): number {
    return this.segmentOffset + this.receivedBytes
  }

  /**
   * Returns true if the download is complete.
   */
  isDone(): boolean {
    return this.getTransferredBytes() === this.contentLength
  }

  /**
   * Prints the current download stats. Once the download completes, this will print one
   * last line and then stop.
   */
  display(): void {
    if (this.displayedComplete) {
      return
    }

    const transferredBytes = this.segmentOffset + this.receivedBytes
    const percentage = (100 * (transferredBytes / this.contentLength)).toFixed(
      1
    )
    const elapsedTime = Date.now() - this.startTime
    const downloadSpeed = (
      transferredBytes /
      (1024 * 1024) /
      (elapsedTime / 1000)
    ).toFixed(1)

    core.info(
      `Received ${transferredBytes} of ${this.contentLength} (${percentage}%), ${downloadSpeed} MBs/sec`
    )

    if (this.isDone()) {
      this.displayedComplete = true
    }
  }

  /**
   * Returns a function used to handle TransferProgressEvents.
   */
  onProgress(): (progress: TransferProgressEvent) => void {
    return (progress: TransferProgressEvent) => {
      this.setReceivedBytes(progress.loadedBytes)
    }
  }

  /**
   * Starts the timer that displays the stats.
   *
   * @param delayInMs the delay between each write
   */
  startDisplayTimer(delayInMs = 1000): void {
    const displayCallback = (): void => {
      this.display()

      if (!this.isDone()) {
        this.timeoutHandle = setTimeout(displayCallback, delayInMs)
      }
    }

    this.timeoutHandle = setTimeout(displayCallback, delayInMs)
  }

  /**
   * Stops the timer that displays the stats. As this typically indicates the download
   * is complete, this will display one last line, unless the last line has already
   * been written.
   */
  stopDisplayTimer(): void {
    if (this.timeoutHandle) {
      clearTimeout(this.timeoutHandle)
      this.timeoutHandle = undefined
    }

    this.display()
  }
}

/**
 * Download the cache using the Actions toolkit http-client
 *
 * @param archiveLocation the URL for the cache
 * @param archivePath the local path where the cache is saved
 */
export async function downloadCacheHttpClient(
  archiveLocation: string,
  archivePath: string
): Promise<void> {
  const writeStream = fs.createWriteStream(archivePath)
  const httpClient = new HttpClient('Warpbuilds/cache')
  const downloadResponse = await retryHttpClientResponse(
    'downloadCache',
    async () => httpClient.get(archiveLocation)
  )

  // Abort download if no traffic received over the socket.
  downloadResponse.message.socket.setTimeout(SocketTimeout, () => {
    downloadResponse.message.destroy()
    core.debug(`Aborting download, socket timed out after ${SocketTimeout} ms`)
  })

  await pipeResponseToStream(downloadResponse, writeStream)

  // Validate download size.
  const contentLengthHeader = downloadResponse.message.headers['content-length']

  if (contentLengthHeader) {
    const expectedLength = parseInt(contentLengthHeader)
    const actualLength = utils.getArchiveFileSizeInBytes(archivePath)

    if (actualLength !== expectedLength) {
      throw new Error(
        `Incomplete download. Expected file size: ${expectedLength}, actual file size: ${actualLength}`
      )
    }
  } else {
    core.debug('Unable to validate download, no Content-Length header')
  }
}

/**
 * Download the cache using the Actions toolkit http-client with multiple connections
 *
 * @param archiveLocation the URL for the cache
 * @param archivePath the local path where the cache is saved
 * @param connections number of connections to use
 */
export async function downloadCacheMultiConnection(
  archiveLocation: string,
  archivePath: string,
  connections: number
): Promise<void> {
  let fileHandle: fs.promises.FileHandle | null = null
  let downloadProgress: DownloadProgress | null = null
  try {
    fileHandle = await fs.promises.open(archivePath, 'w+')
    const httpClient = new HttpClient('Warpbuilds/cache')
    //Request 1 byte to get total content size
    const metadataResponse = await retryHttpClientResponse(
      'downloadCache',
      async () =>
        httpClient.get(archiveLocation, {
          Range: 'bytes=0-1'
        })
    )
    const contentRange = metadataResponse.message.headers['content-range']
    if (!contentRange) {
      console.log(await metadataResponse.readBody())
      throw new Error('Range request not supported by server')
    }
    const match = RegExp(/bytes \d+-\d+\/(\d+)/).exec(contentRange)
    if (!match) {
      throw new Error(
        'Content-Range header in server response not in correct format'
      )
    }
    const totalLength = parseInt(match[1])
    await fileHandle.truncate(totalLength)
    await fileHandle.sync()
    downloadProgress = new DownloadProgress(totalLength)
    downloadProgress.startDisplayTimer()
    const segmentSize = Math.ceil(totalLength / connections)
    const promises: Promise<void>[] = []
    for (let i = 0; i < connections; i++) {
      promises.push(
        (async () => {
          const rangeStart = i * segmentSize
          const rangeEnd = Math.min((i + 1) * segmentSize - 1, totalLength - 1)
          const downloadResponse = await retryHttpClientResponse(
            'downloadCache',
            async () =>
              httpClient.get(archiveLocation, {
                Range: `bytes=${rangeStart}-${rangeEnd}`
              })
          )

          const writeStream = fs.createWriteStream(archiveLocation, {
            fd: fileHandle.fd,
            autoClose: false,
            start: rangeStart
          })
          await pipeResponseToStream(
            downloadResponse,
            writeStream,
            downloadProgress
          )
        })()
      )
    }
    await Promise.all(promises)
  } finally {
    downloadProgress?.stopDisplayTimer()
    await fileHandle?.close()
  }
}

/**
 * Download cache in multipart using the Gcloud SDK
 *
 * @param archiveLocation the URL for the cache
 */
export async function downloadCacheMultipartGCP(
  storage: Storage,
  archiveLocation: string,
  archivePath: string
) {
  try {
    const {bucketName, objectName} =
      utils.retrieveGCSBucketAndObjectName(archiveLocation)

    const transferManager = new TransferManager(storage.bucket(bucketName))
    await transferManager.downloadFileInChunks(objectName, {
      destination: archivePath,
      noReturnData: true,
      validation: 'crc32c'
    })
  } catch (error) {
    core.debug(`Failed to download cache: ${error}`)
    throw error
  }
}

export async function downloadCacheGCP(
  storage: Storage,
  archiveLocation: string,
  archivePath: string
) {
  try {
    const timeoutDuration = 300000 // 5 minutes

    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Download timed out')), timeoutDuration)
    )

    const {bucketName, objectName} =
      utils.retrieveGCSBucketAndObjectName(archiveLocation)

    const downloadPromise = storage
      .bucket(bucketName)
      .file(objectName)
      .download({
        destination: archivePath,
        validation: 'crc32c'
      })

    try {
      await Promise.race([downloadPromise, timeoutPromise])
      core.debug(
        `Download completed for bucket: ${bucketName}, object: ${objectName}`
      )
    } catch (error) {
      core.debug(`Failed to download cache: ${error}`)
      throw error
    }
  } catch (error) {
    core.debug(`Failed to download cache: ${error}`)
    throw error
  }
}

/**
 * Download the cache to a provider writable stream using GCloud SDK
 *
 * @param archiveLocation the URL for the cache
 */
export function downloadCacheStreamingGCP(
  storage: Storage,
  archiveLocation: string
): NodeJS.ReadableStream | undefined {
  try {
    // The archiveLocation for GCP will be in the format of gs://<bucket-name>/<object-name>
    const {bucketName, objectName} =
      utils.retrieveGCSBucketAndObjectName(archiveLocation)

    storage
      .bucket(bucketName)
      .file(objectName)
      .getMetadata()
      .then(data => {
        core.info(`File size: ${data[0]?.size} bytes`)
      })

    return storage.bucket(bucketName).file(objectName).createReadStream()
  } catch (error) {
    core.debug(`Failed to download cache: ${error}`)
    throw error
  }
}

export function getDownloadCommandPipeForWget(
  url: string
): ChildProcessWithoutNullStreams {
  return spawn('wget', ['-qO', '-', url])
}

// Newer download tech

/**
 * Download the cache using the Actions toolkit http-client concurrently, in
 * 4 MiB ranges. A range is cut only when its bytes stop coming for
 * options.timeoutInMs; a slow but steady range is left to finish, because a
 * retry would only rejoin the store's slow first read of that object. A cut or
 * dropped range resumes from the bytes it already has. The whole download gets
 * options.segmentTimeoutInMs, after which it fails and the restore is a miss.
 *
 * @param archiveLocation the URL for the cache
 * @param archivePath the local path where the cache is saved
 */
export async function downloadCacheHttpClientConcurrent(
  archiveLocation: string,
  archivePath: fs.PathLike,
  options: DownloadOptions
): Promise<void> {
  await downloadObjects(archivePath, options, async run => {
    // Use Range request to get total file size (works with PresignGetObject URLs)
    const {contentRange, etag} = await probeSize(run, archiveLocation)
    if (!contentRange) {
      throw new Error(
        'Content-Range header not found - server may not support range requests'
      )
    }

    // Parse "bytes 0-0/12345" to get total length (12345)
    const match = contentRange.match(/bytes \d+-\d+\/(\d+)/)
    const lengthHeader = match?.[1]

    if (!lengthHeader) {
      throw new Error(
        'Could not parse total file size from Content-Range header'
      )
    }

    const length = parseInt(lengthHeader)
    if (Number.isNaN(length)) {
      throw new Error(`Could not interpret Content-Length: ${length}`)
    }
    return [{url: archiveLocation, size: length, etag}]
  })
}

export interface ArchiveObject {
  url: string
  // Reads the same chunk straight from storage: see downloadChunk.
  directUrl?: string
  size: number
  // The object's version from the size probe: every range must be of it.
  etag?: string
  // The chunk's number when the archive comes in chunks: range messages name
  // it.
  chunk?: number
}

/**
 * Downloads a cache stored as separate chunk objects into one archive, each
 * chunk after the ones before it and each with one request, so a CDN miss
 * fills a chunk with one fetch from storage. A chunk that crawls at the end is
 * also asked for from storage directly, in pieces. The chunks share one set of
 * connections and one deadline. The sizes come from the cache service, so
 * there is no size probe, and chunks are written once, so no If-Match.
 */
export async function downloadCacheChunksConcurrent(
  chunks: ArchiveObject[],
  archivePath: fs.PathLike,
  options: DownloadOptions
): Promise<void> {
  await downloadObjects(archivePath, options, async () => chunks)
}

const blockSize = 4 * 1024 * 1024

// A body is written this much at a time. It arrives in pieces of 16 to 64 KiB,
// and on Windows writing each one alone takes longer than downloading it.
const writeSize = 1024 * 1024

/**
 * Downloads the objects plan returns, one after another in the archive. plan
 * runs inside the download, so its requests count against the deadline.
 */
async function downloadObjects(
  archivePath: fs.PathLike,
  options: DownloadOptions,
  plan: (run: Run) => Promise<ArchiveObject[]>
): Promise<void> {
  const stallMs = options.timeoutInMs ?? 30000
  const budgetMs =
    options.segmentTimeoutInMs && options.segmentTimeoutInMs > 0
      ? options.segmentTimeoutInMs
      : 600000
  const archiveDescriptor = await fs.promises.open(archivePath, 'w')
  const httpClient = new HttpClient('Warpbuilds/cache', undefined, {
    socketTimeout: stallMs,
    keepAlive: true
  })
  const run = new Run(httpClient, budgetMs)
  let progress: DownloadProgress | undefined
  try {
    const objects = await plan(run)
    const length = objects.reduce((sum, o) => sum + o.size, 0)
    await archiveDescriptor.truncate(length)

    let bytesDownloaded = 0
    progress = new DownloadProgress(length)
    progress.startDisplayTimer()
    const progressFn = progress.onProgress()

    let base = 0
    const contexts = objects.map((o): RangeContext => {
      const c: RangeContext = {
        run,
        archiveLocation: o.url,
        directUrl: o.directUrl,
        etag: o.etag,
        chunk: o.chunk,
        fd: archiveDescriptor,
        base,
        length: o.size,
        stallMs,
        onBytes: n => {
          bytesDownloaded += n
          progressFn({loadedBytes: bytesDownloaded})
        }
      }
      base += o.size
      return c
    })
    const ranges = blocks(contexts)
    let waiting = objects.reduce(
      (n, o) => n + (o.chunk === undefined ? Math.ceil(o.size / blockSize) : 1),
      0
    )
    const workers = Math.min(options.downloadConcurrency ?? 10, waiting)
    const worker = async (): Promise<void> => {
      while (!run.failure) {
        const r = ranges.next()
        if (r.done) return
        waiting--
        const [c, offset, count] = r.value
        if (c.directUrl) {
          await downloadChunk(c, c.directUrl, () => waiting === 0)
        } else {
          await downloadRange(c, offset, count)
        }
      }
    }
    await Promise.all(
      Array.from({length: workers}, async () =>
        worker().catch(err => run.fail(err))
      )
    )
    if (run.failure) throw run.failure
    if (bytesDownloaded !== length) {
      throw new Error(
        `Cache download ended with ${bytesDownloaded} of ${length} bytes`
      )
    }
    if (run.crawled > 0) {
      core.info(
        `Cache download asked storage directly for the rest of ${run.crawled} slow chunk(s)`
      )
    }
    if (run.refused > 0) {
      core.info(
        `Cache download asked storage directly for ${run.refused} chunk(s) the CDN refused`
      )
    }
    if (run.resumed > 0) {
      core.info(
        `Cache download resumed ${run.resumed} time(s) after a stalled or dropped connection`
      )
    }
  } finally {
    progress?.stopDisplayTimer()
    run.close()
    httpClient.dispose()
    await archiveDescriptor.close()
  }
}

/**
 * One download's shared state: its deadline, the bodies being read, and the
 * first failure. A failure, or the deadline, closes every connection and ends
 * every sleep, so the download ends without waiting on its slowest request.
 */
class Run {
  failure: Error | undefined
  resumed = 0
  crawled = 0
  // The chunks the CDN refused, so storage brought them.
  refused = 0
  // Whether a chunk is being asked of storage: one is at a time.
  askingStorage = false
  // The speeds of the chunks that finished, in bytes per second.
  readonly speeds: number[] = []
  readonly live = new Set<IncomingMessage>()
  private readonly ended = new AbortController()
  private readonly timer: NodeJS.Timeout

  constructor(
    private readonly httpClient: HttpClient,
    budgetMs: number
  ) {
    // setTimeout can't wait longer than 2^31-1 ms.
    this.timer = setTimeout(
      () =>
        this.fail(
          new Error(
            `Cache download did not finish within ${Math.round(budgetMs / 1000)} s`
          )
        ),
      Math.min(budgetMs, 2 ** 31 - 1)
    )
  }

  // Disposing the client destroys its sockets, so requests still waiting for
  // headers fail too. Behind a proxy it can't reach them; they end at their
  // socket timeout.
  fail(err: Error): void {
    if (this.failure) return
    this.failure = err
    for (const m of this.live) m.destroy()
    this.httpClient.dispose()
    this.ended.abort()
  }

  close(): void {
    clearTimeout(this.timer)
    this.ended.abort()
  }

  // Waits ms, or less if the download ends first.
  async sleep(ms: number): Promise<void> {
    await delay(ms, undefined, {signal: this.ended.signal}).catch(
      () => undefined
    )
  }

  async get(
    url: string,
    range: string,
    etag?: string
  ): Promise<HttpClientResponse> {
    const headers: {[header: string]: string} = {Range: range}
    if (etag) headers['If-Match'] = etag
    return await this.httpClient.get(url, headers)
  }
}

/**
 * Asks for the first byte to learn the archive's size and version, retrying a
 * few times, and returns its Content-Range and ETag headers. Only the headers
 * are read.
 */
async function probeSize(
  run: Run,
  url: string
): Promise<{contentRange?: string; etag?: string}> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await run.get(url, 'bytes=0-0')
      res.message.destroy()
      const status = res.message.statusCode ?? 0
      if (status === 200 || status === 206) {
        return {
          contentRange: res.message.headers['content-range'],
          etag: res.message.headers['etag']
        }
      }
      if (!retryable(status) || attempt >= 3) {
        throw fatal(`Cache size request answered ${status}`)
      }
      core.debug(`Cache size request attempt ${attempt} answered ${status}`)
    } catch (err) {
      if (run.failure || err.fatal) throw run.failure ?? err
      if (attempt >= 3) {
        throw new Error(`Cache size request failed: ${reason(err)}`)
      }
      core.debug(`Cache size request attempt ${attempt}: ${reason(err)}`)
    }
    await run.sleep(5000)
  }
}

interface RangeContext {
  run: Run
  archiveLocation: string
  directUrl?: string
  // The archive's version from the size probe: every range must be of it.
  etag?: string
  // Ends this range early, without failing the download.
  signal?: AbortSignal
  // Refuses an answer that doesn't say it is as long as the range.
  needsLength?: boolean
  // The object's chunk number, when the archive comes in chunks.
  chunk?: number
  fd: fs.promises.FileHandle
  // Where the object's first byte goes in the archive.
  base: number
  length: number
  stallMs: number
  // Whether to write bytes as they come, not writeSize at a time.
  writeAtOnce?: () => boolean
  onBytes: (n: number) => void
}

// How messages name a range: with its chunk's number when the archive comes in
// chunks, since range offsets then start again in every chunk.
function rangeName(c: RangeContext): string {
  return c.chunk === undefined ? 'Cache range' : `Cache chunk ${c.chunk} range`
}

// Every range of every object, in archive order: 4 MiB ranges of a single
// object, one range per chunk.
function* blocks(
  contexts: RangeContext[]
): Generator<[RangeContext, number, number]> {
  for (const c of contexts) {
    const step = c.chunk === undefined ? blockSize : c.length
    for (let offset = 0; offset < c.length; offset += step) {
      yield [c, offset, Math.min(step, c.length - offset)]
    }
  }
}

// A chunk crawls when it brings less than crawlBytes in crawlSeconds, 3 MiB/s,
// and runs at under a quarter of the median speed of the chunks that finished.
const crawlSeconds = 3
const crawlBytes = crawlSeconds * 3 * 1024 * 1024
// The most requests the rest of a crawling chunk is split into.
const maxPieces = 8

function median(values: number[]): number | undefined {
  return [...values].sort((a, b) => a - b)[values.length >> 1]
}

/**
 * Downloads a chunk from the CDN and, if it crawls once no chunk is waiting for
 * a connection, asks storage for the rest of it as well. Storage can crawl too,
 * so it is asked for the rest in pieces, all at once: each piece that crawls is
 * a short one. The CDN's request goes on. The chunk is done once every byte of it
 * is written, whoever brought it: both write the same bytes at the same offsets.
 * What storage refuses is left to the CDN, and the rest to storage if the CDN
 * fails.
 *
 * A chunk the CDN refuses comes from storage at once, all of it, so nothing a
 * failing CDN sent is kept. It is one request: the CDN may be refusing every
 * chunk.
 *
 * On a slow connection every chunk is slow, and asking for them twice only makes
 * it slower. So a chunk is compared with the ones that finished, if any did, and
 * storage is asked for one chunk at a time.
 */
async function downloadChunk(
  c: RangeContext,
  directUrl: string,
  noneWaiting: () => boolean
): Promise<void> {
  const done = new AbortController()
  // Ends storage's requests: when the chunk is done, or can't be.
  const stopStorage = new AbortController()
  const began = Date.now()
  let asking = false
  // Lets another chunk ask storage, unless this one already has.
  const release = (): void => {
    if (asking) asking = c.run.askingStorage = false
  }
  // Where the CDN's request and each of storage's began, and has reached.
  const cdn = {from: 0, at: 0, end: c.length}
  const pieces: (typeof cdn)[] = []
  let counted = 0
  let isWhole = (): void => {}
  const whole = new Promise<void>(resolve => (isWhole = resolve))
  const get = async (
    url: string,
    part: typeof cdn,
    signal: AbortSignal
  ): Promise<void> =>
    downloadRange(
      {
        ...c,
        archiveLocation: url,
        signal,
        // Its bytes go over the CDN's, so they must be known to be the right ones.
        needsLength: url === directUrl,
        // Once storage is asked, the chunk may be waiting for a few of the CDN's
        // bytes, for a piece storage refuses.
        writeAtOnce: () => part === cdn && pieces.length > 0,
        onBytes: n => {
          part.at += n
          // Bytes that both brought count once.
          const written = pieces.reduce(
            (sum, p) => sum + Math.max(p.at - Math.max(p.from, cdn.at), 0),
            cdn.at
          )
          c.onBytes(written - counted)
          counted = written
          if (pieces.length > 0 && counted === c.length) isWhole()
        }
      },
      part.from,
      part.end - part.from
    )
  // The pieces storage refused. The CDN has to bring those.
  const refused: {end: number; err: Error}[] = []
  let cdnFailed = false
  const checkRefused = (): void => {
    const missing = refused.find(p => cdn.at < p.end)
    if (missing) throw missing.err
  }
  const getRest = async (from: number, most: number): Promise<void> => {
    // At least 4 MiB each, unless less than that is left.
    const rest = c.length - from
    const count = Math.max(Math.min(Math.floor(rest / blockSize), most), 1)
    const start = (i: number): number => from + Math.floor((rest * i) / count)
    for (let i = 0; i < count; i++) {
      pieces.push({from: start(i), at: start(i), end: start(i + 1)})
    }
    try {
      await Promise.all(
        pieces.map(async p =>
          get(directUrl, p, stopStorage.signal).catch(err => {
            refused.push({end: p.end, err})
            // Without the last piece the CDN has to go all the way, so the others
            // are no use.
            if (cdnFailed || p.end === c.length) checkRefused()
          })
        )
      )
      checkRefused()
    } finally {
      stopStorage.abort()
    }
  }
  const crawls = async (): Promise<boolean> => {
    const seen = [cdn.at]
    while (!done.signal.aborted && !cdnFailed) {
      await delay(1000, undefined, {signal: done.signal}).catch(() => undefined)
      seen.push(cdn.at)
      if (seen.length <= crawlSeconds) continue
      const got = cdn.at - seen[seen.length - 1 - crawlSeconds]
      const usual = median(c.run.speeds) ?? Infinity
      const slow = got < crawlBytes && got / crawlSeconds < usual / 4
      if (slow && !c.run.askingStorage && noneWaiting() && cdn.at < c.length) {
        break
      }
    }
    return !done.signal.aborted && !cdnFailed
  }
  let storage: Promise<void> | undefined
  const fromCdn = get(c.archiveLocation, cdn, done.signal).catch(async err => {
    // Only a refusal has a status here. After any other error what the CDN brought
    // may be wrong, or it took minutes of retries, and going through those for
    // every chunk is worse than no cache.
    if (c.run.failure || (!storage && err.status === undefined)) throw err
    core.debug(`${rangeName(c)} from the CDN: ${reason(err)}`)
    cdnFailed = true
    if (storage) {
      checkRefused()
    } else {
      c.run.refused++
      storage = getRest(0, 1)
    }
    await storage
  })
  const fromStorage = async (): Promise<void> => {
    if (await crawls()) {
      c.run.crawled++
      asking = c.run.askingStorage = true
      storage = getRest(cdn.at, maxPieces)
      try {
        return await storage
      } catch (err) {
        core.debug(`${rangeName(c)} from storage: ${reason(err)}`)
        release()
      }
    }
    await fromCdn
  }
  try {
    await Promise.race([whole, fromCdn, fromStorage()])
    c.run.speeds.push((c.length * 1000) / Math.max(Date.now() - began, 1))
  } finally {
    done.abort()
    stopStorage.abort()
    release()
  }
}

// How long a range may go with no bytes at all, across its retries, before it
// fails the download.
const maxQuietMs = 120000

/**
 * Downloads bytes offset..offset+count-1 into the archive, resuming after a
 * stall, a dropped connection or a server error until the range is whole or
 * c.signal ends it.
 */
async function downloadRange(
  c: RangeContext,
  offset: number,
  count: number
): Promise<void> {
  const end = offset + count - 1
  let got = 0
  let tries = 0
  let quietSince = Date.now()
  while (got < count && !c.signal?.aborted) {
    if (c.run.failure) throw c.run.failure
    if (tries > 0) c.run.resumed++
    tries++
    const start = offset + got
    let n = 0
    try {
      const res = await c.run.get(
        c.archiveLocation,
        `bytes=${start}-${end}`,
        c.etag
      )
      if (c.signal?.aborted) {
        res.message.destroy()
        return
      }
      const status = res.message.statusCode ?? 0
      if (status !== 206) {
        res.message.destroy()
        if (status === 412) {
          throw fatal('The cache archive changed while it was downloading')
        }
        const message = `${rangeName(c)} request answered ${status}`
        throw Object.assign(
          retryable(status) ? new Error(message) : fatal(message),
          {status}
        )
      }
      const contentRange = res.message.headers['content-range'] ?? ''
      if (contentRange !== `bytes ${start}-${end}/${c.length}`) {
        res.message.destroy()
        throw fatal(
          `${rangeName(c)} request for bytes ${start}-${end} answered "${contentRange}"`
        )
      }
      // A chunk's answer of the wrong length holds the wrong bytes, and storage
      // can finish the chunk before that shows. So none of it is written.
      const length = res.message.headers['content-length']
      const known = length !== undefined || c.needsLength
      if (c.chunk && known && Number(length) !== end - start + 1) {
        res.message.destroy()
        const message = `${rangeName(c)} request for bytes ${start}-${end} answered with ${length ?? 'an unknown number of'} bytes`
        // The CDN is asked again. Storage isn't: the CDN has the bytes too.
        throw c.needsLength ? fatal(message) : new Error(message)
      }
      n = await readBody(c, res.message, start, end - start + 1)
    } catch (err) {
      if (err.fatal || c.run.failure) throw c.run.failure ?? err
      core.debug(`${rangeName(c)} at byte ${start}: ${reason(err)}`)
    }
    if (c.signal?.aborted) return
    got += n
    if (n > 0) {
      quietSince = Date.now()
      continue
    }
    if (Date.now() - quietSince >= maxQuietMs) {
      throw new Error(
        `${rangeName(c)} at byte ${start} brought no data for ${Math.round(maxQuietMs / 1000)} s`
      )
    }
    await c.run.sleep(Math.min(1000 * 2 ** Math.min(tries - 1, 3), 10000))
  }
}

// Statuses worth asking again for: server errors and throttling.
function retryable(status: number): boolean {
  return status >= 500 || status === 429 || status === 408
}

// An error that retrying the range can't fix: it fails the whole download.
function fatal(message: string): Error {
  return Object.assign(new Error(message), {fatal: true})
}

// What went wrong with a request, by its status or error code and never by
// its message: the http-client's request timeout puts the URL's path and
// query, signature and all, in its message.
function reason(err: {
  status?: unknown
  code?: unknown
  message?: unknown
}): string {
  if (typeof err.status === 'number') return `answered ${err.status}`
  if (typeof err.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(err.code)) {
    return err.code
  }
  if (String(err.message).startsWith('Request timeout')) {
    return 'request timeout'
  }
  return 'request failed'
}

/**
 * Writes the body into the archive at position and returns how many bytes it
 * wrote. It is read about writeSize at a time and written before more is read,
 * so a slow disk holds the body back on the connection rather than in memory,
 * and only time spent waiting on the network counts towards stallMs: the body is
 * closed when no bytes come for that long, and what came before is kept. Bytes
 * count, here and for onBytes, only once they are written. A body longer than
 * expected fails the download.
 */
async function readBody(
  c: RangeContext,
  msg: IncomingMessage,
  position: number,
  expected: number
): Promise<number> {
  c.run.live.add(msg)
  if (c.run.failure) msg.destroy()
  const cut = (): void => void msg.destroy()
  c.signal?.addEventListener('abort', cut)
  // The stall timer below replaces the socket's idle timeout, which would
  // also count the time spent writing to the disk.
  msg.socket?.setTimeout(0)
  let n = 0
  let held: Buffer[] = []
  let heldBytes = 0
  const write = async (): Promise<void> => {
    const data = Buffer.concat(held)
    held = []
    heldBytes = 0
    try {
      await writeAll(c.fd, data, c.base + position + n)
    } catch (err) {
      // Fails the download even when the CDN and storage share the chunk:
      // both write to the same disk.
      c.run.fail(fatal(`Writing the cache archive: ${err.message}`))
      throw c.run.failure
    }
    n += data.length
    c.onBytes(data.length)
  }
  let timer: NodeJS.Timeout | undefined
  const arm = (): void => {
    clearTimeout(timer)
    timer = setTimeout(
      () =>
        msg.destroy(
          Object.assign(new Error('no bytes came in time'), {code: 'STALLED'})
        ),
      c.stallMs
    )
  }
  try {
    arm()
    for await (const chunk of msg as AsyncIterable<Buffer>) {
      clearTimeout(timer)
      held.push(chunk)
      heldBytes += chunk.length
      if (n + heldBytes > expected) {
        throw fatal(
          `${rangeName(c)} at byte ${position} sent more than ${expected} bytes`
        )
      }
      if (
        heldBytes >= writeSize ||
        n + heldBytes === expected ||
        c.writeAtOnce?.()
      ) {
        await write()
      }
      arm()
    }
  } catch (err) {
    if (err.fatal) throw err
    core.debug(
      `${rangeName(c)} at byte ${position + n + heldBytes}: ${reason(err)}`
    )
  } finally {
    clearTimeout(timer)
    c.run.live.delete(msg)
    c.signal?.removeEventListener('abort', cut)
  }
  // The body ended early: what it brought is kept, unless nobody needs it.
  if (heldBytes > 0 && !c.run.failure && !c.signal?.aborted) await write()
  return n
}

// Writes all of buffer at position, however many writes that takes.
async function writeAll(
  fd: fs.promises.FileHandle,
  buffer: Buffer,
  position: number
): Promise<void> {
  let done = 0
  while (done < buffer.length) {
    const {bytesWritten} = await fd.write(
      buffer,
      done,
      buffer.length - done,
      position + done
    )
    if (bytesWritten <= 0) throw new Error('the write made no progress')
    done += bytesWritten
  }
}
