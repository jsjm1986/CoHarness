/** Physical dispatch cancellation and uncertain adapter cleanup preserve model admission ownership. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import LlmRuntime, {
  LlmAdapter, LlmError, type GenerateOptions, type LlmDeferCleanup, type LlmOperationDispatch, type StreamChunk,
} from '../src/index.ts'

async function fixture() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  return ctx
}

function permit() {
  return { signal: new AbortController().signal, release: vi.fn(async () => {}), uncertain: vi.fn(async () => {}) }
}

it('refuses physical I/O cancelled during its final authorization without a resource provider', async () => {
  const ctx = await fixture(), controller = new AbortController(), wire = vi.fn()
  let authorizations = 0
  ctx.on('llm/authorize', async () => { if (++authorizations === 2) controller.abort(new Error('Request cancelled at authorization')) })
  class Adapter extends LlmAdapter {
    override async *stream(_options: GenerateOptions, dispatch?: LlmOperationDispatch) {
      if (dispatch === undefined) throw new Error('Physical dispatch requires its request guard.')
      await dispatch(async () => { wire() })
      yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['cancel-dispatch'], new Adapter()))
  const chunks: StreamChunk[] = []
  for await (const chunk of ctx.llm.stream({ provider: 'cancel-dispatch', model: 'm', messages: [], signal: controller.signal })) chunks.push(chunk)
  expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED' } } })
  expect(wire).not.toHaveBeenCalled()
})

it('reports an uncertain permit when adapter construction throws after dispatch starts', async () => {
  const ctx = await fixture(), lease = permit(), failure = new Error('Adapter failed while starting its stream')
  ctx.provide('resourceBudget', { acquire: async () => lease })
  class Adapter extends LlmAdapter {
    override stream(): AsyncIterable<StreamChunk> { throw failure }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['failed-start'], new Adapter()))
  const chunks: StreamChunk[] = []
  for await (const chunk of ctx.llm.stream({ provider: 'failed-start', model: 'm', messages: [] })) chunks.push(chunk)
  expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { message: failure.message } } })
  expect(lease.uncertain).toHaveBeenCalledOnce()
  expect(lease.release).not.toHaveBeenCalled()
})

it('aborts the managed transport before asking the iterator to close without aborting the caller', async () => {
  const ctx = await fixture(), lease = permit(), caller = new AbortController()
  const close = vi.fn()
  ctx.provide('resourceBudget', { acquire: async () => lease })
  class Adapter extends LlmAdapter {
    override async *stream(options: GenerateOptions) {
      try { yield { type: 'text-delta' as const, index: 0, text: 'partial' } }
      finally { close(options.signal?.aborted) }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['early-stop'], new Adapter()))
  const iterator = ctx.llm.stream({ provider: 'early-stop', model: 'm', messages: [], signal: caller.signal })[Symbol.asyncIterator]()
  await iterator.next()
  await iterator.return?.()
  expect(close).toHaveBeenCalledWith(true)
  expect(caller.signal.aborted).toBe(false)
  expect(lease.signal.aborted).toBe(false)
  expect(lease.release).toHaveBeenCalledOnce()
  expect(lease.uncertain).not.toHaveBeenCalled()
})

it('retains uncertain capacity when a consumer stops an iterator with no cleanup acknowledgement', async () => {
  const ctx = await fixture(), lease = permit()
  ctx.provide('resourceBudget', { acquire: async () => lease })
  class Adapter extends LlmAdapter {
    override stream(): AsyncIterable<StreamChunk> {
      return { [Symbol.asyncIterator]: () => ({ next: async () => ({
        done: false as const, value: { type: 'block-end' as const, index: 0, block: { type: 'text' as const, text: 'Partial output' } },
      }) }) }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['no-close'], new Adapter()))
  for await (const chunk of ctx.llm.stream({ provider: 'no-close', model: 'm', messages: [] })) {
    expect(chunk.type).toBe('block-end')
    break
  }
  expect(lease.uncertain).toHaveBeenCalledOnce()
  expect(lease.release).not.toHaveBeenCalled()
})

it.each(['done', 'nonterminal', 'rejected'] as const)('settles a timed-out model close that later becomes %s', async (outcome) => {
  const ctx = await fixture(), lease = permit()
  const closing = Promise.withResolvers<IteratorResult<StreamChunk>>()
  const adapterReturn = vi.fn(() => closing.promise)
  const info = vi.spyOn(console, 'info').mockImplementation(() => {})
  ctx.provide('resourceBudget', { acquire: async () => ({ ...lease, operationId: 'owned-operation' }) })
  const chunk: StreamChunk = { type: 'text-delta', index: 0, text: 'partial' }
  class Adapter extends LlmAdapter {
    override stream(): AsyncIterable<StreamChunk> {
      return { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: false as const, value: chunk }), return: adapterReturn }) }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['delayed-close'], new Adapter()))
  const iterator = ctx.llm.stream({ provider: 'delayed-close', model: 'm', messages: [] })[Symbol.asyncIterator]()
  expect((await iterator.next()).done).toBe(false)
  vi.useFakeTimers()
  try {
    const returned = expect(iterator.return?.()).rejects.toMatchObject({ code: 'ADAPTER_CLOSE_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(1000)
    await returned
    expect(adapterReturn).toHaveBeenCalledOnce()
    expect(lease.uncertain).toHaveBeenCalledOnce()
    expect(lease.release).not.toHaveBeenCalled()
    if (outcome === 'rejected') closing.reject(new Error('cleanup failed'))
    else closing.resolve(outcome === 'done' ? { done: true, value: undefined } : { done: false, value: chunk })
    await vi.advanceTimersByTimeAsync(0)
    expect(lease.release).toHaveBeenCalledTimes(outcome === 'done' ? 1 : 0)
    const samples = info.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith('[model-resource-cleanup] '))
    expect(samples).toEqual([
      expect.stringContaining('"operationId":"owned-operation","stage":"iterator","outcome":"uncertain"'),
      expect.stringContaining(`"outcome":"${outcome === 'done' ? 'confirmed' : outcome}"`),
    ])
    expect(samples.join('')).not.toContain('cleanup failed')
  } finally {
    info.mockRestore()
    closing.resolve({ done: true, value: undefined })
    vi.useRealTimers()
  }
})

it('releases only after every reported transport stops and uncertainty is acknowledged', async () => {
  const ctx = await fixture(), lease = permit()
  const first = Promise.withResolvers<undefined>(), second = Promise.withResolvers<undefined>()
  const reported = Promise.withResolvers<undefined>(), acknowledged = Promise.withResolvers<undefined>()
  const released = Promise.withResolvers<undefined>()
  lease.uncertain.mockImplementation(async () => {
    reported.resolve(undefined)
    await acknowledged.promise
  })
  lease.release.mockImplementation(async () => { released.resolve(undefined) })
  ctx.provide('resourceBudget', { acquire: async () => lease })
  class Adapter extends LlmAdapter {
    override async *stream(_options: GenerateOptions, _dispatch?: LlmOperationDispatch, deferCleanup?: LlmDeferCleanup) {
      deferCleanup?.(first.promise, 'provider-stream')
      deferCleanup?.(second.promise, 'response-body')
      throw new LlmError('The provider stopped responding.', 'TIMEOUT')
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['late-transport'], new Adapter()))
  const stream = ctx.llm.stream({ provider: 'late-transport', model: 'm', messages: [] })[Symbol.asyncIterator]()
  try {
    await expect(stream.next()).resolves.toMatchObject({
      value: { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT' } } },
    })
    const finished = stream.next()
    await reported.promise
    first.resolve(undefined)
    acknowledged.resolve(undefined)
    expect((await finished).done).toBe(true)
    expect(lease.uncertain).toHaveBeenCalledOnce()
    expect(lease.release).not.toHaveBeenCalled()
    second.resolve(undefined)
    await released.promise
    expect(lease.release).toHaveBeenCalledOnce()
  } finally {
    first.resolve(undefined)
    second.resolve(undefined)
    acknowledged.resolve(undefined)
    await stream.return?.()
  }
})

it('includes late transport handoff when a caller abort wins the adapter read', async () => {
  const ctx = await fixture(), lease = permit(), caller = new AbortController()
  const entered = Promise.withResolvers<undefined>(), handOff = Promise.withResolvers<undefined>()
  const stopped = Promise.withResolvers<undefined>(), released = Promise.withResolvers<undefined>()
  lease.release.mockImplementation(async () => { released.resolve(undefined) })
  ctx.provide('resourceBudget', { acquire: async () => lease })
  class Adapter extends LlmAdapter {
    override async *stream(_options: GenerateOptions, _dispatch?: LlmOperationDispatch, deferCleanup?: LlmDeferCleanup) {
      entered.resolve(undefined)
      await handOff.promise
      deferCleanup?.(stopped.promise)
      throw new LlmError('The provider stopped responding.', 'TIMEOUT')
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['late-handoff'], new Adapter()))
  const stream = ctx.llm.stream({ provider: 'late-handoff', model: 'm', messages: [], signal: caller.signal })[Symbol.asyncIterator]()
  vi.useFakeTimers()
  try {
    const reading = stream.next()
    await entered.promise
    caller.abort()
    expect((await reading).value).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
    const finished = expect(stream.next()).rejects.toMatchObject({ code: 'ADAPTER_CLOSE_TIMEOUT' })
    await vi.advanceTimersByTimeAsync(1_000)
    await finished
    expect(lease.uncertain).toHaveBeenCalledOnce()
    handOff.resolve(undefined)
    await vi.advanceTimersByTimeAsync(0)
    expect(lease.release).not.toHaveBeenCalled()
    stopped.resolve(undefined)
    await released.promise
    expect(lease.release).toHaveBeenCalledOnce()
  } finally {
    handOff.resolve(undefined)
    stopped.resolve(undefined)
    vi.useRealTimers()
    await stream.return?.()
  }
})

it('attaches resourceOperationId to model-attempt-timing only when the resource lease exposes one', async () => {
  const ctx = await fixture()
  const samples: Array<Record<string, unknown>> = []
  ctx.on('llm/model-attempt-timing', (sample) => { samples.push({ ...sample }) })
  class Adapter extends LlmAdapter {
    override async *stream(): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.effect(() => ctx.llm.registerAdapter(['timing-op'], new Adapter()))
  let currentLease: { operationId?: string; signal: AbortSignal; release: () => Promise<void>; uncertain: () => Promise<void> } = permit()
  ctx.provide('resourceBudget', { acquire: async () => currentLease as never })
  for await (const _chunk of ctx.llm.stream({ provider: 'timing-op', model: 'm', messages: [] })) {}
  currentLease = { ...permit(), operationId: '00000000-0000-4000-8000-000000000042' }
  for await (const _chunk of ctx.llm.stream({ provider: 'timing-op', model: 'm', messages: [] })) {}
  expect(samples).toHaveLength(2)
  expect(samples[0]).not.toHaveProperty('resourceOperationId')
  expect(samples[1]?.resourceOperationId).toBe('00000000-0000-4000-8000-000000000042')
})
