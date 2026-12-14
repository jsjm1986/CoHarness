/** Check creation order entirely through in-memory directory handles. */
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ensureStorageDirectory } from '../src/atomic.ts'

const io = vi.hoisted(() => ({ mkdir: vi.fn(), sync: vi.fn() }))
vi.mock('node:fs/promises', () => ({
  mkdir: io.mkdir,
  open: async (path: string) => ({ sync: async () => { io.sync(path) }, close: vi.fn() }),
}))

it('syncs the parent of every newly created directory from the bottom up on POSIX', async () => {
  const root = join('/', 'sample')
  const unit = join(root, 'unit')
  const table = join(unit, 'table')
  io.mkdir.mockResolvedValueOnce(unit).mockResolvedValueOnce(undefined)
  await ensureStorageDirectory(table)
  await ensureStorageDirectory(table)
  expect(io.sync.mock.calls).toEqual(process.platform === 'win32' ? [] : [[unit], [root]])
})
