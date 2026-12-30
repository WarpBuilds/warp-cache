import * as core from '@actions/core'
import {HttpClient} from '@actions/http-client'
import {
  downloadCache,
  downloadCacheChunks,
  getCacheEntry,
  getCacheVersion,
  isChunkedMode,
  reserveCache,
  saveCache
} from '../src/internal/cacheHttpClient.js'
import * as cacheUtils from '../src/internal/cacheUtils.js'
import {CompressionMethod} from '../src/internal/constants.js'
import * as downloadUtils from '../src/internal/downloadUtils.js'
import * as uploadUtils from '../src/internal/uploadUtils.js'
import {CommonsGetCacheResponse} from '../src/internal/warpcache-ts-sdk/index.js'

jest.mock('../src/internal/downloadUtils')
jest.mock('../src/internal/uploadUtils')

const envVars = [
  'SEGMENT_DOWNLOAD_TIMEOUT_MINS',
  'WARPBUILD_CACHE_DOWNLOAD_TIMEOUT_MINS',
  'WARPBUILD_CACHE_CHUNKED'
]
const savedEnv = envVars.map(v => process.env[v])
beforeEach(() => {
  for (const v of envVars) delete process.env[v]
  // The pinned versions below are the ones outside chunked mode.
  process.env['WARPBUILD_CACHE_CHUNKED'] = 'false'
})
afterAll(() => {
  envVars.forEach((v, i) => {
    if (savedEnv[i] === undefined) delete process.env[v]
    else process.env[v] = savedEnv[i]
  })
})

test('getCacheVersion with one path returns version', async () => {
  const paths = ['node_modules']
  const result = getCacheVersion(paths, undefined, true, true)
  expect(result).toEqual(
    'b3e0c6cb5ecf32614eeb2997d905b9c297046d7cbf69062698f25b14b4cb0985'
  )
})

test('getCacheVersion with multiple paths returns version', async () => {
  const paths = ['node_modules', 'dist']
  const result = getCacheVersion(paths, undefined, true, true)
  expect(result).toEqual(
    '165c3053bc646bf0d4fac17b1f5731caca6fe38e0e464715c0c3c6b6318bf436'
  )
})

test('getCacheVersion with zstd compression returns version', async () => {
  const paths = ['node_modules']
  const result = getCacheVersion(paths, CompressionMethod.Zstd, true, true)

  expect(result).toEqual(
    '273877e14fd65d270b87a198edbfa2db5a43de567c9a548d2a2505b408befe24'
  )
})

test('getCacheVersion with gzip compression returns version', async () => {
  const paths = ['node_modules']
  const result = getCacheVersion(paths, CompressionMethod.Gzip, true, true)

  expect(result).toEqual(
    '470e252814dbffc9524891b17cf4e5749b26c1b5026e63dd3f00972db2393117'
  )
})

test('getCacheVersion with enableCrossOsArchive as false returns version on windows', async () => {
  if (process.platform === 'win32') {
    const paths = ['node_modules']
    const result = getCacheVersion(paths, undefined, false, true)

    expect(result).toEqual(
      '2db19d6596dc34f51f0043120148827a264863f5c6ac857569c2af7119bad14e'
    )
  }
})

// The default path — cross-arch off — is what nearly every real cache uses,
// and it puts process.arch in the hash. Pinning per-arch keeps the assertion
// falsifiable without making it machine-dependent. If these move, every
// existing cache entry on that architecture becomes unreachable.
const versionByArch: {[arch: string]: string} = {
  x64: '4db507e773d235ae08e036b0be97988495ca65afc7d73e7b24b7f681cc177a7c',
  arm64: 'e75e9f4216900faee512f75905962d331834013fcf62fa550a909626526ec654'
}

test('getCacheVersion includes the architecture when cross-arch is off', async () => {
  const expected = versionByArch[process.arch]
  if (!expected) {
    throw new Error(
      `No pinned cache version for arch "${process.arch}". Add one rather than skipping.`
    )
  }

  expect(getCacheVersion(['node_modules'], undefined, true, false)).toEqual(
    expected
  )
})

test('getCacheVersion drops the architecture when cross-arch is on', async () => {
  expect(getCacheVersion(['node_modules'], undefined, true, true)).not.toEqual(
    getCacheVersion(['node_modules'], undefined, true, false)
  )
})

describe('getCacheEntry', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  const url = 'https://storage.test/cache'
  const token = 'private-token'
  test.each<CommonsGetCacheResponse>([
    {provider: 's3', s3: {pre_signed_url: `${url}?X-Amz-Signature=${token}`}},
    {
      provider: 'r2',
      s3: {
        pre_signed_url: `${url}?token=${token}`,
        chunks: [{url: `${url}/00001?verify=${token}`, size: 5}]
      }
    },
    {
      provider: 'gcs',
      gcs: {
        pre_signed_url: `${url}?X-Goog-Signature=${token}`,
        short_lived_token: {access_token: token}
      }
    },
    {
      provider: 'azure_blob',
      azure_blob: {pre_signed_url: `${url}?sig=${token}`}
    }
  ])('logs the matched key without $provider credentials', async response => {
    const debug = jest.spyOn(core, 'debug').mockImplementation(() => {})
    jest.spyOn(HttpClient.prototype, 'postJson').mockResolvedValueOnce({
      statusCode: 200,
      headers: {},
      result: {...response, cache_entry: {cache_user_given_key: 'node-old'}}
    })

    await getCacheEntry('node-new', ['node-'], ['node_modules'])

    const logs = debug.mock.calls.flat().join('\n')
    expect(logs).toContain('Cache Result:')
    expect(logs).toContain('node-old')
    expect(logs).not.toContain(url)
    expect(logs).not.toContain(token)
  })
})

test('chunked mode is on unless WARPBUILD_CACHE_CHUNKED is false', () => {
  delete process.env['WARPBUILD_CACHE_CHUNKED']
  expect(isChunkedMode()).toBe(true)
  for (const on of ['', 'true', '1', 'no']) {
    process.env['WARPBUILD_CACHE_CHUNKED'] = on
    expect(isChunkedMode()).toBe(true)
  }
  for (const off of ['false', 'FALSE', ' False ']) {
    process.env['WARPBUILD_CACHE_CHUNKED'] = off
    expect(isChunkedMode()).toBe(false)
  }
})

test('getCacheVersion adds the chunked marker in chunked mode', () => {
  delete process.env['WARPBUILD_CACHE_CHUNKED']
  // sha256 of "node_modules|chunked-v1|1.0", computed outside the code.
  expect(getCacheVersion(['node_modules'], undefined, true, true)).toEqual(
    '389efeadfd58042453e5ded30b6699941d9668485e4a94fac0da62a68da76deb'
  )
  const chunked = getCacheVersion(
    ['node_modules'],
    CompressionMethod.Zstd,
    false,
    false
  )
  process.env['WARPBUILD_CACHE_CHUNKED'] = 'false'
  expect(
    getCacheVersion(['node_modules'], CompressionMethod.Zstd, false, false)
  ).not.toEqual(chunked)
})

function capturePosts(statusCode: number): jest.SpyInstance {
  return jest
    .spyOn(HttpClient.prototype, 'postJson')
    .mockResolvedValue({statusCode, result: {}, headers: {}})
}

function bodyOf(post: jest.SpyInstance, call = 0): Record<string, unknown> {
  return post.mock.calls[call][1] as Record<string, unknown>
}

test('the lookup sends chunked only in chunked mode', async () => {
  const post = capturePosts(204)
  delete process.env['WARPBUILD_CACHE_CHUNKED']
  await getCacheEntry('key', [], ['node_modules'])
  process.env['WARPBUILD_CACHE_CHUNKED'] = 'false'
  await getCacheEntry('key', [], ['node_modules'])

  // Chunked mode looks twice on a miss, outside it once.
  expect(post).toHaveBeenCalledTimes(3)
  expect(post.mock.calls[0][0]).toMatch(/\/v1\/cache\/get$/)
  expect(bodyOf(post, 0).chunked).toBe(true)
  expect(bodyOf(post, 2).chunked).toBe(false)
  expect(bodyOf(post, 0).cache_version).not.toEqual(
    bodyOf(post, 2).cache_version
  )
  // The fallback asks for the version that chunked mode off sends.
  expect(bodyOf(post, 1).cache_version).toEqual(
    bodyOf(post, 2).cache_version
  )
})

test('a miss in chunked mode is looked up again under the older version', async () => {
  delete process.env['WARPBUILD_CACHE_CHUNKED']
  const entry: CommonsGetCacheResponse = {
    provider: 's3',
    cache_entry: {cache_user_given_key: 'key'},
    s3: {pre_signed_url: 'https://storage.test/cache'}
  }
  const post = jest
    .spyOn(HttpClient.prototype, 'postJson')
    .mockResolvedValueOnce({statusCode: 204, result: null, headers: {}})
    .mockResolvedValueOnce({statusCode: 200, result: entry, headers: {}})

  const found = await getCacheEntry('key', ['k'], ['node_modules'])

  expect(post).toHaveBeenCalledTimes(2)
  const {cache_version: first, ...firstRest} = bodyOf(post, 0)
  const {cache_version: second, ...secondRest} = bodyOf(post, 1)
  expect(first).toEqual(
    getCacheVersion(['node_modules'], undefined, false, false, true)
  )
  expect(second).toEqual(
    getCacheVersion(['node_modules'], undefined, false, false, false)
  )
  expect(secondRest).toEqual(firstRest)
  expect(found).toEqual({...entry, olderVersion: true})
})

test('a hit in chunked mode is not looked up again', async () => {
  delete process.env['WARPBUILD_CACHE_CHUNKED']
  const entry: CommonsGetCacheResponse = {
    provider: 's3',
    cache_entry: {cache_user_given_key: 'key'},
    s3: {pre_signed_url: 'https://storage.test/cache'}
  }
  const post = jest
    .spyOn(HttpClient.prototype, 'postJson')
    .mockResolvedValue({statusCode: 200, result: entry, headers: {}})

  const found = await getCacheEntry('key', [], ['node_modules'])

  expect(post).toHaveBeenCalledTimes(1)
  expect(found).toEqual(entry)
  expect(found?.olderVersion).toBeUndefined()
})

test('two misses in chunked mode return null, and both lookups keep the options', async () => {
  delete process.env['WARPBUILD_CACHE_CHUNKED']
  const post = jest
    .spyOn(HttpClient.prototype, 'postJson')
    .mockResolvedValue({statusCode: 404, result: null, headers: {}})

  const found = await getCacheEntry('key', [], ['node_modules'], {
    compressionMethod: CompressionMethod.Zstd,
    enableCrossOsArchive: true,
    enableCrossArchArchive: true
  })

  expect(found).toBeNull()
  expect(post).toHaveBeenCalledTimes(2)
  expect(bodyOf(post, 0).cache_version).toEqual(
    getCacheVersion(['node_modules'], CompressionMethod.Zstd, true, true, true)
  )
  expect(bodyOf(post, 1).cache_version).toEqual(
    getCacheVersion(['node_modules'], CompressionMethod.Zstd, true, true, false)
  )
})

test('reserve asks for a chunked entry only in chunked mode', async () => {
  const post = capturePosts(200)
  delete process.env['WARPBUILD_CACHE_CHUNKED']
  await reserveCache('key', 3, 'version')
  process.env['WARPBUILD_CACHE_CHUNKED'] = 'false'
  await reserveCache('key', 3, 'version')

  expect(post.mock.calls[0][0]).toMatch(/\/v1\/cache\/reserve$/)
  expect(bodyOf(post, 0)).toMatchObject({chunked: true, number_of_chunks: 3})
  expect(bodyOf(post, 1).chunked).toBe(false)
})

test('commit sends chunked only when the reserve granted it', async () => {
  const post = capturePosts(200)
  jest.spyOn(cacheUtils, 'getArchiveFileSizeInBytes').mockReturnValue(10)
  jest
    .spyOn(uploadUtils, 'uploadFileToS3')
    .mockResolvedValue([{ETag: '"e1"', PartNumber: 1}])
  // Chunked mode stays on: what decides the commit is the reserve's answer.
  delete process.env['WARPBUILD_CACHE_CHUNKED']
  const save = async (chunked?: boolean): Promise<string> =>
    saveCache(
      's3',
      'key',
      'version',
      '/foo/bar',
      'upload-id',
      'upload-key',
      1,
      ['https://s3.test/1'],
      chunked
    )
  await save(true)
  await save(false)
  await save(undefined)

  expect(post).toHaveBeenCalledTimes(3)
  expect(post.mock.calls[0][0]).toMatch(/\/v1\/cache\/commit$/)
  expect(bodyOf(post, 0)).toMatchObject({
    chunked: true,
    upload_id: 'upload-id',
    upload_key: 'upload-key',
    parts: [{ETag: '"e1"', PartNumber: 1}]
  })
  expect(bodyOf(post, 1).chunked).toBe(false)
  expect(bodyOf(post, 2).chunked).toBe(false)
})

test('saveCache hands the uploader whether the entry is chunked and the concurrency', async () => {
  capturePosts(200)
  jest.spyOn(cacheUtils, 'getArchiveFileSizeInBytes').mockReturnValue(10)
  const upload = jest
    .spyOn(uploadUtils, 'uploadFileToS3')
    .mockResolvedValue([{ETag: '"e1"', PartNumber: 1}])
  for (const chunked of [true, false]) {
    await saveCache(
      's3',
      'key',
      'version',
      '/foo/bar',
      'upload-id',
      'upload-key',
      1,
      ['https://s3.test/1'],
      chunked,
      3
    )
    expect(upload).toHaveBeenLastCalledWith(
      ['https://s3.test/1'],
      '/foo/bar',
      chunked,
      3
    )
  }
})

test('a missing S3 parameter is named without logging the signed URLs', async () => {
  const debug = jest.spyOn(core, 'debug').mockImplementation(() => {})
  jest.spyOn(cacheUtils, 'getArchiveFileSizeInBytes').mockReturnValue(10)
  const upload = jest.spyOn(uploadUtils, 'uploadFileToS3')
  await expect(
    saveCache(
      's3',
      'key',
      'version',
      '/foo/bar',
      '',
      'upload-key',
      1,
      ['https://r2.test/1?X-Amz-Signature=SECRETSIG'],
      true
    )
  ).rejects.toThrow('One of the following required parameters is missing')
  const logs = debug.mock.calls.flat().join('\n')
  expect(logs).toContain('S3 params are not set: uploadId')
  expect(logs).not.toContain('SECRET')
  expect(logs).not.toContain('r2.test')
  expect(upload).toHaveBeenCalledTimes(0)
})

test('downloadCacheChunks hands the chunks to the concurrent downloader', async () => {
  const chunksMock = jest
    .spyOn(downloadUtils, 'downloadCacheChunksConcurrent')
    .mockResolvedValue()
  process.env['WARPBUILD_CACHE_DOWNLOAD_TIMEOUT_MINS'] = '3'
  const chunks = [
    {url: 'https://cdn.test/1', direct_url: 'https://r2.test/1', size: 5},
    {url: 'https://cdn.test/2', size: 2}
  ]
  await downloadCacheChunks(chunks, '/foo/bar')
  expect(chunksMock).toHaveBeenCalledWith(
    [
      {
        url: 'https://cdn.test/1',
        directUrl: 'https://r2.test/1',
        size: 5,
        chunk: 1
      },
      {url: 'https://cdn.test/2', size: 2, chunk: 2}
    ],
    '/foo/bar',
    {timeoutInMs: 30000, segmentTimeoutInMs: 180000}
  )
})

test('downloadCacheChunks refuses a chunk without a usable URL or size', async () => {
  const chunksMock = jest.spyOn(
    downloadUtils,
    'downloadCacheChunksConcurrent'
  )
  for (const bad of [
    {size: 5},
    {url: '', size: 5},
    {url: 'https://cdn.test/2'},
    {url: 'https://cdn.test/2', size: -1},
    {url: 'https://cdn.test/2', size: 0},
    {url: 'https://cdn.test/2', size: 1.5},
    {url: 'https://cdn.test/2', size: '5' as unknown as number}
  ]) {
    await expect(
      downloadCacheChunks([{url: 'https://cdn.test/1', size: 5}, bad], '/x')
    ).rejects.toThrow('Cache chunk 2 has no usable URL or size')
  }
  expect(chunksMock).toHaveBeenCalledTimes(0)
})

test('downloadCache uses the concurrent http-client for s3', async () => {
  const concurrentMock = jest.spyOn(
    downloadUtils,
    'downloadCacheHttpClientConcurrent'
  )

  const archiveLocation = 'https://s3.test/download'
  const archivePath = '/foo/bar'

  await downloadCache('s3', archiveLocation, archivePath)

  expect(concurrentMock).toHaveBeenCalledTimes(1)
  expect(concurrentMock).toHaveBeenCalledWith(archiveLocation, archivePath, {
    timeoutInMs: 30000,
    segmentTimeoutInMs: undefined
  })
})

test('downloadCache limits s3 by WARPBUILD_CACHE_DOWNLOAD_TIMEOUT_MINS, not SEGMENT_DOWNLOAD_TIMEOUT_MINS', async () => {
  const concurrentMock = jest
    .spyOn(downloadUtils, 'downloadCacheHttpClientConcurrent')
    .mockResolvedValue()
  process.env['SEGMENT_DOWNLOAD_TIMEOUT_MINS'] = '2'
  await downloadCache('s3', 'https://s3.test/download', '/foo/bar')
  expect(concurrentMock).toHaveBeenLastCalledWith(
    'https://s3.test/download',
    '/foo/bar',
    {timeoutInMs: 30000, segmentTimeoutInMs: undefined}
  )
  process.env['WARPBUILD_CACHE_DOWNLOAD_TIMEOUT_MINS'] = '3'
  await downloadCache('s3', 'https://s3.test/download', '/foo/bar')
  expect(concurrentMock).toHaveBeenLastCalledWith(
    'https://s3.test/download',
    '/foo/bar',
    {timeoutInMs: 30000, segmentTimeoutInMs: 180000}
  )
})

test('downloadCache fails for gcs without a token', async () => {
  const concurrentMock = jest.spyOn(
    downloadUtils,
    'downloadCacheHttpClientConcurrent'
  )

  await expect(
    downloadCache('gcs', 'gs://bucket/key', '/foo/bar')
  ).rejects.toThrowError(
    'Unable to download cache from GCS. GCP token is not provided.'
  )

  expect(concurrentMock).toHaveBeenCalledTimes(0)
})

test('downloadCache does nothing for an unknown provider', async () => {
  const concurrentMock = jest.spyOn(
    downloadUtils,
    'downloadCacheHttpClientConcurrent'
  )
  const multipartGCPMock = jest.spyOn(
    downloadUtils,
    'downloadCacheMultipartGCP'
  )

  await downloadCache('nope', 'https://example.test/x', '/foo/bar')

  expect(concurrentMock).toHaveBeenCalledTimes(0)
  expect(multipartGCPMock).toHaveBeenCalledTimes(0)
})
