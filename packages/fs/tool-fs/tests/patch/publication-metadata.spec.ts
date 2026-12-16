/** Exercise patch receipts with publication and version reads confined to memory. */
import { Context } from '@deepseek-ai/cordis'
import { FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import * as io from '@deepseek-ai/dsh-fs-local/src/fsio.ts'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { patchToolValue, renderPatch } from '../../src/apply-patch-output.ts'
import { commitPatch } from '../../src/patch/execute.ts'
import type { PlannedOperation } from '../../src/patch/types.ts'
import { FsSandboxController } from '../../src/sandbox.ts'

afterEach(() => { vi.restoreAllMocks() })

const source = { targetKey: FsTargetKey('source.txt'), displayPath: 'source.txt' }
const destination = { targetKey: FsTargetKey('out.txt'), displayPath: 'out.txt' }
const hunks = [{ lineNumber: 3, oldLines: ['old'], newLines: ['new'], isEndOfFile: false }]

async function inMemory(failure?: Error, persistent = false) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const saved = new Map<string, string | Uint8Array>()
  const removed = vi.spyOn(io, 'removeFile').mockResolvedValue(undefined)
  vi.spyOn(io, 'readForEdit').mockResolvedValue({ raw: 'old\n', content: 'old\n', lineEndings: 'LF', bom: false })
  vi.spyOn(io, 'writeFileAtomic').mockImplementation(async (path, text) => { saved.set(path, text) })
  let failed = false
  vi.spyOn(io, 'probe').mockImplementation(async (path) => {
    if (saved.has(path) && failure !== undefined && (persistent || !failed)) {
      failed = true
      throw failure
    }
    if (path !== source.targetKey && !saved.has(path)) return null
    return { type: 'file', size: 4, mode: 0, version: FsVersion(saved.has(path) ? 'new' : 'old') }
  })
  await ctx.plugin(LocalFileSystem).await()
  const observed = vi.fn()
  ctx.on('fs/observed', observed)
  const callId = ToolCallId('in-memory')
  const exec = { signal: new AbortController().signal, callId, rootCallId: callId,
    token: Symbol('patch') as ToolExecutionToken, name: 'apply_patch', arguments: {} }
  const commit = (operation: PlannedOperation) =>
    commitPatch(ctx, new FsSandboxController(ctx), exec, undefined, [operation, {
      kind: 'delete', target: source, rawPath: source.displayPath,
      record: { kind: 'delete', path: source.displayPath, index: 1, patchLine: 6 },
    }])
  return { ctx, saved, removed, observed, commit }
}

it.each(['add', 'update', 'move'] as const)('reports uncertainty when a published %s has no readable version', async (kind) => {
  const { saved, removed, observed, commit } = await inMemory(new FsError('metadata unavailable', 'FS_NOT_REGULAR_FILE'), kind === 'move')
  const target = kind === 'add' ? destination : source
  const record = { kind, index: 0, path: target.displayPath, patchLine: 2,
    ...(kind === 'move' ? { destination: destination.displayPath } : {}) }
  const base = { record, target, rawPath: target.displayPath }
  const report = await commit(kind === 'move' ? { ...base, kind, destination, hunks }
    : kind === 'add' ? { ...base, kind, content: 'new\n' } : { ...base, kind, hunks })
  expect(saved).toEqual(new Map([[kind === 'update' ? source.targetKey : destination.targetKey, 'new\n']]))
  expect(removed).not.toHaveBeenCalled()
  expect(observed).not.toHaveBeenCalled()
  const value = patchToolValue(report)
  expect(value.operations).toMatchObject([{ status: 'unknown', code: 'FS_IO_ERROR' }, { status: 'skipped' }])
  expect(value.affectedPaths).toEqual([])
  const message = renderPatch(value)
  expect(message).toContain('Outcome unknown:')
  expect(message).toContain(`wrote "${kind === 'update' ? source.displayPath : destination.displayPath}"`)
  expect(message).toContain('re-read the affected files before retrying')
  expect(message).toContain('metadata unavailable')
})

it('distinguishes the original version read error from a refusal to edit', async () => {
  const failure = new FsError('metadata unavailable', 'FS_IO_ERROR')
  const { ctx, saved } = await inMemory(failure)
  await expect(ctx.fs.editText(source, { oldString: 'old', newString: 'new', replaceAll: false }))
    .rejects.toMatchObject({ code: 'FS_IO_ERROR', cause: failure })
  expect(saved.get(source.targetKey)).toBe('new\n')
})

it('keeps the published version on success and propagates unexpected metadata defects', async () => {
  const { ctx } = await inMemory()
  await expect(ctx.fs.writeText(destination, 'new\n')).resolves.toMatchObject({ version: FsVersion('new') })
  const defect = new Error('metadata defect')
  vi.mocked(io.probe).mockResolvedValueOnce(null).mockRejectedValueOnce(defect)
  await expect(ctx.fs.writeText(destination, 'other\n')).rejects.toBe(defect)
})
