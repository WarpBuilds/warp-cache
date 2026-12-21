import * as core from '@actions/core'
import * as path from 'path'
import {restoreCache, restoredFromOlderVersion} from '../src/cache.js'
import * as cacheHttpClient from '../src/internal/cacheHttpClient.js'
import * as cacheUtils from '../src/internal/cacheUtils.js'
import {CacheFilename, CompressionMethod} from '../src/internal/constants.js'
import {CommonsGetCacheResponse} from '../src/internal/warpcache-ts-sdk/index.js'
import * as tar from '../src/internal/tar.js'

const archiveUrl = 'https://s3.test/download'

function s3CacheEntry(userGivenKey: string): CommonsGetCacheResponse {
  return {
    provider: 's3',
    cache_entry: {cache_user_given_key: userGivenKey},
    s3: {pre_signed_url: archiveUrl}
  }
}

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
})

test('restore with no path should fail', async () => {
  const paths: string[] = []
  const key = 'node-test'
  await expect(restoreCache(paths, key)).rejects.toThrowError(
    `Path Validation Error: At least one directory or file path is required`
  )
})

test('restore with too many keys should fail', async () => {
  const paths = ['node_modules']
  const key = 'node-test'
  const restoreKeys = [...Array(20).keys()].map(x => x.toString())
  await expect(restoreCache(paths, key, restoreKeys)).rejects.toThrowError(
    `Key Validation Error: Keys are limited to a maximum of 10.`
  )
})

test('restore with large key should fail', async () => {
  const paths = ['node_modules']
  const key = 'foo'.repeat(512) // Over the 512 character limit
  await expect(restoreCache(paths, key)).rejects.toThrowError(
    `Key Validation Error: ${key} cannot be larger than 512 characters.`
  )
})

test('restore with invalid key should fail', async () => {
  const paths = ['node_modules']
  const key = 'comma,comma'
  await expect(restoreCache(paths, key)).rejects.toThrowError(
    `Key Validation Error: ${key} cannot contain commas.`
  )
})

test('restore with no cache found', async () => {
  const paths = ['node_modules']
  const key = 'node-test'

  jest.spyOn(cacheHttpClient, 'getCacheEntry').mockImplementation(async () => {
    return Promise.resolve(null)
  })

  const cacheKey = await restoreCache(paths, key)

  expect(cacheKey).toBe(undefined)
})

test('restore with server error should fail', async () => {
  const paths = ['node_modules']
  const key = 'node-test'
  const logWarningMock = jest.spyOn(core, 'warning')

  jest.spyOn(cacheHttpClient, 'getCacheEntry').mockImplementation(() => {
    throw new Error('HTTP Error Occurred')
  })

  const cacheKey = await restoreCache(paths, key)
  expect(cacheKey).toBe(undefined)
  expect(logWarningMock).toHaveBeenCalledTimes(1)
  expect(logWarningMock).toHaveBeenCalledWith(
    'Failed to restore: HTTP Error Occurred'
  )
})

test('restore with restore keys and no cache found', async () => {
  const paths = ['node_modules']
  const key = 'node-test'
  const restoreKey = 'node-'

  jest.spyOn(cacheHttpClient, 'getCacheEntry').mockImplementation(async () => {
    return Promise.resolve(null)
  })

  const cacheKey = await restoreCache(paths, key, [restoreKey])

  expect(cacheKey).toBe(undefined)
})

test('restore with gzip compressed cache found', async () => {
  const paths = ['node_modules']
  const key = 'node-test'

  const getCacheMock = jest.spyOn(cacheHttpClient, 'getCacheEntry')
  getCacheMock.mockImplementation(async () => {
    return Promise.resolve(s3CacheEntry(key))
  })

  const tempPath = '/foo/bar'

  const createTempDirectoryMock = jest.spyOn(cacheUtils, 'createTempDirectory')
  createTempDirectoryMock.mockImplementation(async () => {
    return Promise.resolve(tempPath)
  })

  const archivePath = path.join(tempPath, CacheFilename.Gzip)
  const downloadCacheMock = jest.spyOn(cacheHttpClient, 'downloadCache')

  const fileSize = 142
  const getArchiveFileSizeInBytesMock = jest
    .spyOn(cacheUtils, 'getArchiveFileSizeInBytes')
    .mockReturnValue(fileSize)

  const extractTarMock = jest.spyOn(tar, 'extractTar')

  const compression = CompressionMethod.Gzip
  const getCompressionMock = jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockReturnValue(Promise.resolve(compression))

  const cacheKey = await restoreCache(paths, key)

  expect(cacheKey).toBe(key)
  expect(getCacheMock).toHaveBeenCalledWith(key, [], paths, {
    compressionMethod: compression,
    enableCrossOsArchive: false,
    enableCrossArchArchive: false
  })
  expect(createTempDirectoryMock).toHaveBeenCalledTimes(1)
  expect(downloadCacheMock).toHaveBeenCalledWith('s3', archiveUrl, archivePath)
  expect(getArchiveFileSizeInBytesMock).toHaveBeenCalledWith(archivePath)

  expect(extractTarMock).toHaveBeenCalledTimes(1)
  expect(extractTarMock).toHaveBeenCalledWith(archivePath, compression)

  expect(getCompressionMock).toHaveBeenCalledTimes(1)
})

test('restore with zstd compressed cache found', async () => {
  const paths = ['node_modules']
  const key = 'node-test'

  const infoMock = jest.spyOn(core, 'info')

  const getCacheMock = jest.spyOn(cacheHttpClient, 'getCacheEntry')
  getCacheMock.mockImplementation(async () => {
    return Promise.resolve(s3CacheEntry(key))
  })
  const tempPath = '/foo/bar'

  const createTempDirectoryMock = jest.spyOn(cacheUtils, 'createTempDirectory')
  createTempDirectoryMock.mockImplementation(async () => {
    return Promise.resolve(tempPath)
  })

  const archivePath = path.join(tempPath, CacheFilename.Zstd)
  const downloadCacheMock = jest.spyOn(cacheHttpClient, 'downloadCache')

  const fileSize = 62915000
  const getArchiveFileSizeInBytesMock = jest
    .spyOn(cacheUtils, 'getArchiveFileSizeInBytes')
    .mockReturnValue(fileSize)

  const extractTarMock = jest.spyOn(tar, 'extractTar')
  const compression = CompressionMethod.Zstd
  const getCompressionMock = jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockReturnValue(Promise.resolve(compression))

  const cacheKey = await restoreCache(paths, key)

  expect(cacheKey).toBe(key)
  expect(getCacheMock).toHaveBeenCalledWith(key, [], paths, {
    compressionMethod: compression,
    enableCrossOsArchive: false,
    enableCrossArchArchive: false
  })
  expect(createTempDirectoryMock).toHaveBeenCalledTimes(1)
  expect(downloadCacheMock).toHaveBeenCalledWith('s3', archiveUrl, archivePath)
  expect(getArchiveFileSizeInBytesMock).toHaveBeenCalledWith(archivePath)
  expect(infoMock).toHaveBeenCalledWith(`Cache Size: ~60 MB (62915000 B)`)

  expect(extractTarMock).toHaveBeenCalledTimes(1)
  expect(extractTarMock).toHaveBeenCalledWith(archivePath, compression)
  expect(getCompressionMock).toHaveBeenCalledTimes(1)
})

test('restore with cache found for restore key', async () => {
  const paths = ['node_modules']
  const key = 'node-test'
  const restoreKey = 'node-'

  const infoMock = jest.spyOn(core, 'info')

  const getCacheMock = jest.spyOn(cacheHttpClient, 'getCacheEntry')
  getCacheMock.mockImplementation(async () => {
    return Promise.resolve(s3CacheEntry(restoreKey))
  })
  const tempPath = '/foo/bar'

  const createTempDirectoryMock = jest.spyOn(cacheUtils, 'createTempDirectory')
  createTempDirectoryMock.mockImplementation(async () => {
    return Promise.resolve(tempPath)
  })

  const archivePath = path.join(tempPath, CacheFilename.Zstd)
  const downloadCacheMock = jest.spyOn(cacheHttpClient, 'downloadCache')

  const fileSize = 142
  const getArchiveFileSizeInBytesMock = jest
    .spyOn(cacheUtils, 'getArchiveFileSizeInBytes')
    .mockReturnValue(fileSize)

  const extractTarMock = jest.spyOn(tar, 'extractTar')
  const compression = CompressionMethod.Zstd
  const getCompressionMock = jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockReturnValue(Promise.resolve(compression))

  const cacheKey = await restoreCache(paths, key, [restoreKey])

  expect(cacheKey).toBe(restoreKey)
  expect(getCacheMock).toHaveBeenCalledWith(key, [restoreKey], paths, {
    compressionMethod: compression,
    enableCrossOsArchive: false,
    enableCrossArchArchive: false
  })
  expect(createTempDirectoryMock).toHaveBeenCalledTimes(1)
  expect(downloadCacheMock).toHaveBeenCalledWith('s3', archiveUrl, archivePath)
  expect(getArchiveFileSizeInBytesMock).toHaveBeenCalledWith(archivePath)
  expect(infoMock).toHaveBeenCalledWith(`Cache Size: ~0 MB (142 B)`)

  expect(extractTarMock).toHaveBeenCalledTimes(1)
  expect(extractTarMock).toHaveBeenCalledWith(archivePath, compression)
  expect(getCompressionMock).toHaveBeenCalledTimes(1)
})

test('restore with dry run', async () => {
  const paths = ['node_modules']
  const key = 'node-test'
  const options = {lookupOnly: true}

  const getCacheMock = jest.spyOn(cacheHttpClient, 'getCacheEntry')
  getCacheMock.mockImplementation(async () => {
    return Promise.resolve(s3CacheEntry(key))
  })

  const downloadCacheMock = jest.spyOn(cacheHttpClient, 'downloadCache')

  const compression = CompressionMethod.Gzip
  const getCompressionMock = jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockReturnValue(Promise.resolve(compression))

  const cacheKey = await restoreCache(paths, key, undefined, options)

  expect(cacheKey).toBe(key)
  expect(getCompressionMock).toHaveBeenCalledTimes(1)
  expect(getCacheMock).toHaveBeenCalledWith(key, [], paths, {
    compressionMethod: compression,
    enableCrossOsArchive: false,
    enableCrossArchArchive: false
  })
  expect(downloadCacheMock).toHaveBeenCalledTimes(0)
})

const chunks = [
  {url: 'https://cdn.test/1', size: 3},
  {url: 'https://cdn.test/2', size: 1}
]

function chunkedEntry(userGivenKey: string): CommonsGetCacheResponse {
  return {
    provider: 'r2',
    cache_entry: {cache_user_given_key: userGivenKey},
    s3: {pre_signed_url: '', chunks}
  }
}

function restoreSetup(entry: cacheHttpClient.CacheLookup): {
  archivePath: string
  downloadCacheMock: jest.SpyInstance
  downloadChunksMock: jest.SpyInstance
  extractTarMock: jest.SpyInstance
} {
  jest.spyOn(cacheHttpClient, 'getCacheEntry').mockResolvedValueOnce(entry)
  jest.spyOn(cacheUtils, 'createTempDirectory').mockResolvedValue('/foo/bar')
  jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockResolvedValue(CompressionMethod.Zstd)
  jest.spyOn(cacheUtils, 'getArchiveFileSizeInBytes').mockReturnValue(4)
  return {
    archivePath: path.join('/foo/bar', CacheFilename.Zstd),
    downloadCacheMock: jest.spyOn(cacheHttpClient, 'downloadCache'),
    downloadChunksMock: jest.spyOn(cacheHttpClient, 'downloadCacheChunks'),
    extractTarMock: jest.spyOn(tar, 'extractTar')
  }
}

test('restore of a chunked entry downloads its chunks', async () => {
  const key = 'node-test'
  const {archivePath, downloadCacheMock, downloadChunksMock, extractTarMock} =
    restoreSetup(chunkedEntry(key))

  expect(await restoreCache(['node_modules'], key)).toBe(key)
  expect(downloadChunksMock).toHaveBeenCalledWith(chunks, archivePath)
  expect(downloadCacheMock).toHaveBeenCalledTimes(0)
  expect(extractTarMock).toHaveBeenCalledWith(
    archivePath,
    CompressionMethod.Zstd
  )
})

test('a chunked download that fails is a cache miss', async () => {
  const key = 'node-test'
  const infoMock = jest.spyOn(core, 'info')
  const {downloadChunksMock, extractTarMock} = restoreSetup(chunkedEntry(key))
  downloadChunksMock.mockRejectedValueOnce(
    new Error('Cache range request answered 403')
  )

  expect(await restoreCache(['node_modules'], key)).toBe(undefined)
  expect(infoMock).toHaveBeenCalledWith('Cache Miss. Failed to download cache.')
  expect(extractTarMock).toHaveBeenCalledTimes(0)
})

test('restore with no chunks uses the single object as before', async () => {
  const key = 'node-test'
  const entry = s3CacheEntry(key)
  entry.s3!.chunks = []
  const {archivePath, downloadCacheMock, downloadChunksMock} =
    restoreSetup(entry)

  expect(await restoreCache(['node_modules'], key)).toBe(key)
  expect(downloadCacheMock).toHaveBeenCalledWith('s3', archiveUrl, archivePath)
  expect(downloadChunksMock).toHaveBeenCalledTimes(0)
})

test('restore of an entry with neither chunks nor a URL is a miss', async () => {
  const key = 'node-test'
  const {downloadCacheMock, downloadChunksMock} = restoreSetup({
    provider: 's3',
    cache_entry: {cache_user_given_key: key},
    s3: {pre_signed_url: '', chunks: []}
  })

  expect(await restoreCache(['node_modules'], key)).toBe(undefined)
  expect(downloadCacheMock).toHaveBeenCalledTimes(0)
  expect(downloadChunksMock).toHaveBeenCalledTimes(0)
})

test('a lookup of a chunked entry downloads nothing', async () => {
  const key = 'node-test'
  const {downloadCacheMock, downloadChunksMock} = restoreSetup(
    chunkedEntry(key)
  )

  expect(
    await restoreCache(['node_modules'], key, undefined, {lookupOnly: true})
  ).toBe(key)
  expect(downloadCacheMock).toHaveBeenCalledTimes(0)
  expect(downloadChunksMock).toHaveBeenCalledTimes(0)
})

test('restore reports a cache found under the older version', async () => {
  const paths = ['node_modules']
  const key = 'node-test'
  jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockResolvedValue(CompressionMethod.Zstd)
  jest.spyOn(cacheUtils, 'createTempDirectory').mockResolvedValue('/foo/bar')
  jest.spyOn(cacheUtils, 'getArchiveFileSizeInBytes').mockReturnValue(142)
  const getCacheMock = jest.spyOn(cacheHttpClient, 'getCacheEntry')

  getCacheMock.mockResolvedValueOnce({
    ...s3CacheEntry(key),
    olderVersion: true
  })
  expect(await restoreCache(paths, key)).toBe(key)
  expect(restoredFromOlderVersion()).toBe(true)

  getCacheMock.mockResolvedValueOnce(s3CacheEntry(key))
  expect(await restoreCache(paths, key)).toBe(key)
  expect(restoredFromOlderVersion()).toBe(false)

  getCacheMock.mockResolvedValueOnce({
    ...s3CacheEntry(key),
    olderVersion: true
  })
  await restoreCache(paths, key)
  getCacheMock.mockResolvedValueOnce(null)
  expect(await restoreCache(paths, key)).toBeUndefined()
  expect(restoredFromOlderVersion()).toBe(false)
})

test('a lookup of a cache under the older version does not report it restored', async () => {
  const key = 'node-test'
  restoreSetup({...s3CacheEntry(key), olderVersion: true})

  expect(
    await restoreCache(['node_modules'], key, undefined, {lookupOnly: true})
  ).toBe(key)
  expect(restoredFromOlderVersion()).toBe(false)
})

test('a failed restore of a cache under the older version does not report it restored', async () => {
  const key = 'node-test'
  const {downloadCacheMock} = restoreSetup({
    ...s3CacheEntry(key),
    olderVersion: true
  })
  downloadCacheMock.mockRejectedValueOnce(
    new Error('Cache download answered 403')
  )

  expect(await restoreCache(['node_modules'], key)).toBeUndefined()
  expect(restoredFromOlderVersion()).toBe(false)
})

test('a restore that fails validation clears the last report', async () => {
  const key = 'node-test'
  restoreSetup({...s3CacheEntry(key), olderVersion: true})
  expect(await restoreCache(['node_modules'], key)).toBe(key)
  expect(restoredFromOlderVersion()).toBe(true)

  await expect(restoreCache([], key)).rejects.toThrow('Path Validation Error')
  expect(restoredFromOlderVersion()).toBe(false)
})
