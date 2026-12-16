import * as core from '@actions/core'
import * as crypto from 'crypto'
import * as utils from './cacheUtils.js'
import * as os from 'os'
import {setTimeout as delay} from 'timers/promises'

import fs from 'fs'

import axios, {AxiosError} from 'axios'
import {InternalS3CompletedPart} from './contracts.js'

import {Storage, TransferManager} from '@google-cloud/storage'

function getContentRange(start: number, end: number): string {
  // Format: `bytes start-end/filesize
  // start and end are inclusive
  // filesize can be *
  // For a 200 byte chunk starting at byte 0:
  // Content-Range: bytes 0-199/*
  return `bytes ${start}-${end}/*`
}

// How many times a piece is sent before the upload fails.
const maxAttempts = 4

/**
 * How long one PUT of a piece of this many bytes may take before it is
 * aborted and retried: half a minute, plus two seconds per MiB.
 */
export function putTimeoutMs(bytes: number): number {
  return 30000 + Math.ceil(bytes / (512 * 1024)) * 1000
}

/**
 * PUTs piece to resourceUrl and returns its part. A network error, a timeout,
 * 429 or 5xx is retried with backoff, with the same bytes. A chunk PUT asks
 * the store not to replace an object it already has, so a retry answered 412
 * means an earlier attempt stored these bytes: the part's ETag is then their
 * MD5, as the store's own ETag for a single PUT is.
 */
async function uploadChunk(
  resourceUrl: string,
  piece: Buffer,
  partNumber: number,
  start: number,
  chunked: boolean,
  stop: AbortSignal
): Promise<InternalS3CompletedPart> {
  core.debug(
    `Uploading chunk of size ${
      piece.length
    } bytes at offset ${start} with content range: ${getContentRange(
      start,
      start + piece.length - 1
    )}`
  )

  const headers: {[header: string]: string} = {
    'Content-Type': 'application/octet-stream'
  }
  if (chunked) headers['If-None-Match'] = '*'

  for (let attempt = 1; ; attempt++) {
    if (stop.aborted) {
      throw new Error('Cache upload stopped after another piece failed.')
    }
    const abort = new AbortController()
    const onStop = (): void => abort.abort()
    stop.addEventListener('abort', onStop)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      abort.abort()
    }, putTimeoutMs(piece.length))
    try {
      // HACK: Using axios here as S3 API doesn't allow readable stream as input and Github's HTTP client is not able to send buffer as body
      const response = await axios.request({
        method: 'PUT',
        url: resourceUrl,
        headers,
        data: piece,
        signal: abort.signal
      })
      return {
        ETag: response.headers.etag ?? '',
        PartNumber: partNumber
      }
    } catch (error) {
      const status = (error as AxiosError).response?.status
      if (chunked && status === 412 && attempt > 1) {
        return {
          ETag: `"${crypto.createHash('md5').update(piece).digest('hex')}"`,
          PartNumber: partNumber
        }
      }
      // Never the error itself: it holds the signed URL and the piece's bytes.
      core.debug(
        `Cache piece ${partNumber} attempt ${attempt} failed: status ${
          status ?? 'none'
        }, code ${timedOut ? 'timeout' : (error as AxiosError).code ?? 'none'}`
      )
      const retryable =
        status === undefined || status === 429 || status >= 500
      if (!retryable || attempt >= maxAttempts || stop.aborted) {
        throw new Error(
          `Cache service responded with ${status} during upload chunk.`
        )
      }
    } finally {
      clearTimeout(timer)
      stop.removeEventListener('abort', onStop)
    }
    const backoffMs = 1000 * 2 ** (attempt - 1)
    await delay(backoffMs * (0.5 + Math.random() / 2), undefined, {
      signal: stop
    }).catch(() => undefined)
  }
}

/**
 * Reads piece.length bytes of the archive at position into piece. Fewer means
 * the archive changed since its size was taken, and uploading what is there
 * would commit a corrupt cache, so that fails the upload.
 */
async function readPiece(
  file: fs.promises.FileHandle,
  piece: Buffer,
  position: number,
  partNumber: number
): Promise<void> {
  let done = 0
  while (done < piece.length) {
    let bytesRead: number
    try {
      ;({bytesRead} = await file.read(
        piece,
        done,
        piece.length - done,
        position + done
      ))
    } catch (error) {
      throw new Error(
        `Cache upload failed because file read failed with ${error.message}`
      )
    }
    if (bytesRead === 0) break
    done += bytesRead
  }
  if (done !== piece.length) {
    throw new Error(
      `Cache upload failed because piece ${partNumber} has ${done} of its ${piece.length} bytes: the archive changed while it was uploading.`
    )
  }
}

// Each worker reads its pieces into one buffer of its own, so a big piece
// lowers how many are in flight.
const maxConcurrentUploads = 16
const maxInFlightBytes = 512 * 1024 * 1024

/**
 * How many pieces of pieceSize bytes uploadFileToS3 sends at once: at most
 * wanted, and fewer when that many pieces would hold over 512 MiB.
 */
export function uploadConcurrency(
  pieceSize: number,
  pieces: number,
  wanted = maxConcurrentUploads
): number {
  return Math.max(
    1,
    Math.min(
      wanted,
      pieces,
      Math.floor(maxInFlightBytes / Math.max(pieceSize, 1))
    )
  )
}

export async function uploadFileToS3(
  preSignedURLs: string[],
  archivePath: string,
  chunked = false,
  wantedConcurrency?: number
): Promise<InternalS3CompletedPart[]> {
  const fileSize = utils.getArchiveFileSizeInBytes(archivePath)
  const numberOfChunks = preSignedURLs.length
  const chunkSize = Math.ceil(fileSize / numberOfChunks)
  const concurrency = uploadConcurrency(
    chunkSize,
    numberOfChunks,
    wantedConcurrency
  )

  const file = await fs.promises.open(archivePath, 'r')

  core.debug(
    `Uploading ${numberOfChunks} pieces, ${concurrency} at a time`
  )

  // A worker takes the next piece as soon as its last one is done. After a failure no
  // new piece starts and the PUTs in flight are aborted; the file is closed once every
  // worker has stopped.
  const completedParts: InternalS3CompletedPart[] = new Array(numberOfChunks)
  const stop = new AbortController()
  let next = 0
  let failure: unknown
  const worker = async (): Promise<void> => {
    let buffer: Buffer | undefined
    while (failure === undefined && next < numberOfChunks) {
      const chunkIndex = next++
      const start = chunkIndex * chunkSize
      const length = Math.min(chunkSize, fileSize - start)
      try {
        if (length <= 0) {
          throw new Error(
            `Cache archive of ${fileSize} B is too small for ${numberOfChunks} pieces.`
          )
        }
        buffer ??= Buffer.allocUnsafe(chunkSize)
        const piece = buffer.subarray(0, length)
        await readPiece(file, piece, start, chunkIndex + 1)
        completedParts[chunkIndex] = await uploadChunk(
          preSignedURLs[chunkIndex],
          piece,
          chunkIndex + 1,
          start,
          chunked,
          stop.signal
        )
      } catch (error) {
        if (failure === undefined) {
          failure = error
          stop.abort()
        }
      }
    }
  }

  try {
    await Promise.all(Array.from({length: concurrency}, worker))
    if (failure !== undefined) throw failure
    return completedParts
  } finally {
    await file.close()
  }
}

/*
 * Uploads the cache to GCS
 * @param localArchivePath - The path to the cache archive
 * @param bucketName - The name of the bucket in GCS
 * @param objectName - The name of the object in GCS
 */
export async function multiPartUploadToGCS(
  storage: Storage,
  localArchivePath: string,
  bucketName: string,
  objectName: string
) {
  try {
    const transferManager = new TransferManager(storage.bucket(bucketName))

    await transferManager.uploadFileInChunks(localArchivePath, {
      uploadName: objectName
    })
  } catch (error) {
    core.debug(JSON.stringify(error))
    throw new Error(`Failed to upload to GCS: ${error}`)
  }
}
