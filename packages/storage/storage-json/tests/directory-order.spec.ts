/** Check creation order entirely through in-memory directory handles. */
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ensureStorageDirectory } from '../src/atomic.ts'

const io = vi.hoisted(() => ({ mkdir: vi.fn(), sync: vi.fn() }))
vi.mock('node:fs/promises', () => ({
  mkdir: io.mkdir,
  open: async (path: string) => ({ sync: async () => { io.sync(path) }, close: vi.fn() }),
}))

const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
afterEach(() => {
  Object.defineProperty(process, 'platform', hostPlatform)
  io.sync.mockClear()
})

it.each(['linux', 'win32'])('syncs new parents bottom up only on POSIX (%s)', async (platform) => {
  const root = resolve('sample')
  const unit = join(root, 'unit')
  const table = join(unit, 'table')
  Object.defineProperty(process, 'platform', { ...hostPlatform, value: platform })
  io.mkdir.mockResolvedValueOnce(unit).mockResolvedValueOnce(undefined)
  await ensureStorageDirectory(table)
  await ensureStorageDirectory(table)
  expect(io.sync.mock.calls).toEqual(platform === 'win32' ? [] : [[unit], [root]])
})
