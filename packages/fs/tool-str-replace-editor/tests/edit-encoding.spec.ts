/** Preserve source encoding in the compatibility editor's two read-modify-write operations. */
import type { Context } from '@deepseek-ai/cordis'
import { FileSystem, FsTargetKey, FsVersion, type FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import { apply } from '../src/index.ts'

it.each(['', '\uFEFF'])('keeps the initial encoding marker %j outside matches and line insertions', async (marker) => {
  const target = { targetKey: FsTargetKey('/demo'), displayPath: '/demo' }
  const register = vi.fn<(tool: ToolDefinition) => void>()
  const write = vi.fn(async (_target: FsTarget, text: string) => ({ version: FsVersion('2'), after: text }))
  const fs = {
    resolve: async () => target,
    processPath: () => target.displayPath,
    stat: async () => ({ type: 'file', version: FsVersion('1') }),
    editMaxBytes: 256,
    readBytes: async () => Buffer.from(marker + 'original\r\n'),
    readEditText(this: FileSystem, ...args: Parameters<FileSystem['readEditText']>) {
      return FileSystem.prototype.readEditText.call(this, ...args)
    },
    writeText: write,
  }
  const ctx = Object.assign({} as Context, { fs, tools: { register }, serial: vi.fn(), waterfall: vi.fn(), emit: vi.fn() })
  apply(ctx, {})
  const editor = register.mock.calls[0]?.[0]
  if (!editor) throw new Error('Missing editor')
  const exec = { signal: new AbortController().signal } as ToolRunContext
  const path = target.displayPath
  await editor.execute({ command: 'str_replace', path, old_str: 'original', new_str: 'updated' }, exec)
  await editor.execute({ command: 'insert', path, insert_line: 0, new_str: 'first' }, exec)
  expect(write.mock.calls.map(([, text]) => text)).toEqual([marker + 'updated\r\n', marker + 'first\noriginal\r\n'])
})
