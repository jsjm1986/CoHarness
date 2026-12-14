/** Local editor byte round trips with memory-backed reads, publication and removal. */
import { Context } from '@deepseek-ai/cordis'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import * as io from '../src/fsio.ts'
import { LocalFileSystem } from '../src/index.ts'

const memory = vi.hoisted(() => ({ source: Buffer.alloc(0) }))
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  open: async () => {
    const bytes = memory.source
    let offset = 0
    return {
      stat: async () => ({ size: bytes.length, isFile: () => true }),
      read: async (target: Buffer, start: number, length: number) => {
        const bytesRead = bytes.copy(target, start, offset, offset + length)
        offset += bytesRead
        return { bytesRead, buffer: target }
      },
      close: async () => {},
    }
  },
}))

afterEach(() => { vi.restoreAllMocks() })

const source = { targetKey: FsTargetKey('draft.txt'), displayPath: 'draft.txt' }
const destination = { targetKey: FsTargetKey('final.txt'), displayPath: 'final.txt' }
const hunks = [{ lineNumber: 3, oldLines: ['before'], newLines: ['after'], isEndOfFile: false }]

async function fixture(text: string) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  memory.source = Buffer.from(text)
  const published = new Map<string, Buffer>()
  vi.spyOn(io, 'probe').mockImplementation(async (key) => {
    if (key !== source.targetKey && !published.has(key)) return null
    return { type: 'file', size: memory.source.length, mode: 0, version: FsVersion(published.has(key) ? 'after' : 'before') }
  })
  vi.spyOn(io, 'writeFileAtomic').mockImplementation(async (key, content) => { published.set(key, Buffer.from(content)) })
  const remove = vi.spyOn(io, 'removeFile').mockResolvedValue(undefined)
  await ctx.plugin(LocalFileSystem).await()
  return { fs: ctx.fs, published, remove }
}

it.each(['edit', 'patch', 'move'])('retains the UTF-8 marker and CRLF while matching a plain first line for %s', async (mode) => {
  const { fs, published } = await fixture('\uFEFFbefore\r\nnext\r\n')
  const outcome = mode === 'edit'
    ? await fs.editText(source, { oldString: 'before', newString: 'after', replaceAll: false })
    : mode === 'patch' ? await fs.patchText(source, hunks)
      : (await fs.moveFile(source, destination, { hunks })).destination
  expect(outcome.after).toBe('after\nnext\n')
  expect(published.get(mode === 'move' ? destination.targetKey : source.targetKey)).toEqual(Buffer.from('\uFEFFafter\r\nnext\r\n'))
})

it.each([
  { prefix: '\uFEFF', options: {} },
  { prefix: '\uFEFF', options: { hunks: [] } },
  { prefix: '', options: {} },
])('moves the exact UTF-8 source bytes without hunks (%j)', async ({ prefix, options }) => {
  const original = prefix + '初稿\r\nsecond\nlast'
  const { fs, published, remove } = await fixture(original)
  const moved = await fs.moveFile(source, destination, options)
  expect(moved.destination.after).toBe('初稿\nsecond\nlast')
  expect(published.get(destination.targetKey)).toEqual(Buffer.from(original))
  expect(remove).toHaveBeenCalledOnce()
})

it('keeps the default match view free of the marker and leaves unmarked edits unmarked', async () => {
  const { fs, published } = await fixture('before\n')
  await fs.patchText(source, hunks)
  expect(published.get(source.targetKey)).toEqual(Buffer.from('after\n'))
  vi.spyOn(fs, 'readBytes').mockResolvedValue(Buffer.from('\uFEFFbefore\n'))
  expect(await fs.readEditText(source)).toBe('before\n')
  expect(await fs.readEditText(source, undefined, fs.editMaxBytes, { preserveBom: true })).toBe('\uFEFFbefore\n')
})
