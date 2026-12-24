import * as core from '@actions/core'
import {deleteCache} from '../src/cache.js'
import * as cacheHttpClient from '../src/internal/cacheHttpClient.js'
import * as cacheUtils from '../src/internal/cacheUtils.js'
import {CompressionMethod} from '../src/internal/constants.js'

jest.mock('../src/internal/cacheHttpClient', () => ({
  ...jest.requireActual('../src/internal/cacheHttpClient'),
  deleteCache: jest.fn()
}))
jest.mock('../src/internal/cacheUtils')

const paths = ['node_modules']
const key = 'node-test'
const deleteMock = cacheHttpClient.deleteCache as jest.Mock

function versionFor(chunked: boolean): string {
  return cacheHttpClient.getCacheVersion(
    paths,
    CompressionMethod.Zstd,
    false,
    false,
    chunked
  )
}

const savedChunked = process.env['WARPBUILD_CACHE_CHUNKED']
beforeEach(() => {
  delete process.env['WARPBUILD_CACHE_CHUNKED']
  jest.spyOn(core, 'debug').mockImplementation(() => {})
  jest.spyOn(core, 'warning').mockImplementation(() => {})
  jest
    .spyOn(cacheUtils, 'getCompressionMethod')
    .mockResolvedValue(CompressionMethod.Zstd)
})
afterAll(() => {
  if (savedChunked === undefined) delete process.env['WARPBUILD_CACHE_CHUNKED']
  else process.env['WARPBUILD_CACHE_CHUNKED'] = savedChunked
})

test('in chunked mode a delete removes the key under both versions', async () => {
  await deleteCache(paths, key)

  expect(deleteMock.mock.calls).toEqual([
    [key, versionFor(true)],
    [key, versionFor(false)]
  ])
})

test('a failed delete under one version still deletes under the other', async () => {
  deleteMock.mockRejectedValueOnce(
    new Error('Cache service responded with 500')
  )

  await deleteCache(paths, key)

  expect(deleteMock).toHaveBeenCalledTimes(2)
  expect(deleteMock).toHaveBeenLastCalledWith(key, versionFor(false))
  expect(core.warning).toHaveBeenCalledTimes(1)
})

test('outside chunked mode a delete removes the key under one version', async () => {
  process.env['WARPBUILD_CACHE_CHUNKED'] = 'false'

  await deleteCache(paths, key)

  expect(deleteMock.mock.calls).toEqual([[key, versionFor(false)]])
})
