/** Destination pricing during a model switch over a synthetic image and a retained text tail. */
import { expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import { createUserMessage, ReasoningEffortId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

const previous = { provider: 'fixture', model: 'original' }
const selected = { provider: 'fixture', model: 'destination' }

async function* checkpoint(): AsyncIterable<StreamChunk> {
  yield { type: 'text-delta', index: 0, text: 'The image shows a blue square.' }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function harness(sourcePrice: number, targetPrice: number, tail = 'recent text') {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(TokenMeter)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('image-route-pricing'), previous)
  const { session } = agent
  vi.spyOn(ctx.llm, 'resolveModelInfo').mockResolvedValue({
    provider: selected.provider, id: selected.model, name: selected.model, context: { contextWindow: 1_000 },
  })
  vi.spyOn(ctx.llm, 'imageRequestPricing').mockImplementation((_provider, model) => ({
    priceImages: images => images.map(() => ({ text: '', visualTokens: model === selected.model ? targetPrice : sourcePrice })),
  }))
  const stream = vi.spyOn(ctx.llm, 'stream').mockImplementation(checkpoint)
  void new BasicCompactionEngine(ctx, {
    auto: true, headroomTokens: 0, maxTokens: 64, thresholdRatio: 0.5, retainTokens: 0, compactionRetries: 0,
  })
  session.append('turn/start', { turn: 1 })
  const image = session.append('user/message', createUserMessage({
    content: [{
      type: 'image',
      attachment: { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), mediaType: 'image/png', bytes: 1, width: 1, height: 1 },
    }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('request/header', { header: { config: previous }, reason: 'initial' })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: tail }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const records: SessionEvent<'compaction/summary'>['data'][] = []
  ctx.on('session/event', (_session, event) => {
    if (event.type === 'compaction/summary') records.push(event.data)
  })
  const request = () => agentEvents(ctx, agent).waterfall(
    'agent/request', { turn: 1, step: 1, signal: new AbortController().signal }, () => Promise.resolve(selected),
  )
  const preStep = (
    modelSelection: typeof selected & { reasoningEffort?: ReasoningEffortId } = selected,
  ) => agentEvents(ctx, agent).waterfall(
    'agent/pre-step', { turn: 1, step: 1, modelSelection, signal: new AbortController().signal, messages: [] },
    async () => ({ kind: 'enter' as const, messages: [] }),
  )
  return { ctx, request, preStep, stream, records, session, image }
}

it.each([false, true])('prices the replacement on the destination while keeping the summary route and logged count (retry %s)', async (retry) => {
  const { ctx, request, stream, records, session, image } = await harness(1, 1_000)
  const initial = ctx.tokenMeter.measure(session)
  const destination = ctx.tokenMeter.measure(session, { config: selected })
  expect(initial.totalTokens).toBeLessThan(500)
  expect(destination.totalTokens).toBeGreaterThan(500)
  if (retry) {
    const temporary = new Error('summary temporarily unavailable')
    stream.mockImplementationOnce(() => { throw temporary })
    ctx.on('compaction/summary-error', ({ error }, next) => error === temporary ? true : next())
  }
  await expect(request()).resolves.toEqual(selected)
  expect(stream).toHaveBeenCalledTimes(retry ? 2 : 1)
  for (const [options] of stream.mock.calls) expect(options).toMatchObject({ ...previous, purpose: 'compaction' })
  expect(records).toMatchObject([{
    ...previous, shadowedSeqs: [image.seq], shadowedTokenCount: initial.nodes[0]?.heuristicTokens,
  }])
  expect(ctx.tokenMeter.measure(session, { config: selected }).totalTokens).toBeLessThan(500)
  expect(session.requestHeader()?.config).toEqual(previous)
})

it('keeps the span intact if the replacement would grow on the destination', async () => {
  const { request, records, session, stream } = await harness(1_000, 1, 'retained text '.repeat(320))
  const original = [...session.surface.nodes]
  const result: unknown = await request().catch((error: unknown) => error)
  expect(stream).toHaveBeenCalledTimes(1)
  expect.soft(records).toHaveLength(0)
  expect.soft(session.surface.nodes).toEqual(original)
  expect(session.requestHeader()?.config).toEqual(previous)
  expect(result).toMatchObject({ code: 'MODEL_SWITCH_COMPACTION_FAILED' })
  expect(result).toHaveProperty('message', expect.stringMatching(/summary is not smaller/))
})

it('skips summarization when the destination price already fits', async () => {
  const { request, records, stream } = await harness(1_000, 1)
  await expect(request()).resolves.toEqual(selected)
  expect(stream).not.toHaveBeenCalled()
  expect(records).toEqual([])
})

it('prices a model switch before step entry and reuses the result on the same request', async () => {
  const { preStep, request, stream, records } = await harness(1, 1_000)
  await expect(preStep()).resolves.toMatchObject({ kind: 'enter' })
  expect(records).toHaveLength(1)
  await expect(request()).resolves.toEqual(selected)
  expect(stream).toHaveBeenCalledTimes(1)
})

it('keeps the selected effort and drops the previous adapter output reservation during preflight', async () => {
  const { ctx, preStep, session, stream } = await harness(1, 1)
  const prior = { config: { ...previous, maxTokens: 950 }, adapterDefaults: { maxTokens: true as const } }
  session.append('request/header', { header: prior, reason: 'change' })
  const measure = vi.spyOn(ctx.tokenMeter, 'measure')
  const selection = { ...selected, reasoningEffort: ReasoningEffortId('high') }
  await expect(preStep(selection)).resolves.toMatchObject({ kind: 'enter' })
  expect(measure).toHaveBeenCalledWith(session, { config: selection })
  expect(stream).not.toHaveBeenCalled()
  expect(session.requestHeader()).toEqual(prior)
})

it('keeps the first smaller checkpoint if its retained tail still exceeds the destination threshold', async () => {
  const { preStep, records, session, stream } = await harness(1_000, 1_000, 'retained text '.repeat(320))
  await expect(preStep()).rejects.toThrow('still above threshold after 1 compaction attempts')
  expect(stream).toHaveBeenCalledTimes(1)
  expect(records).toHaveLength(1)
  expect(session.requestHeader()?.config).toEqual(previous)
})

it('rejects a failing switch before the step consumes its messages', async () => {
  const { preStep, records, session } = await harness(1_000, 1, 'retained text '.repeat(320))
  await expect(preStep()).rejects.toMatchObject({ code: 'MODEL_SWITCH_COMPACTION_FAILED' })
  expect(records).toEqual([])
  expect(session.requestHeader()?.config).toEqual(previous)
})
