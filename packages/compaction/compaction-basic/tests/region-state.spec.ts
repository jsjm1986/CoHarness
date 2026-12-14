/** Manual durability and repeated pressure checks over a live in-memory Session. */
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import type { SummaryResult } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import { createUserMessage, LlmAdapter, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

class CapacityOnlyAdapter extends LlmAdapter {
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 100_000 } })
  }

  override stream(): AsyncIterable<StreamChunk> {
    throw new Error('unexpected model request')
  }
}

class LocalCompaction extends BasicCompactionEngine {
  override summarize(): Promise<SummaryResult> {
    return Promise.resolve({ summary: [{ type: 'text', text: 'summary' }], provider: 'mock', model: 'local' })
  }
}

async function harness() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(TokenMeter)
  ctx.llm.registerAdapter(['mock'], new CapacityOnlyAdapter())
  const loop = await mountAgentLoopTestHarness(ctx)
  const config = { provider: 'mock', model: 'local' }
  const agent = await loop.create(SessionId('region-state'), config)
  const { session } = agent
  const engine = new LocalCompaction(ctx, { auto: false })
  session.append('request/header', { header: { config }, reason: 'initial' })
  for (const text of ['older conversation '.repeat(40), 'recent tail']) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  const controller = new AbortController()
  const manual = () => engine.compactNow(agent, controller.signal)
  const pressure = () => engine.compactIfNeeded(agent, 'pressure', controller.signal)
  return { ctx, session, manual, pressure, controller }
}

describe('manual compaction durability', () => {
  it('classifies a flush rejected without a reason after the replacement committed', async () => {
    const { ctx, session, manual } = await harness()
    const flush = vi.fn<() => Promise<void>>().mockRejectedValueOnce(undefined)
    ctx.on('session/flush', flush)
    await expect(manual()).rejects.toMatchObject({ name: 'ManualCompactionError', code: 'persistence', cause: undefined })
    expect(flush).toHaveBeenCalledTimes(1)
    expect(session.surface.replaceGeneration).toBe(1)
  })

  it('allows a completed flush without a persistence listener', async () => {
    const { ctx, session, manual } = await harness()
    await expect(ctx.sessions.flush(session)).resolves.toBe(false)
    await expect(manual()).resolves.not.toBeNull()
    expect(session.surface.replaceGeneration).toBe(1)
  })

  it('preserves caller cancellation during a rejected flush', async () => {
    const { ctx, manual, controller } = await harness()
    const reason = new Error('cancelled during flush')
    const flush = Promise.withResolvers<undefined>()
    ctx.on('session/flush', () => {
      controller.abort(reason)
      flush.reject()
      return flush.promise
    })
    await expect(manual()).rejects.toBe(reason)
  })
})

describe('compaction lock reads', () => {
  it('inspects only appended events between pressure checks on an unseeded session', async () => {
    const { session, pressure } = await harness()
    await expect(pressure()).resolves.toBeNull()
    const reads = vi.spyOn(session, 'eventAt')
    await expect(pressure()).resolves.toBeNull()
    const unchanged = reads.mock.calls.length
    const opened = session.append('turn/start', { turn: 1 })
    reads.mockClear()
    await expect(pressure()).resolves.toBeNull()
    expect({ unchanged, next: reads.mock.calls }).toEqual({ unchanged: 0, next: [[opened.seq]] })
  })

  it('retains a live lock until the corresponding close arrives', async () => {
    const { session, pressure } = await harness()
    await expect(pressure()).resolves.toBeNull()
    const marker = { turn: null, compactionId: CompactionId('pending') }
    session.append('compaction/start', marker)
    await expect(pressure()).rejects.toMatchObject({ code: 'busy' })
    await expect(pressure()).rejects.toMatchObject({ code: 'busy' })
    session.append('compaction/end', marker)
    await expect(pressure()).resolves.toBeNull()
  })

  it('tracks the open turn separately from the compaction lock', async () => {
    const { session, pressure, manual } = await harness()
    session.append('turn/start', { turn: 1 })
    await expect(pressure()).resolves.toBeNull()
    await expect(manual()).rejects.toMatchObject({ code: 'busy' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await expect(manual()).resolves.not.toBeNull()
  })
})
