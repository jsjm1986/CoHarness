/** Configuration and service changes on an active Cordis fiber. */
import { Context, FiberState, ValidationError } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { expect, it, onTestFinished } from 'vitest'

function createContext(): Context {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  return ctx
}

it.each(['invalid', 'vetoed', 'throwing'] as const)('keeps the accepted raw config on restart after %s updates', async (kind) => {
  const ctx = createContext()
  const applied: number[] = []
  const initial = { version: 1 }
  const fiber = await ctx.plugin({
    Config: z.object({ version: z.natural() }),
    apply(_owner: Context, config: { version: number }) {
      applied.push(config.version)
    },
  }, initial)
  const stop = fiber.ctx.on('internal/update', () => {
    if (kind === 'throwing') throw new Error('update failed')
  })
  if (kind === 'invalid') {
    expect(() => { fiber.update({ version: -1 }) }).toThrow(ValidationError)
  } else if (kind === 'throwing') {
    expect(() => { fiber.update({ version: 2 }) }).toThrow('update failed')
  } else {
    fiber.update({ version: 2 })
  }
  stop()
  await fiber.restart()
  expect(applied).toEqual([1, 1])
  expect(fiber._config).toBe(initial)
  const accepted = { version: 3 }
  fiber.update(accepted)
  await fiber.await()
  expect(applied).toEqual([1, 1, 3])
  expect(fiber._config).toBe(accepted)
})

it('withdraws a failed registration before retrying after a service observer throws', async () => {
  const ctx = createContext()
  const provider = await ctx.plugin(() => {})
  const service = 'test.activation'
  const received: unknown[] = []
  const consumer = ctx.inject([service], (owner) => { received.push(Reflect.get(owner, service)) })
  const failed = new Error('publication failed')
  const stop = ctx.on('internal/service', (name, value) => {
    if (name === service) throw value === undefined ? new Error('withdrawal failed') : failed
  })
  expect(() => provider.ctx.provide(service, 'rejected')).toThrow(expect.objectContaining({
    name: 'AggregateError', errors: [failed],
  }))
  stop()
  expect(ctx.get(service, false)).toBeUndefined()
  expect(provider.store?.[service]).toBeUndefined()
  const remove = provider.ctx.reflect.provide(service, 'accepted')
  await consumer.await()
  expect(received).toEqual(['accepted'])
  expect(ctx.get(service)).toBe('accepted')
  await remove()
  expect(ctx.get(service)).toBeUndefined()
  expect(consumer.state).toBe(FiberState.PENDING)
})

it('keeps the new owner binding while an earlier service disposer waits for dependents', async () => {
  const ctx = createContext()
  const provider = await ctx.plugin(() => {})
  const service = 'test.activation'
  const remove = provider.ctx.reflect.provide(service, 'first')
  const consumer = await ctx.inject([service], () => {})
  const releasing = remove()
  provider.ctx.provide(service, 'second')
  await releasing
  await consumer.await()
  expect(Reflect.get(provider.ctx, service)).toBe('second')
  expect(Reflect.get(consumer.ctx, service)).toBe('second')
})

it('keeps an active registration disposable when a consumer status observer fails', async () => {
  const ctx = createContext()
  const provider = await ctx.plugin(() => {})
  const service = 'test.activation'
  const consumer = await ctx.inject([service], () => {})
  ctx.on('internal/status', (fiber) => {
    if (fiber === consumer && fiber.state === FiberState.LOADING) throw new Error('status observer failed')
  })
  const remove = provider.ctx.reflect.provide(service, 'accepted')
  await consumer.await()
  expect(Reflect.get(consumer.ctx, service)).toBe('accepted')
  await remove()
  expect(ctx.get(service)).toBeUndefined()
  expect(consumer.state).toBe(FiberState.PENDING)
})

it('delivers committed state changes to peers and dependents after a status observer throws', async () => {
  const ctx = createContext()
  const starts: unknown[] = []
  const service = 'test.activation'
  const consumer = await ctx.inject([service], (owner) => { starts.push(owner.get(service)) })
  const error = new Error('status observer failed')
  const errors: unknown[] = []
  ctx.logger.exporter({ export: (message) => { errors.push(message.args[0]) } })
  const changes: FiberState[] = []
  ctx.on('internal/status', (fiber) => {
    if (fiber.name === 'provider' && fiber.state === FiberState.ACTIVE) throw error
  })
  ctx.on('internal/status', (fiber) => {
    if (fiber.name === 'provider') changes.push(fiber.state)
  })
  const provider = await ctx.plugin({
    name: 'provider',
    apply(owner: Context) { owner.provide(service, 'ready') },
  })
  await consumer.await()
  expect(starts).toEqual(['ready'])
  expect(consumer.state).toBe(FiberState.ACTIVE)
  expect(errors).toContain(error)
  await provider.dispose()
  expect(consumer.state).toBe(FiberState.PENDING)
  expect(changes).toEqual([FiberState.LOADING, FiberState.ACTIVE, FiberState.UNLOADING, FiberState.DISPOSED])
})

it.each(['cancelled', 'completed'] as const)('finishes a %s generator before disposing all its yielded effects', async (kind) => {
  const ctx = createContext()
  const entered = Promise.withResolvers<undefined>()
  const resume = Promise.withResolvers<undefined>()
  const order: string[] = []
  const stop = ctx.effect(async function* () {
    try {
      entered.resolve(undefined)
      await resume.promise
      yield () => { order.push('release') }
      order.push('continue')
    } finally {
      yield () => { order.push('release in finally') }
      await Promise.resolve()
      order.push('closed')
    }
  })
  await entered.promise
  if (kind === 'cancelled') {
    const closing = stop()
    resume.resolve(undefined)
    await closing
  } else {
    resume.resolve(undefined)
    const dispose = await stop
    await dispose()
  }
  expect(order).toEqual([
    ...kind === 'completed' ? ['continue'] : [],
    'closed', 'release in finally', 'release',
  ])
})

it('closes a superseded plugin generator before starting its replacement', async () => {
  const ctx = createContext()
  const entered = Promise.withResolvers<undefined>()
  const resume = Promise.withResolvers<undefined>()
  const events: string[] = []
  const fiber = ctx.plugin({
    async *apply(_owner: Context, version: string) {
      events.push(version)
      if (version !== 'initial') return
      try {
        entered.resolve(undefined)
        await resume.promise
        yield () => { events.push('released') }
      } finally {
        await Promise.resolve()
        events.push('closed')
      }
    },
  }, 'initial')
  await entered.promise
  try {
    fiber.update('next')
  } finally {
    resume.resolve(undefined)
  }
  await fiber.await()
  expect(events).toEqual(['initial', 'closed', 'released', 'next'])
})

it('releases collected effects even if asynchronous iterator cleanup rejects', async () => {
  const ctx = createContext()
  const entered = Promise.withResolvers<undefined>()
  const resume = Promise.withResolvers<undefined>()
  const error = new Error('close failed')
  let released = 0
  const stop = ctx.effect(async function* () {
    try {
      entered.resolve(undefined)
      await resume.promise
      yield () => { released++ }
    } finally {
      await Promise.reject(error)
    }
  })
  await entered.promise
  const closing = stop()
  resume.resolve(undefined)
  await expect(closing).rejects.toThrow(error)
  expect(released).toBe(1)
})
