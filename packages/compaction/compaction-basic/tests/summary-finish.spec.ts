/** Summary publication from an in-memory text stream with a controlled finish reason. */
import { expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import { createUserMessage, type FinishReason, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

async function* textStream(text: string, reason: FinishReason): AsyncIterable<StreamChunk> {
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'finish', reason }
}

async function harness(text: string, reason: FinishReason) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(TokenMeter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('summary-finish'), { provider: 'mock', model: 'local' })
  vi.spyOn(ctx.llm, 'stream').mockReturnValue(textStream(text, reason))
  const engine = new BasicCompactionEngine(ctx, { auto: false })
  const { session } = agent
  session.append('turn/start', { turn: 1 })
  const source = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'material to summarize '.repeat(40) }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const events: string[] = []
  ctx.on('session/event', (_session, event) => { events.push(event.type) })
  const compact = () => engine.compactRegion(source.seq, source.seq, agent)
  return { compact, events, session, source }
}

it('keeps the original span when a summary ends waiting for tool calls', async () => {
  const { compact, events, session, source } = await harness('I will check first.', { kind: 'tool-calls' })
  await expect(compact()).rejects.toThrow(/tool calls/)
  expect(events).toEqual(['compaction/start', 'compaction/end'])
  expect(session.surface.nodes).toEqual([source.seq])
})

it('commits a complete text summary on stop', async () => {
  const text = 'The work is complete.'
  const { compact, events, session } = await harness(text, { kind: 'stop' })
  await expect(compact()).resolves.toMatchObject({ summary: [{ type: 'text', text }] })
  expect(events).toEqual(['compaction/start', 'compaction/summary', 'user/message', 'compaction/end'])
  expect(session.surface.replaceGeneration).toBe(1)
})
