import * as core from '@actions/core'
import * as utils from './cacheUtils.js'
import * as os from 'os'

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

async function uploadChunk(
  resourceUrl: string,
  openStream: () => NodeJS.ReadableStream,
  partNumber: number,
  start: number,
  end: number
): Promise<InternalS3CompletedPart> {
  core.debug(
    `Uploading chunk of size ${
      end - start + 1
    } bytes at offset ${start} with content range: ${getContentRange(
      start,
      end
    )}`
  )

  // Manually convert the readable stream to a buffer. S3 doesn't allow stream as input
  const chunks = await utils.streamToBuffer(openStream())

  try {
    // HACK: Using axios here as S3 API doesn't allow readable stream as input and Github's HTTP client is not able to send buffer as body
    const response = await axios.request({
      method: 'PUT',
      url: resourceUrl,
      headers: {
        'Content-Type': 'application/octet-stream'
      },
      data: chunks
    })
    return {
      ETag: response.headers.etag ?? '',
      PartNumber: partNumber
    }
  } catch (error) {
    core.debug(JSON.stringify(error))
    core.debug(JSON.stringify((error as AxiosError).response?.data))
    throw new Error(
      `Cache service responded with ${(error as AxiosError).response
        ?.status} during upload chunk.`
    )
  }
}

// Each piece is read into memory before its PUT, so a big piece lowers how many are in flight.
const maxConcurrentUploads = 16
const maxInFlightBytes = 512 * 1024 * 1024

/** How many pieces of pieceSize bytes uploadFileToS3 sends at once. */
export function uploadConcurrency(pieceSize: number, pieces: number): number {
  return Math.max(
    1,
    Math.min(
      maxConcurrentUploads,
      pieces,
      Math.floor(maxInFlightBytes / Math.max(pieceSize, 1))
    )
  )
}

export async function uploadFileToS3(
  preSignedURLs: string[],
  archivePath: string
): Promise<InternalS3CompletedPart[]> {
  const fileSize = utils.getArchiveFileSizeInBytes(archivePath)
  const numberOfChunks = preSignedURLs.length
  const chunkSize = Math.ceil(fileSize / numberOfChunks)
  const concurrency = uploadConcurrency(chunkSize, numberOfChunks)

  const fd = fs.openSync(archivePath, 'r')

  core.debug(
    `Uploading ${numberOfChunks} pieces, ${concurrency} at a time`
  )

  // A worker takes the next piece as soon as its last one is done. After a failure no
  // new piece starts, and the pieces in flight finish before the file is closed.
  const completedParts: InternalS3CompletedPart[] = new Array(numberOfChunks)
  let next = 0
  let failure: unknown
  const worker = async (): Promise<void> => {
    while (failure === undefined && next < numberOfChunks) {
      const chunkIndex = next++
      const start = chunkIndex * chunkSize
      const end = start + chunkSize - 1
      try {
        completedParts[chunkIndex] = await uploadChunk(
          preSignedURLs[chunkIndex],
          () =>
            fs
              .createReadStream(archivePath, {
                fd,
                start,
                end,
                autoClose: false
              })
              .on('error', error => {
                core.debug(JSON.stringify(error))
                throw new Error(
                  `Cache upload failed because file read failed with ${error.message}`
                )
              }),
          chunkIndex + 1,
          start,
          end
        )
      } catch (error) {
        failure ??= error
      }
    }
  }

  try {
    await Promise.all(Array.from({length: concurrency}, worker))
    if (failure !== undefined) throw failure
    return completedParts
  } finally {
    fs.closeSync(fd)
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
