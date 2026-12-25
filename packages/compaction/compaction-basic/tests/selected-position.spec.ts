/** Step pressure follows the session's selected position, and pauses after repeated failures. */
import { Context } from '@deepseek-ai/cordis'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import type { BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'
import CompactionThresholdPolicy from '@deepseek-ai/dsh-compaction-threshold'
import { createMessage, createUserMessage, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

const ROUTE = { provider: 'relay', model: 'flash' }
/** A relay model whose own rule would compact at 65,536 tokens. */
const FLASH: LlmResolvedModelInfo = {
  provider: ROUTE.provider, id: ROUTE.model, name: ROUTE.model,
  context: { contextWindow: 262_144 }, defaultMaxTokens: 131_072, outputFitsContext: true,
}

async function* summary(): AsyncIterable<StreamChunk> {
  yield { type: 'text-delta', index: 0, text: 'Earlier work, condensed.' }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function harness(options: { config?: BasicCompactionConfig; info?: LlmResolvedModelInfo; positions?: boolean } = {}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(TokenMeter)
  const loop = await mountAgentLoopTestHarness(ctx)
  if (options.positions !== false) await ctx.plugin(CompactionThresholdPolicy)
  const agent = await loop.create(SessionId('selected-position'), ROUTE)
  const { session } = agent
  const info = vi.spyOn(ctx.llm, 'resolveModelInfo').mockResolvedValue(options.info ?? FLASH)
  const stream = vi.spyOn(ctx.llm, 'stream').mockImplementation(summary)
  await ctx.plugin(BasicCompactionEngine, options.config ?? {})
  session.append('turn/start', { turn: 1 })
  /** Append about `tokens` of conversation in several messages. */
  const grow = (tokens: number): void => {
    for (let index = 0; index < 8; index += 1) {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'word '.repeat(Math.ceil(tokens / 8 * 4 / 5)) }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    }
  }
  const preStep = (signal = new AbortController().signal) => agentEvents(ctx, agent).waterfall('agent/pre-step', {
    turn: 1, step: 2, messages: [], signal,
  }, () => Promise.resolve({ kind: 'enter', messages: [] }))
  const ends = () => session.snapshotEvents()
    .filter((event): event is SessionEvent<'compaction/end'> => event.type === 'compaction/end')
    .map(event => event.data)
  session.append('request/header', { header: { config: ROUTE }, reason: 'initial' })
  return { ctx, agent, session, stream, info, grow, preStep, ends }
}

describe('selected position', () => {
  it('replaces the rule that would compact again right away, and honors a selection', async () => {
    const { ctx, agent, grow, preStep, stream } = await harness()
    grow(120_000)
    await preStep()
    expect(stream).not.toHaveBeenCalled()
    await ctx.compactionThreshold.select(agent, 45)
    // The open turn keeps its position.
    await preStep()
    expect(stream).not.toHaveBeenCalled()
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    agent.session.append('turn/start', { turn: 2 })
    await preStep()
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it('writes one summary when the conversation is priced far below what the provider counted', async () => {
    const { ctx, agent, session, grow, preStep, stream, ends } = await harness()
    grow(70_000)
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1, step: 1, stream: [], usage: { inputTokens: 180_000, outputTokens: 0 },
      message: createMessage({ role: 'assistant', content: [], source: { kind: 'model', ...ROUTE } }),
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const lowest = (await ctx.compactionThreshold.budget(agent))?.positions[0]
    await ctx.compactionThreshold.select(agent, lowest?.percent ?? 0)
    session.append('turn/start', { turn: 2 })
    await preStep()
    // Only the estimated part of the old context is gone from the reading, which therefore stays above the position.
    const header = { config: ROUTE }
    expect(ctx.tokenMeter.measure(session, header).totalTokens).toBeGreaterThan(lowest?.tokens ?? Infinity)
    expect(stream).toHaveBeenCalledTimes(1)
    expect(ends()).toHaveLength(1)
    expect(ends()[0]).not.toHaveProperty('error')
  })

  it('keeps the rule in compositions without the position service', async () => {
    const { grow, preStep, stream } = await harness({ positions: false })
    grow(120_000)
    await preStep()
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it('reports its latest route, and nothing before a request or without a usable capacity', async () => {
    const { ctx, agent, info } = await harness()
    await expect(ctx.compactionThreshold.budget(agent)).resolves.toMatchObject({
      contextWindow: 262_144, current: { percent: 70 }, automatic: { percent: 70 },
    })
    info.mockResolvedValue({ ...FLASH, context: { contextWindow: 128_000 }, defaultMaxTokens: 64_000 })
    // The rule's own reservations exceed this window; the service still finds a position.
    await expect(ctx.compactionThreshold.budget(agent)).resolves.toMatchObject({ current: { percent: 70 } })
    info.mockResolvedValue({ ...FLASH, defaultMaxTokens: 262_144 })
    await expect(ctx.compactionThreshold.budget(agent)).resolves.toBeNull()
    info.mockResolvedValue({ provider: ROUTE.provider, id: ROUTE.model, name: ROUTE.model })
    await expect(ctx.compactionThreshold.budget(agent)).resolves.toBeNull()

    const fresh = await ctx.agents.create({ sessionId: SessionId('unused'), agentOptions: ROUTE, meta: {} })
    await expect(ctx.compactionThreshold.budget(fresh.agent)).resolves.toBeNull()
  })

  it('reports an unexpected configuration failure instead of hiding it', async () => {
    const { ctx, agent, info } = await harness()
    info.mockResolvedValue({ ...FLASH, get context(): never { throw new Error('metadata lost') } })
    await expect(ctx.compactionThreshold.budget(agent)).rejects.toThrow('metadata lost')
  })
})

describe('repeated failures', () => {
  const unavailable = (): never => { throw new Error('429 rate limited') }

  it('pauses after three, says so in the log, and resumes when the position changes', async () => {
    const { ctx, agent, grow, preStep, stream, ends } = await harness({ config: { compactionRetries: 0 } })
    stream.mockImplementation(unavailable)
    grow(200_000)
    for (let step = 0; step < 5; step += 1) await preStep()
    expect(stream).toHaveBeenCalledTimes(3)
    expect(ends().map(end => end.outcome)).toEqual(['retry', 'retry', 'paused'])
    await expect(ctx.compactionThreshold.budget(agent)).resolves.toMatchObject({ paused: true })

    stream.mockImplementation(summary)
    await ctx.compactionThreshold.select(agent, 72)
    await expect(ctx.compactionThreshold.budget(agent)).resolves.toMatchObject({ paused: false })
    await preStep()
    expect(ends().at(-1)).not.toHaveProperty('error')
  })

  it('starts counting again after a compaction commits', async () => {
    const { agent, grow, preStep, stream, ends, ctx } = await harness({ config: { maxPressureFailures: 2 } })
    stream.mockImplementationOnce(unavailable)
    grow(200_000)
    await preStep()
    await preStep()
    grow(200_000)
    stream.mockImplementation(unavailable)
    await preStep()
    expect(ends().map(end => end.outcome)).toEqual(['retry', undefined, 'retry'])
    await expect(ctx.compactionThreshold.budget(agent)).resolves.toMatchObject({ paused: false })
  })

  it('does not count a cancelled attempt', async () => {
    const { agent, grow, preStep, stream, ends, ctx } = await harness({ config: { maxPressureFailures: 1 } })
    const controller = new AbortController()
    stream.mockImplementation(() => {
      controller.abort(new Error('stopped by the user'))
      throw new Error('request aborted')
    })
    grow(200_000)
    await preStep(controller.signal)
    expect(ends()).toMatchObject([{ outcome: 'cancelled' }])
    await expect(ctx.compactionThreshold.budget(agent)).resolves.toMatchObject({ paused: false })
  })
})
