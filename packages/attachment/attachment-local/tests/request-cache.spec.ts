/** Cache capacity, cancellation, and concurrent filesystem changes. */
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { RequestImageCache, type RequestImageCacheLimits } from '../src/request-cache.ts'

const disk = vi.hoisted(() => ({
  beforeStat: vi.fn<(path: string) => void | Promise<void>>(),
  beforeList: vi.fn<(path: string) => void | Promise<void>>(),
  beforeTouch: vi.fn<(path: string) => void | Promise<void>>(),
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async lstat(...args: Parameters<typeof actual.lstat>) {
      await disk.beforeStat(String(args[0]))
      return actual.lstat(...args)
    },
    async readdir(...args: Parameters<typeof actual.readdir>) {
      await disk.beforeList(String(args[0]))
      return actual.readdir(...args)
    },
    async lutimes(...args: Parameters<typeof actual.lutimes>) {
      await disk.beforeTouch(String(args[0]))
      return actual.lutimes(...args)
    },
  }
})

const limits: RequestImageCacheLimits = { maxBytes: 64, maxEntries: 4, ttlMs: 60_000 }

beforeEach(() => {
  disk.beforeStat.mockReset()
  disk.beforeList.mockReset()
  disk.beforeTouch.mockReset()
})

async function fixture(budget = limits) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-request-cache-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const report = vi.fn<(error: unknown) => void>()
  return { root, cache: new RequestImageCache(root, budget, report), report }
}

it('leaves a non-directory cache namespace intact and reports filesystem failures', async () => {
  const { root, cache, report } = await fixture()
  const namespace = join(root, 'request-images')
  const variant = cache.path('a'.repeat(64))
  await cache.sweep()
  await expect(readFile(namespace)).rejects.toHaveProperty('code', 'ENOENT')
  expect(report).not.toHaveBeenCalled()

  await writeFile(namespace, 'unrelated file')
  await expect(cache.usable(variant)).resolves.toBe(false)
  await cache.sweep()
  await cache.write(variant, Uint8Array.of(1))
  expect(report).toHaveBeenCalledTimes(3)
  expect(report).toHaveBeenNthCalledWith(1, new Error('The request-image cache requires real namespace directories.'))
  expect(report).toHaveBeenNthCalledWith(2, new Error('The request-image cache requires real namespace directories.'))
  expect(await readFile(namespace, 'utf8')).toBe('unrelated file')
})

it('ignores an evicted hit and reports other timestamp failures', async () => {
  const { cache, report } = await fixture()
  const variant = cache.path('a'.repeat(64))
  await cache.write(variant, Uint8Array.of(1))
  await rm(variant)
  await cache.touch(variant)
  expect(report).not.toHaveBeenCalled()

  const failure = Object.assign(new Error('timestamp write denied'), { code: 'EACCES' })
  disk.beforeTouch.mockRejectedValueOnce(failure)
  await cache.touch(variant)
  expect(report).toHaveBeenCalledExactlyOnceWith(failure)
})

it('rejects cancelled publication without creating a variant or trapping later writes', async () => {
  const { cache, report } = await fixture()
  const variant = cache.path('a'.repeat(64))
  const bytes = Uint8Array.of(1)
  const reason = new Error('request cancelled')
  await expect(cache.write(variant, bytes, AbortSignal.abort(reason))).rejects.toBe(reason)
  await expect(cache.usable(variant)).resolves.toBe(false)
  expect(report).not.toHaveBeenCalled()

  await cache.write(variant, bytes, new AbortController().signal)
  await expect(readFile(variant)).resolves.toEqual(Buffer.from(bytes))
})

it('sweeps only expired stages and evicts tied variants in stable path order', async () => {
  const { cache, report } = await fixture({ ...limits, maxEntries: 1 })
  const first = cache.path('a'.repeat(64))
  const last = cache.path('a'.repeat(63) + 'b')
  const shard = dirname(first)
  const expiredStage = `${first}.00000000-0000-0000-0000-000000000001.tmp`
  const freshStage = `${first}.00000000-0000-0000-0000-000000000002.tmp`
  const nonVariants = [join(shard, 'b'.repeat(64)), join(shard, 'aa-not-a-variant')]
  const childDirectory = join(shard, 'a'.repeat(63) + 'c')
  await mkdir(shard, { recursive: true })
  await mkdir(childDirectory)
  await Promise.all([first, last, expiredStage, freshStage, ...nonVariants].map(path => writeFile(path, 'fixture')))
  const equalTime = new Date(Date.now() - 10_000)
  const expired = new Date(Date.now() - 2 * limits.ttlMs)
  await Promise.all([utimes(first, equalTime, equalTime), utimes(last, equalTime, equalTime), utimes(expiredStage, expired, expired)])

  await cache.sweep()

  for (const deleted of [first, expiredStage]) await expect(readFile(deleted)).rejects.toHaveProperty('code', 'ENOENT')
  for (const kept of [last, freshStage, ...nonVariants]) await expect(readFile(kept, 'utf8')).resolves.toBe('fixture')
  await expect(cache.usable(childDirectory)).resolves.toBe(false)
  expect(report).not.toHaveBeenCalled()
})

it('tolerates a disappearing shard and variants removed or replaced during a sweep', async () => {
  const { cache, report } = await fixture()
  const vanished = cache.path('a'.repeat(64))
  const replaced = cache.path('a'.repeat(63) + 'b')
  const goneShard = cache.path('b'.repeat(64))
  const kept = cache.path('c'.repeat(64))
  for (const path of [vanished, replaced, goneShard, kept]) await cache.write(path, Uint8Array.of(1))
  disk.beforeStat.mockImplementation(async (path) => {
    if (path === vanished || path === replaced) await rm(path)
    if (path === replaced) await mkdir(path)
  })
  disk.beforeList.mockImplementation(async (path) => {
    if (path === dirname(goneShard)) await rm(path, { recursive: true })
  })

  await cache.sweep()
  disk.beforeStat.mockReset()
  disk.beforeList.mockReset()

  await expect(cache.usable(vanished)).resolves.toBe(false)
  await expect(cache.usable(replaced)).resolves.toBe(false)
  await expect(cache.usable(goneShard)).resolves.toBe(false)
  await expect(cache.usable(kept)).resolves.toBe(true)
  expect(report).not.toHaveBeenCalled()
})

it('reports a filesystem failure during eviction and preserves the variant', async () => {
  const { cache, report } = await fixture()
  const variant = cache.path('a'.repeat(64))
  await cache.write(variant, Uint8Array.of(1))
  const failure = Object.assign(new Error('variant metadata unavailable'), { code: 'EIO' })
  disk.beforeStat.mockImplementation((path) => { if (path === variant) throw failure })
  await cache.sweep()
  expect(report).toHaveBeenCalledExactlyOnceWith(failure)
  await expect(readFile(variant)).resolves.toEqual(Buffer.from([1]))
})
