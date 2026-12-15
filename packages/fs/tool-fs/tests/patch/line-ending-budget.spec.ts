/** Simulate sequential patch reads with the same byte limit as the local editor. */
import { Context } from '@deepseek-ai/cordis'
import { FileSystem, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import { preflightPatch } from '../../src/patch/preflight.ts'
import type { PlannedOperation } from '../../src/patch/types.ts'
import { FsSandboxController } from '../../src/sandbox.ts'

const source = { displayPath: 'draft.txt', targetKey: FsTargetKey('draft.txt') }
const destination = { displayPath: 'final.txt', targetKey: FsTargetKey('final.txt') }

function change(index: number, target: typeof source, before: string, after: string, move = false): PlannedOperation {
  const record = { index, patchLine: 2 + 5 * index, path: target.displayPath }
  const hunks = [{ oldLines: [before], newLines: [after], lineNumber: record.patchLine + 1, isEndOfFile: false }]
  const base = { rawPath: record.path, target, hunks }
  return move
    ? { ...base, kind: 'move', destination, record: { ...record, kind: 'move', destination: destination.displayPath } }
    : { ...base, kind: 'update', record: { ...record, kind: 'update' } }
}

async function simulate(raw: string, limit: number, ...operations: PlannedOperation[]) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const readEditText = vi.fn(function read(this: FileSystem, ...args: Parameters<FileSystem['readEditText']>) {
    return FileSystem.prototype.readEditText.call(this, ...args)
  })
  const info = { type: 'file', version: FsVersion('initial'), size: Buffer.byteLength(raw) }
  ctx.provide('fs', {
    editMaxBytes: limit, readEditText, readBytes: async () => Buffer.from(raw),
    stat: async (target: typeof source) => target === source ? info : undefined,
    lstat: async () => info,
  } as never)
  const callId = ToolCallId('simulated-read')
  const exec = { signal: new AbortController().signal, callId, rootCallId: callId,
    token: Symbol('in-memory') as ToolExecutionToken, name: 'apply_patch', arguments: {} }
  const refusals = await preflightPatch(ctx, new FsSandboxController(ctx), exec, undefined, operations)
  expect(readEditText).toHaveBeenCalledExactlyOnceWith(source, exec.signal, limit, { preserveBom: true })
  return refusals
}

it.each(['update', 'move from', 'move to'])('refuses a later %s when the previous CRLF output exceeds its read limit', async (kind) => {
  const first = change(0, source, 'a', '海', kind === 'move to')
  const next = change(1, kind === 'move to' ? destination : source, '海', 'b', kind === 'move from')
  const refusals = await simulate('a\r\n', 4, first, next)
  expect(refusals).toEqual([{
    operation: next.record,
    failure: { code: 'FS_TOO_LARGE', message: expect.stringContaining('5 bytes exceeds the 4-byte limit') as string },
  }])
})

it('keeps one-step writes and accepts exact-byte CRLF and LF reads', async () => {
  const first = change(0, source, 'a', '海')
  const second = change(1, source, '海', 'b')
  expect(await simulate('a\r\n', 4, first)).toEqual([])
  expect(await simulate('a\r\n', 5, first, second)).toEqual([])
  expect(await simulate('a\n', 4, first, second)).toEqual([])
})

it('retains the LF budget for mixed endings with no CRLF majority', async () => {
  const first = change(0, source, 'a', '海')
  const second = change(1, source, '海', 'b')
  expect(await simulate('a\r\nz\n', 6, first, second)).toEqual([])
})

it.each(['\n', '\r\n'])('counts the UTF-8 marker when a moved file is read again with %j endings', async (ending) => {
  const first = change(0, source, 'a', '海', true)
  const second = change(1, destination, '海', 'b')
  const marked = '\uFEFFa' + ending
  const required = Buffer.byteLength('\uFEFF海' + ending)
  expect(await simulate(marked, required - 1, first, second)).toEqual([{
    operation: second.record,
    failure: { code: 'FS_TOO_LARGE', message: expect.stringContaining(`${required} bytes`) as string },
  }])
  expect(await simulate(marked, required, first, second)).toEqual([])
})
