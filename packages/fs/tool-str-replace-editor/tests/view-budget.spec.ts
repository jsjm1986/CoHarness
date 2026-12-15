import type { Context } from '@deepseek-ai/cordis'
import { FsError, FsTargetKey, FsVersion, type FsDirEntry, type FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import { apply } from '../src/index.ts'

function target(displayPath: string): FsTarget {
  return { displayPath, targetKey: FsTargetKey(displayPath) }
}

function fixture(type: 'file' | 'directory', maxOutputChars = 250) {
  const file = target('/demo')
  const register = vi.fn<(tool: ToolDefinition) => void>()
  const value = 'one\ntwo\nthree\n'
  const fs = {
    resolve: async () => file,
    processPath: (item: FsTarget) => item.displayPath,
    stat: async () => ({ type, version: FsVersion('1') }),
    readText: vi.fn(async () => value),
    readEditText: vi.fn(async () => value),
    listDir: vi.fn<(directory: FsTarget, signal?: AbortSignal, maxEntries?: number) => Promise<FsDirEntry[]>>(),
  }
  const emit = vi.fn()
  const ctx = Object.assign({} as Context, { fs, tools: { register }, serial: vi.fn(), emit })
  apply(ctx, { maxOutputChars })
  const tool = register.mock.calls[0]?.[0]
  if (!tool) throw new Error('Missing editor')
  const exec = { signal: new AbortController().signal } as ToolRunContext
  const view = (range?: number[]) => tool.execute({
    command: 'view',
    path: file.displayPath,
    ...(range === undefined ? {} : { view_range: range }),
  }, exec)
  return { fs, view, file, exec, emit }
}

it('uses the provider byte budget for range reads and counts a trailing newline', async () => {
  const { fs, view, file, exec, emit } = fixture('file')
  await expect(view([2, 2])).resolves.toBe(
    "Here's the content of /demo with line numbers (which has a total of 4 lines) with view_range=[2, 2]:\n     2  two\n",
  )
  expect(fs.readEditText).toHaveBeenCalledWith(file, exec.signal)
  expect(fs.readText).not.toHaveBeenCalled()
  expect(emit).toHaveBeenCalledWith('fs/observed', file, { kind: 'present', version: '1' }, exec)
  await expect(view([3, -1])).resolves.toContain('     3  three\n     4  \n')
})

it('reports the input limit before recording a successful view', async () => {
  const { fs, view, emit } = fixture('file')
  fs.readEditText.mockRejectedValue(new FsError('File exceeds the input limit', 'FS_TOO_LARGE'))
  await expect(view([1, 1])).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
  expect(fs.readText).not.toHaveBeenCalled()
  expect(emit).not.toHaveBeenCalled()
})

it('shares one enumeration budget across both levels, including filtered names', async () => {
  const { fs, view, file, exec } = fixture('directory', 16)
  const child = target('/demo/a')
  const hidden: FsDirEntry[] = Array.from({ length: 16 }, (_, index) => ({
    name: '.item' + String(index),
    target: target('/demo/a/.item' + String(index)),
    type: 'file',
  }))
  fs.listDir.mockImplementation(async (directory, _, limit) => directory === file
    ? [{ name: 'a', type: 'directory', target: child }, { name: 'b', type: 'directory', target: target('/demo/b') }]
    : hidden.slice(0, limit))
  const result = await view()
  expect(fs.listDir.mock.calls).toEqual([[file, exec.signal, 17], [child, exec.signal, 15]])
  expect(result).toContain('<response clipped>')
  expect(result).not.toContain('.item')
})

it('preserves a short complete listing when no further entries remain', async () => {
  const { fs, view } = fixture('directory', 32)
  fs.listDir.mockResolvedValue([{ name: 'a', type: 'file', target: target('/demo/a') }])
  const result = await view()
  expect(result).toContain('d\t/demo\nf\t/demo/a\n')
  expect(result).not.toContain('<response clipped>')
})

it('marks a partial enumeration even when filtered names leave the output below the character limit', async () => {
  const { fs, view } = fixture('directory', 12)
  fs.listDir.mockResolvedValue(Array.from({ length: 13 }, (_, index) => ({
    name: '.item' + String(index),
    target: target('/demo/.item' + String(index)),
    type: 'file' as const,
  })))
  await expect(view()).resolves.toContain('d\t/demo\n<response clipped>')
})

it('keeps file views aligned at line and character boundaries', async () => {
  const full = fixture('file')
  full.fs.readEditText.mockResolvedValue('a😀\nnext')
  full.fs.readText.mockResolvedValue('a😀\nnext')
  const shown = String(await full.view())
  const cutoff = shown.indexOf('😀') + 1
  const clipped = fixture('file', cutoff)
  clipped.fs.readEditText.mockResolvedValue('a😀\nnext')
  clipped.fs.readText.mockResolvedValue('a😀\nnext')
  await expect(clipped.view()).resolves.toContain(shown.slice(0, cutoff - 1) + '<response clipped>')
  await expect(full.view([3, -1])).rejects.toThrow('within the range of lines')
  await expect(full.view([1, 3])).rejects.toThrow('smaller than the number of lines')
  await expect(full.view([2, 1])).rejects.toThrow('larger or equal')
  full.fs.readEditText.mockResolvedValue('')
  full.fs.readText.mockResolvedValue('')
  await expect(full.view()).resolves.toContain('total of 1 lines):\n     1  \n')
})
