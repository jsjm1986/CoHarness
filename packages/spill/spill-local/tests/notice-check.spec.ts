/** Spill references are checked before any storage side effect. */
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SaveTextSpill, SpillRef } from '@deepseek-ai/dsh-spill'
import { expect, it, onTestFinished, vi } from 'vitest'
import LocalSpillStore from '../src/index.ts'

const io = vi.hoisted(() => ({
  mkdir: vi.fn(), writeFile: vi.fn(), close: vi.fn(), open: vi.fn(),
}))
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  mkdir: io.mkdir,
  open: io.open,
}))

it('checks the exact reference before creating a directory or file', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  io.open.mockResolvedValue({ writeFile: io.writeFile, close: io.close })
  await ctx.plugin(LocalSpillStore, { root: '/synthetic/spill', cleanupPeriodDays: 0 }).await()
  const input: SaveTextSpill = {
    owner: { sessionId: SessionId('sample') },
    source: { kind: 'tool', toolName: 'sample', callId: ToolCallId('call'), label: 'result' },
    suggestedName: 'sample.txt', content: '文字',
  }
  const reason = new Error('notice does not fit')
  await expect(ctx.spillStore.saveText(input, () => { throw reason })).rejects.toBe(reason)
  expect(io.mkdir).not.toHaveBeenCalled()
  expect(io.open).not.toHaveBeenCalled()
  const check = vi.fn<(ref: SpillRef) => void>()
  const saved = await ctx.spillStore.saveText(input, check)
  expect(check).toHaveBeenCalledExactlyOnceWith(saved)
  expect(saved.bytes).toBe(6)
  expect(io.open.mock.calls[0]?.[0]).toBe(saved.locator)
  expect(io.writeFile).toHaveBeenCalledExactlyOnceWith(input.content)
  expect(io.close).toHaveBeenCalledOnce()
})
