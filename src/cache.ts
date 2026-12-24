import * as core from '@actions/core'
import * as path from 'path'
import * as utils from './internal/cacheUtils.js'
import * as cacheHttpClient from './internal/cacheHttpClient.js'
import {
  createTar,
  extractStreamingTar,
  extractTar,
  listTar
} from './internal/tar.js'
import {
  DownloadOptions,
  UploadOptions,
  getDownloadOptions,
  getUploadOptions
} from './options.js'
import {isSuccessStatusCode} from './internal/requestUtils.js'
import {HttpClientError} from '@actions/http-client'
import {getDownloadCommandPipeForWget} from './internal/downloadUtils.js'
import {ChildProcessWithoutNullStreams} from 'child_process'

// Chunks of a chunked entry reach the cache service's CDN as separate objects,
// which it caches only up to 512 MB each.
const maxChunkedModeChunkSize = 256 * 1024 * 1024
// The cache service refuses a chunked entry of more chunks than this.
const maxChunkedModeChunks = 10000

export class ValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ValidationError'
    Object.setPrototypeOf(this, ValidationError.prototype)
  }
}

export class ReserveCacheError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReserveCacheError'
    Object.setPrototypeOf(this, ReserveCacheError.prototype)
  }
}

function checkPaths(paths: string[]): void {
  if (!paths || paths.length === 0) {
    throw new ValidationError(
      `Path Validation Error: At least one directory or file path is required`
    )
  }
}

function checkKey(key: string): void {
  if (key.length > 512) {
    throw new ValidationError(
      `Key Validation Error: ${key} cannot be larger than 512 characters.`
    )
  }
  const regex = /^[^,]*$/
  if (!regex.test(key)) {
    throw new ValidationError(
      `Key Validation Error: ${key} cannot contain commas.`
    )
  }
}

/**
 * isFeatureAvailable to check the presence of Actions cache service
 *
 * @returns boolean return true if Actions cache service feature is available, otherwise false
 */

export function isFeatureAvailable(): boolean {
  return !!process.env['WARPBUILD_RUNNER_VERIFICATION_TOKEN']
}

let restoredOlderVersion = false

/**
 * Whether the last restoreCache restored a cache found under the version a
 * release before chunked mode saved with. saveCache saves under the current
 * version, so a caller that skips saving after an exact key match should save
 * in this case, or the key never gets an entry in the current version. A
 * lookup-only call, a miss or a failed restore leaves it false.
 *
 * @returns boolean true when the last restored cache came from the older version
 */
export function restoredFromOlderVersion(): boolean {
  return restoredOlderVersion
}

/**
 * Restores cache from keys
 *
 * @param paths a list of file paths to restore from the cache
 * @param primaryKey an explicit key for restoring the cache
 * @param restoreKeys an optional ordered list of keys to use for restoring the cache if no cache hit occurred for key
 * @param options cache download options. Set enableCrossArchArchive here to
 *                restore a cache saved on a different CPU architecture.
 * @param enableCrossOsArchive an optional boolean enabled to restore on windows any cache created on any platform
 * @returns string returns the key for the cache hit, otherwise returns undefined
 */
export async function restoreCache(
  paths: string[],
  primaryKey: string,
  restoreKeys?: string[],
  options?: DownloadOptions,
  enableCrossOsArchive = false
): Promise<string | undefined> {
  restoredOlderVersion = false
  const enableCrossArchArchive =
    getDownloadOptions(options).enableCrossArchArchive ?? false
  checkPaths(paths)
  checkKey(primaryKey)

  restoreKeys = restoreKeys ?? []

  core.debug('Resolved Restore Keys:')
  core.debug(JSON.stringify(restoreKeys))

  if (restoreKeys.length > 9) {
    throw new ValidationError(
      `Key Validation Error: Keys are limited to a maximum of 10.`
    )
  }
  for (const key of restoreKeys) {
    checkKey(key)
  }

  const compressionMethod = await utils.getCompressionMethod()
  let archivePath = ''
  try {
    // path are needed to compute version
    const cacheEntry = await cacheHttpClient.getCacheEntry(
      primaryKey,
      restoreKeys,
      paths,
      {
        compressionMethod,
        enableCrossOsArchive,
        enableCrossArchArchive
      }
    )

    if (!cacheEntry) {
      // Internal Error
      return undefined
    }

    archivePath = path.join(
      await utils.createTempDirectory(),
      utils.getCacheFileName(compressionMethod)
    )
    core.debug(`Archive Path: ${archivePath}`)

    const cacheKey = cacheEntry?.cache_entry?.cache_user_given_key ?? primaryKey

    if (cacheKey !== primaryKey) {
      core.info(`Cache hit for restore-key: ${cacheKey}`)
    } else {
      core.info(`Cache hit for: ${cacheKey}`)
    }

    switch (cacheEntry.provider) {
      case 's3':
      case 'r2': {
        const chunks = cacheEntry.s3?.chunks ?? []
        const archiveUrl = cacheEntry.s3?.pre_signed_url
        if (chunks.length === 0 && !archiveUrl) {
          return undefined
        }

        if (options?.lookupOnly) {
          core.info('Lookup only - skipping download')
          return cacheKey
        }

        try {
          if (chunks.length > 0) {
            await cacheHttpClient.downloadCacheChunks(chunks, archivePath)
          } else if (archiveUrl) {
            await cacheHttpClient.downloadCache('s3', archiveUrl, archivePath)
          }
        } catch (error) {
          core.debug(`Failed to download cache: ${error}`)
          core.info('Cache Miss. Failed to download cache.')
          return undefined
        }

        if (core.isDebug()) {
          await listTar(archivePath, compressionMethod)
        }

        const archiveFileSize = utils.getArchiveFileSizeInBytes(archivePath)
        core.info(
          `Cache Size: ~${Math.round(
            archiveFileSize / (1024 * 1024)
          )} MB (${archiveFileSize} B)`
        )

        await extractTar(archivePath, compressionMethod)

        core.info('Cache restored successfully')
        break
      }

      case 'gcs': {
        if (!cacheEntry.gcs?.cache_key) {
          return undefined
        }

        if (options?.lookupOnly) {
          core.info('Lookup only - skipping download')
          return cacheKey
        }

        const archiveLocation = `gs://${cacheEntry.gcs?.bucket_name}/${cacheEntry.gcs?.cache_key}`

        // For GCS, we do a streaming download which means that we extract the archive while we are downloading it.

        let readStream: NodeJS.ReadableStream | undefined
        let downloadCommandPipe: ChildProcessWithoutNullStreams | undefined

        if (cacheEntry?.gcs?.pre_signed_url) {
          downloadCommandPipe = getDownloadCommandPipeForWget(
            cacheEntry?.gcs?.pre_signed_url
          )
        } else {
          readStream = cacheHttpClient.downloadCacheStreaming(
            'gcs',
            archiveLocation,
            cacheEntry?.gcs?.short_lived_token?.access_token ?? ''
          )

          if (!readStream) {
            return undefined
          }
        }

        try {
          await extractStreamingTar(
            readStream,
            archivePath,
            compressionMethod,
            downloadCommandPipe
          )
        } catch (error) {
          core.debug(`Failed to download cache: ${error}`)
          core.info(
            `Streaming download failed. Likely a cloud provider issue. Retrying with multipart download`
          )
          // Wait 1 second
          await new Promise(resolve => setTimeout(resolve, 1000))
          // Try to download the cache using the non-streaming method
          try {
            await cacheHttpClient.downloadCache(
              cacheEntry.provider,
              archiveLocation,
              archivePath,
              cacheEntry.gcs?.short_lived_token?.access_token ?? ''
            )
          } catch (error) {
            core.debug(`Failed to download cache: ${error}`)
            core.info(
              `Multipart download failed. Likely a cloud provider issue. Retrying with basic download`
            )
            // Wait 1 second
            await new Promise(resolve => setTimeout(resolve, 1000))
            // Try to download the cache using the basic method
            try {
              await cacheHttpClient.downloadCacheSingleThread(
                cacheEntry.provider,
                archiveLocation,
                archivePath,
                cacheEntry.gcs?.short_lived_token?.access_token ?? ''
              )
            } catch (error) {
              core.info('Cache Miss. Failed to download cache.')
              return undefined
            }
          }

          if (core.isDebug()) {
            await listTar(archivePath, compressionMethod)
          }

          const archiveFileSize = utils.getArchiveFileSizeInBytes(archivePath)
          core.info(
            `Cache Size: ~${Math.round(
              archiveFileSize / (1024 * 1024)
            )} MB (${archiveFileSize} B)`
          )

          await extractTar(archivePath, compressionMethod)
        }
        core.info('Cache restored successfully')
        break
      }

      case 'azure_blob': {
        if (!cacheEntry.azure_blob?.pre_signed_url) {
          return undefined
        }

        if (options?.lookupOnly) {
          core.info('Lookup only - skipping download')
          return cacheKey
        }

        try {
          await cacheHttpClient.downloadCache(
            'azure_blob',
            cacheEntry.azure_blob?.pre_signed_url,
            archivePath
          )
        } catch (error) {
          core.info('Cache Miss. Failed to download cache.')
          return undefined
        }

        if (core.isDebug()) {
          await listTar(archivePath, compressionMethod)
        }

        const archiveFileSize = utils.getArchiveFileSizeInBytes(archivePath)
        core.info(
          `Cache Size: ~${Math.round(
            archiveFileSize / (1024 * 1024)
          )} MB (${archiveFileSize} B)`
        )

        await extractTar(archivePath, compressionMethod)

        core.info('Cache restored successfully')
        break
      }
    }

    restoredOlderVersion = cacheEntry.olderVersion === true
    return cacheKey
  } catch (error) {
    const typedError = error as Error
    if (typedError.name === ValidationError.name) {
      throw error
    } else {
      // Suppress all non-validation cache related errors because caching should be optional
      // Log server errors (5xx) as errors, all other errors as warnings.
      if (
        typedError instanceof HttpClientError &&
        typeof typedError.statusCode === 'number' &&
        typedError.statusCode >= 500
      ) {
        core.error(`Failed to restore: ${(error as Error).message}`)
      } else {
        core.warning(`Failed to restore: ${(error as Error).message}`)
      }
    }
  } finally {
    // Try to delete the archive to save space
    try {
      await utils.unlinkFile(archivePath)
    } catch (error) {
      core.debug(`Failed to delete archive: ${error}`)
    }
  }

  return undefined
}

/**
 * Saves a list of files with the specified key
 *
 * @param paths a list of file paths to be cached
 * @param key an explicit key for restoring the cache
 * @param options cache upload options. Set enableCrossArchArchive here to save
 *                a cache restorable on a different CPU architecture.
 * @param enableCrossOsArchive an optional boolean enabled to save cache on windows which could be restored on any platform
 * @returns number a positive id if the cache was saved, or -1 if it was not.
 *          The service keys caches by string, so the id carries no meaning
 *          beyond success; it matches @actions/cache v6 so upstream callers
 *          that test `!== -1` work unchanged.
 */
export async function saveCache(
  paths: string[],
  key: string,
  options?: UploadOptions,
  enableCrossOsArchive = false
): Promise<number> {
  checkPaths(paths)
  checkKey(key)

  const enableCrossArchArchive =
    getUploadOptions(options).enableCrossArchArchive ?? false

  const compressionMethod = await utils.getCompressionMethod()

  const cachePaths = await utils.resolvePaths(paths)
  let cacheKey = ''
  core.debug('Cache Paths:')
  core.debug(`${JSON.stringify(cachePaths)}`)

  if (cachePaths.length === 0) {
    throw new Error(
      `Path Validation Error: Path(s) specified in the action for caching do(es) not exist, hence no cache is being saved.`
    )
  }

  const archiveFolder = await utils.createTempDirectory()
  const archivePath = path.join(
    archiveFolder,
    utils.getCacheFileName(compressionMethod)
  )

  core.debug(`Archive Path: ${archivePath}`)

  try {
    await createTar(archiveFolder, cachePaths, compressionMethod)
    if (core.isDebug()) {
      await listTar(archivePath, compressionMethod)
    }
    const fileSizeLimit = 1000 * 1024 * 1024 * 1024 // 1000GB per repo limit
    const archiveFileSize = utils.getArchiveFileSizeInBytes(archivePath)
    core.debug(`File Size: ${archiveFileSize}`)

    if (archiveFileSize > fileSizeLimit) {
      throw new Error(
        `Cache size of ~${Math.round(
          archiveFileSize / (1024 * 1024)
        )} MB (${archiveFileSize} B) is over the 1000GB limit, not saving cache.`
      )
    }

    const cacheVersion = cacheHttpClient.getCacheVersion(
      paths,
      compressionMethod,
      enableCrossOsArchive,
      enableCrossArchArchive
    )

    core.debug('Reserving Cache')
    // Calculate number of chunks required. This is only required if backend is S3 as Google Cloud SDK will do it for us
    const uploadOptions = getUploadOptions(options)
    const maxChunkSize = uploadOptions?.uploadChunkSize ?? 32 * 1024 * 1024 // Default 32MB
    let numberOfChunks = Math.max(
      Math.floor(archiveFileSize / maxChunkSize),
      1
    )
    // Pieces are the archive size over numberOfChunks, rounded up, so the
    // floor above lets one reach twice maxChunkSize. A chunked entry has at
    // most 10,000 chunks, so a bigger archive gets bigger pieces.
    if (cacheHttpClient.isChunkedMode()) {
      numberOfChunks = Math.max(
        Math.min(numberOfChunks, maxChunkedModeChunks),
        Math.ceil(archiveFileSize / maxChunkedModeChunkSize)
      )
    }
    const reserveCacheResponse = await cacheHttpClient.reserveCache(
      key,
      numberOfChunks,
      cacheVersion
    )

    if (!isSuccessStatusCode(reserveCacheResponse?.statusCode)) {
      core.debug(`Failed to reserve cache: ${reserveCacheResponse?.statusCode}`)
      core.debug(
        `Reserve Cache Request: ${JSON.stringify({
          key,
          numberOfChunks,
          cacheVersion
        })}`
      )
      if (
        reserveCacheResponse?.statusCode === 400 ||
        !reserveCacheResponse?.error?.message
      ) {
        throw new Error(
          reserveCacheResponse?.error?.message ??
            `Cache size of ~${Math.round(
              archiveFileSize / (1024 * 1024)
            )} MB (${archiveFileSize} B) is over the data cap limit, not saving cache.`
        )
      }
      throw new ReserveCacheError(reserveCacheResponse.error.message)
    }

    switch (reserveCacheResponse.result?.provider) {
      case 's3':
      case 'r2':
        core.debug(`Saving Cache to S3`)
        cacheKey = await cacheHttpClient.saveCache(
          's3',
          key,
          cacheVersion,
          archivePath,
          reserveCacheResponse?.result?.s3?.upload_id ?? '',
          reserveCacheResponse?.result?.s3?.upload_key ?? '',
          numberOfChunks,
          reserveCacheResponse?.result?.s3?.pre_signed_urls ?? [],
          reserveCacheResponse?.result?.s3?.chunked === true,
          uploadOptions.uploadConcurrency
        )
        break

      case 'gcs':
        core.debug(`Saving Cache to GCS`)
        cacheKey = await cacheHttpClient.saveCache(
          'gcs',
          key,
          cacheVersion,
          archivePath,
          // S3 Params are undefined for GCS
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          reserveCacheResponse?.result?.gcs?.short_lived_token?.access_token ??
            '',
          reserveCacheResponse?.result?.gcs?.bucket_name ?? '',
          reserveCacheResponse?.result?.gcs?.cache_key ?? ''
        )
        break

      case 'azure_blob':
        core.debug(`Saving Cache to Azure Blob`)
        cacheKey = await cacheHttpClient.saveCache(
          'azure_blob',
          key,
          cacheVersion,
          archivePath,
          // S3 Params are undefined for GCS
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          // GCS Params are undefined for Azure Blob
          undefined,
          undefined,
          undefined,
          reserveCacheResponse?.result?.azure_blob?.pre_signed_url ?? ''
        )
    }
  } catch (error) {
    const typedError = error as Error
    if (typedError.name === ValidationError.name) {
      throw error
    } else if (typedError.name === ReserveCacheError.name) {
      core.info(`Failed to save: ${typedError.message}`)
    } else {
      core.warning(`Failed to save: ${typedError.message}`)
    }
  } finally {
    // Try to delete the archive to save space
    try {
      await utils.unlinkFile(archivePath)
    } catch (error) {
      core.debug(`Failed to delete archive: ${error}`)
    }
  }

  // cacheKey stays empty when the save was skipped or failed non-fatally.
  return cacheKey === '' ? -1 : 1
}

/**
 * Deletes an entire cache by cache key.
 * @param key The cache keys
 */
export async function deleteCache(
  paths: string[],
  key: string,
  enableCrossOsArchive = false,
  enableCrossArchArchive = false
): Promise<void> {
  checkKey(key)

  core.debug('Deleting Cache')
  core.debug(`Cache Key: ${key}`)

  const compressionMethod = await utils.getCompressionMethod()

  // In chunked mode a restore also finds the key under the older version, so
  // the entry there goes too, or the next run restores and saves it again.
  const markers = cacheHttpClient.isChunkedMode() ? [true, false] : [false]
  for (const chunked of markers) {
    const cacheVersion = cacheHttpClient.getCacheVersion(
      paths,
      compressionMethod,
      enableCrossOsArchive,
      enableCrossArchArchive,
      chunked
    )

    try {
      await cacheHttpClient.deleteCache(key, cacheVersion)
    } catch (error) {
      core.warning(`Failed to delete cache: ${error}`)
    }
  }
}
