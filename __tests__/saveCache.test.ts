import * as core from '@actions/core'
import * as path from 'path'
import {saveCache} from '../src/cache.js'
import * as cacheHttpClient from '../src/internal/cacheHttpClient.js'
import * as cacheUtils from '../src/internal/cacheUtils.js'
import {CacheFilename, CompressionMethod} from '../src/internal/constants.js'
import * as tar from '../src/internal/tar.js'
import {TypedResponse} from '@actions/http-client/lib/interfaces'
import {ITypedResponseWithError} from '../src/internal/contracts.js'
import {CommonsReserveCacheResponse} from '../src/internal/warpcache-ts-sdk/index.js'
import {HttpClientError} from '@actions/http-client'

jest.mock('../src/internal/cacheHttpClient')
jest.mock('../src/internal/cacheUtils')
jest.mock('../src/internal/tar')

beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {})
  jest.spyOn(core, 'debug').mockImplementation(() => {})
  jest.spyOn(core, 'info').mockImplementation(() => {})
  jest.spyOn(core, 'warning').mockImplementation(() => {})
  jest.spyOn(core, 'error').mockImplementation(() => {})
  jest.spyOn(cacheUtils, 'getCacheFileName').mockImplementation(cm => {
    const actualUtils = jest.requireActual('../src/internal/cacheUtils')
    return actualUtils.getCacheFileName(cm)
  })
  jest.spyOn(cacheUtils, 'resolvePaths').mockImplementation(async filePaths => {
    return filePaths.map(x => path.resolve(x))
  })
  jest.spyOn(cacheUtils, 'createTempDirectory').mockImplementation(async () => {
    return Promise.resolve('/foo/bar')
  })
  jest
    .spyOn(cacheHttpClient, 'getCacheVersion')
    .mockReturnValue('cache-version')
})

test('save with missing input should fail', async () => {
  const paths: string[] = []
  const primaryKey = 'Linux-node-bb828da54c148048dd17899ba9fda624811cfb43'
  await expect(saveCache(paths, primaryKey)).rejects.toThrowError(
    `Path Validation Error: At least one directory or file path is required`
  )
})

test('save with large cache outputs should fail', async () => {
  const filePath = 'node_modules'
  const primaryKey = 'Linux-node-bb828da54c148048dd17899ba9fda624811cfb43'
  const cachePaths = [path.resolve(filePath)]

  const createTarMock = jest.spyOn(tar, 'createTar')
  const logWarningMock = jest.spyOn(core, 'warning')

  const cacheSize = 11 * 1024 * 1024 * 1024 //~11GB
  jest
    .spyOn(cacheUtils, 'getArchiveFileSizeInBytes')
    .mockReturnValueOnce(cacheSize)
  const compression = CompressionMethod.Gzip
  const getCompressionMock = jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockReturnValueOnce(Promise.resolve(compression))

  const cacheId = await saveCache([filePath], primaryKey)
  expect(cacheId).toBe(-1)
  expect(logWarningMock).toHaveBeenCalledTimes(1)
  expect(logWarningMock).toHaveBeenCalledWith(
    'Failed to save: Cache size of ~11264 MB (11811160064 B) is over the data cap limit, not saving cache.'
  )

  const archiveFolder = '/foo/bar'

  expect(createTarMock).toHaveBeenCalledTimes(1)
  expect(createTarMock).toHaveBeenCalledWith(
    archiveFolder,
    cachePaths,
    compression
  )
  expect(getCompressionMock).toHaveBeenCalledTimes(1)
})

test('save with large cache outputs should fail in GHES with error message', async () => {
  const filePath = 'node_modules'
  const primaryKey = 'Linux-node-bb828da54c148048dd17899ba9fda624811cfb43'
  const cachePaths = [path.resolve(filePath)]

  const createTarMock = jest.spyOn(tar, 'createTar')
  const logWarningMock = jest.spyOn(core, 'warning')

  const cacheSize = 11 * 1024 * 1024 * 1024 //~11GB, over the 10GB limit
  jest
    .spyOn(cacheUtils, 'getArchiveFileSizeInBytes')
    .mockReturnValueOnce(cacheSize)
  const compression = CompressionMethod.Gzip
  const getCompressionMock = jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockReturnValueOnce(Promise.resolve(compression))

  jest.spyOn(cacheUtils, 'isGhes').mockReturnValueOnce(true)

  const reserveCacheMock = jest
    .spyOn(cacheHttpClient, 'reserveCache')
    .mockImplementation(async () => {
      const response: ITypedResponseWithError<CommonsReserveCacheResponse> = {
        statusCode: 400,
        result: null,
        headers: {},
        error: new HttpClientError(
          'The cache filesize must be between 0 and 1073741824 bytes',
          400
        )
      }
      return response
    })

  const cacheId = await saveCache([filePath], primaryKey)
  expect(cacheId).toBe(-1)
  expect(logWarningMock).toHaveBeenCalledTimes(1)
  expect(logWarningMock).toHaveBeenCalledWith(
    'Failed to save: The cache filesize must be between 0 and 1073741824 bytes'
  )

  const archiveFolder = '/foo/bar'
  expect(reserveCacheMock).toHaveBeenCalledTimes(1)
  expect(createTarMock).toHaveBeenCalledTimes(1)
  expect(createTarMock).toHaveBeenCalledWith(
    archiveFolder,
    cachePaths,
    compression
  )
  expect(getCompressionMock).toHaveBeenCalledTimes(1)
})

test('save with large cache outputs should fail in GHES without error message', async () => {
  const filePath = 'node_modules'
  const primaryKey = 'Linux-node-bb828da54c148048dd17899ba9fda624811cfb43'
  const cachePaths = [path.resolve(filePath)]

  const createTarMock = jest.spyOn(tar, 'createTar')
  const logWarningMock = jest.spyOn(core, 'warning')

  const cacheSize = 11 * 1024 * 1024 * 1024 //~11GB, over the 10GB limit
  jest
    .spyOn(cacheUtils, 'getArchiveFileSizeInBytes')
    .mockReturnValueOnce(cacheSize)
  const compression = CompressionMethod.Gzip
  const getCompressionMock = jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockReturnValueOnce(Promise.resolve(compression))

  jest.spyOn(cacheUtils, 'isGhes').mockReturnValueOnce(true)

  const reserveCacheMock = jest
    .spyOn(cacheHttpClient, 'reserveCache')
    .mockImplementation(async () => {
      const response: ITypedResponseWithError<CommonsReserveCacheResponse> = {
        statusCode: 400,
        result: null,
        headers: {}
      }
      return response
    })

  const cacheId = await saveCache([filePath], primaryKey)
  expect(cacheId).toBe(-1)
  expect(logWarningMock).toHaveBeenCalledTimes(1)
  expect(logWarningMock).toHaveBeenCalledWith(
    'Failed to save: Cache size of ~11264 MB (11811160064 B) is over the data cap limit, not saving cache.'
  )

  const archiveFolder = '/foo/bar'
  expect(reserveCacheMock).toHaveBeenCalledTimes(1)
  expect(createTarMock).toHaveBeenCalledTimes(1)
  expect(createTarMock).toHaveBeenCalledWith(
    archiveFolder,
    cachePaths,
    compression
  )
  expect(getCompressionMock).toHaveBeenCalledTimes(1)
})

test('save with reserve cache failure should fail', async () => {
  const paths = ['node_modules']
  const primaryKey = 'Linux-node-bb828da54c148048dd17899ba9fda624811cfb43'
  const logInfoMock = jest.spyOn(core, 'info')
  const reserveError = 'Unable to reserve cache'

  const reserveCacheMock = jest
    .spyOn(cacheHttpClient, 'reserveCache')
    .mockImplementation(async () => {
      const response: ITypedResponseWithError<CommonsReserveCacheResponse> = {
        statusCode: 500,
        result: null,
        headers: {},
        error: new HttpClientError(reserveError, 500)
      }
      return response
    })

  const createTarMock = jest.spyOn(tar, 'createTar')
  const saveCacheMock = jest.spyOn(cacheHttpClient, 'saveCache')
  const compression = CompressionMethod.Zstd
  const getCompressionMock = jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockReturnValueOnce(Promise.resolve(compression))

  const cacheId = await saveCache(paths, primaryKey)
  expect(cacheId).toBe(-1)
  expect(logInfoMock).toHaveBeenCalledTimes(1)
  expect(logInfoMock).toHaveBeenCalledWith(`Failed to save: ${reserveError}`)

  expect(reserveCacheMock).toHaveBeenCalledTimes(1)
  expect(reserveCacheMock).toHaveBeenCalledWith(
    primaryKey,
    expect.any(Number),
    expect.any(String)
  )
  expect(createTarMock).toHaveBeenCalledTimes(1)
  expect(saveCacheMock).toHaveBeenCalledTimes(0)
  expect(getCompressionMock).toHaveBeenCalledTimes(1)
})

test('save with server error should fail', async () => {
  const filePath = 'node_modules'
  const primaryKey = 'Linux-node-bb828da54c148048dd17899ba9fda624811cfb43'
  const cachePaths = [path.resolve(filePath)]
  const logWarningMock = jest.spyOn(core, 'warning')
  const reserveCacheMock = jest
    .spyOn(cacheHttpClient, 'reserveCache')
    .mockImplementation(async () => {
      const response: TypedResponse<CommonsReserveCacheResponse> = {
        statusCode: 200,
        result: {provider: 's3'},
        headers: {}
      }
      return response
    })

  jest.spyOn(cacheUtils, 'getArchiveFileSizeInBytes').mockReturnValue(1024)

  const createTarMock = jest.spyOn(tar, 'createTar')

  const saveCacheMock = jest
    .spyOn(cacheHttpClient, 'saveCache')
    .mockImplementationOnce(() => {
      throw new Error('HTTP Error Occurred')
    })
  const compression = CompressionMethod.Zstd
  const getCompressionMock = jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockReturnValueOnce(Promise.resolve(compression))

  await saveCache([filePath], primaryKey)
  expect(logWarningMock).toHaveBeenCalledTimes(1)
  expect(logWarningMock).toHaveBeenCalledWith(
    'Failed to save: HTTP Error Occurred'
  )

  expect(reserveCacheMock).toHaveBeenCalledTimes(1)
  expect(reserveCacheMock).toHaveBeenCalledWith(
    primaryKey,
    expect.any(Number),
    expect.any(String)
  )
  const archiveFolder = '/foo/bar'
  const archiveFile = path.join(archiveFolder, CacheFilename.Zstd)
  expect(createTarMock).toHaveBeenCalledTimes(1)
  expect(createTarMock).toHaveBeenCalledWith(
    archiveFolder,
    cachePaths,
    compression
  )
  expect(saveCacheMock).toHaveBeenCalledTimes(1)
  expect(saveCacheMock).toHaveBeenCalledWith(
    's3',
    primaryKey,
    expect.any(String),
    archiveFile,
    '',
    '',
    expect.any(Number),
    [],
    false,
    16
  )
  expect(getCompressionMock).toHaveBeenCalledTimes(1)
})

test('save with valid inputs uploads a cache', async () => {
  const filePath = 'node_modules'
  const primaryKey = 'Linux-node-bb828da54c148048dd17899ba9fda624811cfb43'
  const cachePaths = [path.resolve(filePath)]

  const uploadId = 'upload-id'
  const uploadKey = 'upload-key'
  const preSignedUrls = ['https://s3.test/part-1']
  const reserveCacheMock = jest
    .spyOn(cacheHttpClient, 'reserveCache')
    .mockImplementation(async () => {
      const response: TypedResponse<CommonsReserveCacheResponse> = {
        statusCode: 200,
        result: {
          provider: 's3',
          s3: {
            upload_id: uploadId,
            upload_key: uploadKey,
            pre_signed_urls: preSignedUrls
          }
        },
        headers: {}
      }
      return response
    })

  jest.spyOn(cacheUtils, 'getArchiveFileSizeInBytes').mockReturnValue(1024)

  const createTarMock = jest.spyOn(tar, 'createTar')

  const saveCacheMock = jest.spyOn(cacheHttpClient, 'saveCache')
  const compression = CompressionMethod.Zstd
  const getCompressionMock = jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockReturnValue(Promise.resolve(compression))

  await saveCache([filePath], primaryKey)

  expect(reserveCacheMock).toHaveBeenCalledTimes(1)
  expect(reserveCacheMock).toHaveBeenCalledWith(
    primaryKey,
    expect.any(Number),
    expect.any(String)
  )
  const archiveFolder = '/foo/bar'
  const archiveFile = path.join(archiveFolder, CacheFilename.Zstd)
  expect(createTarMock).toHaveBeenCalledTimes(1)
  expect(createTarMock).toHaveBeenCalledWith(
    archiveFolder,
    cachePaths,
    compression
  )
  expect(saveCacheMock).toHaveBeenCalledTimes(1)
  expect(saveCacheMock).toHaveBeenCalledWith(
    's3',
    primaryKey,
    expect.any(String),
    archiveFile,
    uploadId,
    uploadKey,
    expect.any(Number),
    preSignedUrls,
    false,
    16
  )
  expect(getCompressionMock).toHaveBeenCalledTimes(1)
})

test('save with non existing path should not save cache', async () => {
  const path = 'node_modules'
  const primaryKey = 'Linux-node-bb828da54c148048dd17899ba9fda624811cfb43'
  jest.spyOn(cacheUtils, 'resolvePaths').mockImplementation(async () => {
    return []
  })
  await expect(saveCache([path], primaryKey)).rejects.toThrowError(
    `Path Validation Error: Path(s) specified in the action for caching do(es) not exist, hence no cache is being saved.`
  )
})

const MiB = 1024 * 1024

// Saves an archive of archiveSize and returns how many chunks it reserved.
async function reservedChunks(
  archiveSize: number,
  chunked: boolean,
  uploadChunkSize?: number
): Promise<number> {
  jest.spyOn(cacheUtils, 'resolvePaths').mockResolvedValueOnce(['/x'])
  jest
    .spyOn(cacheUtils, 'getArchiveFileSizeInBytes')
    .mockReturnValueOnce(archiveSize)
  jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockReturnValueOnce(Promise.resolve(CompressionMethod.Zstd))
  jest.spyOn(cacheHttpClient, 'isChunkedMode').mockReturnValueOnce(chunked)
  const reserveCacheMock = jest
    .spyOn(cacheHttpClient, 'reserveCache')
    .mockResolvedValueOnce({statusCode: 200, result: {provider: 's3'}, headers: {}})
  await saveCache(
    ['node_modules'],
    'key',
    uploadChunkSize === undefined ? undefined : {uploadChunkSize}
  )
  const calls = reserveCacheMock.mock.calls
  return calls[calls.length - 1][1]
}

test('chunked mode keeps the default chunk count', async () => {
  for (const size of [1, 40 * MiB, 1000 * MiB, 5000 * MiB + 7]) {
    expect(await reservedChunks(size, true)).toBe(
      await reservedChunks(size, false)
    )
  }
  expect(await reservedChunks(1000 * MiB, true)).toBe(31)
})

test('chunked mode caps each piece at 256 MiB', async () => {
  // uploadFileToS3 cuts the archive into pieces of size / chunks, rounded up.
  const sizes = [256 * MiB + 1, 511 * MiB, 1536 * MiB, 3000 * MiB + 5]
  for (const uploadChunkSize of [256 * MiB, 1024 * MiB]) {
    for (const size of sizes) {
      const chunks = await reservedChunks(size, true, uploadChunkSize)
      expect(Math.ceil(size / chunks)).toBeLessThanOrEqual(256 * MiB)
    }
  }
  expect(await reservedChunks(1536 * MiB, true, 1024 * MiB)).toBe(6)
  // Outside chunked mode the count is as before: one 1.5 GiB piece.
  expect(await reservedChunks(1536 * MiB, false, 1024 * MiB)).toBe(1)
})

test('save passes on whether the reserve granted a chunked entry', async () => {
  const preSignedUrls = ['https://r2.test/1', 'https://r2.test/2']
  const saveCacheMock = jest.spyOn(cacheHttpClient, 'saveCache')
  for (const granted of [true, false, undefined]) {
    jest.spyOn(cacheUtils, 'resolvePaths').mockResolvedValueOnce(['/x'])
    jest
      .spyOn(cacheUtils, 'getArchiveFileSizeInBytes')
      .mockReturnValueOnce(64 * MiB)
    jest
      .spyOn(cacheUtils, 'getCompressionMethod')
      .mockReturnValueOnce(Promise.resolve(CompressionMethod.Zstd))
    jest.spyOn(cacheHttpClient, 'reserveCache').mockResolvedValueOnce({
      statusCode: 200,
      result: {
        provider: 'r2',
        s3: {
          chunked: granted,
          upload_id: 'upload-id',
          upload_key: 'upload-key',
          pre_signed_urls: preSignedUrls
        }
      },
      headers: {}
    })
    await saveCache(['node_modules'], 'key')
    expect(saveCacheMock).toHaveBeenLastCalledWith(
      's3',
      'key',
      expect.any(String),
      path.join('/foo/bar', CacheFilename.Zstd),
      'upload-id',
      'upload-key',
      2,
      preSignedUrls,
      granted === true,
      16
    )
  }
})

const GiB = 1024 * MiB

test('chunked mode keeps a big archive within 10,000 chunks by growing them', async () => {
  for (const size of [320 * GiB, 1000 * GiB]) {
    const chunks = await reservedChunks(size, true)
    expect(chunks).toBe(10000)
    expect(Math.ceil(size / chunks)).toBeLessThanOrEqual(256 * MiB)
  }
  expect(await reservedChunks(300 * GiB, true)).toBe(9600)
  // Outside chunked mode the count is as before.
  expect(await reservedChunks(320 * GiB, false)).toBe(10240)
})

test('a chunk size of 0 keeps the default instead of reserving Infinity chunks', async () => {
  expect(await reservedChunks(64 * MiB, true, 0)).toBe(2)
  expect(await reservedChunks(64 * MiB, false, 0)).toBe(2)
})

test("save hands the caller's upload concurrency to the uploader", async () => {
  const saveCacheMock = jest.spyOn(cacheHttpClient, 'saveCache')
  jest.spyOn(cacheUtils, 'resolvePaths').mockResolvedValueOnce(['/x'])
  jest
    .spyOn(cacheUtils, 'getArchiveFileSizeInBytes')
    .mockReturnValueOnce(64 * MiB)
  jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockReturnValueOnce(Promise.resolve(CompressionMethod.Zstd))
  jest.spyOn(cacheHttpClient, 'reserveCache').mockResolvedValueOnce({
    statusCode: 200,
    result: {
      provider: 'r2',
      s3: {
        chunked: true,
        upload_id: 'upload-id',
        upload_key: 'upload-key',
        pre_signed_urls: ['https://r2.test/1', 'https://r2.test/2']
      }
    },
    headers: {}
  })
  await saveCache(['node_modules'], 'key', {uploadConcurrency: 3})
  expect(saveCacheMock).toHaveBeenLastCalledWith(
    's3',
    'key',
    expect.any(String),
    path.join('/foo/bar', CacheFilename.Zstd),
    'upload-id',
    'upload-key',
    2,
    ['https://r2.test/1', 'https://r2.test/2'],
    true,
    3
  )
})
