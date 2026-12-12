/** Local regressions for Cordis dispatch, log retention, and plugin configuration. */
import { Context, DisposableList, Service } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { expect, it, onTestFinished, vi } from 'vitest'

function fixture() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  return ctx
}

it('dispatches symbol events by identity in all five modes', async () => {
  const ctx = fixture()
  const name = Symbol('notice')
  const other = vi.fn()
  const seen: Array<string | symbol> = []
  ctx.on('internal/dispatch', (_mode, event) => { seen.push(event) })
  ctx.events.on(Symbol('notice'), other)
  const listener = vi.fn((next?: () => number) => next?.() ?? 1)
  ctx.events.on(name, listener)
  ctx.events.emit(name)
  expect(ctx.events.bail(name)).toBe(1)
  await ctx.events.parallel(name)
  await expect(ctx.events.serial(name)).resolves.toBe(1)
  expect(ctx.events.waterfall(name, () => 2)).toBe(2)
  expect(listener).toHaveBeenCalledTimes(5)
  expect(other).not.toHaveBeenCalled()
  expect(seen).toEqual(Array(5).fill(name))
})

it('runs a once callback only in the first dispatch that reaches it', () => {
  const ctx = fixture()
  ctx.events.on('nested', (depth: number) => {
    if (depth === 0) ctx.events.emit('nested', 1)
  })
  const listener = vi.fn()
  ctx.events.once('nested', listener)
  ctx.events.emit('nested', 0)
  ctx.events.emit('nested', 2)
  expect(listener.mock.calls).toEqual([[1]])
})

it('prepends fiber-local update hooks and removes each by its own disposer', () => {
  const ctx = fixture()
  const order: string[] = []
  const tail = ctx.on('internal/update', (_config, _save, next) => { order.push('tail'); next() })
  const first = ctx.on('internal/update', (_config, _save, next) => { order.push('first'); next() }, true)
  ctx.on('internal/update', (_config, _save, next) => { order.push('second'); next() }, { prepend: true })
  const update = () => { ctx.waterfall(ctx.fiber, 'internal/update', {}, false, () => { order.push('end') }) }
  update()
  expect(first()).toBe(true)
  expect(first()).toBe(false)
  expect(tail()).toBe(true)
  update()
  expect(order).toEqual(['second', 'first', 'tail', 'end', 'second', 'end'])
})

it('distinguishes parallel and synchronous dispatch in diagnostics', async () => {
  const ctx = fixture()
  const modes: string[] = []
  ctx.on('internal/dispatch', (mode, name) => { if (name === 'notice') modes.push(mode) })
  ctx.events.emit('notice')
  await ctx.events.parallel('notice')
  expect(modes).toEqual(['emit', 'parallel'])
})

it('removes duplicate registrations newest first without invalidating independent disposers', () => {
  const list = new DisposableList<object>()
  const item = {}
  const first = list.push(item)
  const second = list.push(item)
  expect(list.delete(item)).toBe(true)
  expect(second()).toBe(false)
  expect(list.delete(item)).toBe(true)
  expect(first()).toBe(false)
  expect(list.delete(item)).toBe(false)
  const older = list.push(item)
  const newer = list.push(item, true)
  expect(older()).toBe(true)
  expect(list.delete(item)).toBe(true)
  expect(newer()).toBe(false)
  const stale = list.push(item)
  expect(list.clear()).toEqual([item])
  list.push(item)
  expect(stale()).toBe(false)
  expect(list.delete(item)).toBe(true)
  expect(list.length).toBe(0)
})

it('drops buffered messages at a zero limit while still delivering to exporters', () => {
  const ctx = fixture()
  const sink = vi.fn()
  ctx.logger.exporter({ export: sink })
  ctx.logger.info('previous')
  ctx.logger.bufferSize = 0
  ctx.logger.info('one')
  ctx.logger.info('two')
  expect(ctx.logger.buffer).toEqual([])
  expect(sink).toHaveBeenCalledTimes(3)
  ctx.logger.bufferSize = 1
  ctx.logger.info('three')
  ctx.logger.info('four')
  expect(ctx.logger.buffer).toMatchObject([{ args: ['four'] }])
})

it('keeps distinct schema defaults for object plugins sharing an apply callback', async () => {
  const ctx = fixture()
  const applied: string[] = []
  const apply = (_ctx: Context, value: string) => { applied.push(value) }
  const first = { name: 'one', apply, Config: Schema.string().default('one') }
  const second = { name: 'two', apply, Config: Schema.string().default('two') }
  const a = await ctx.plugin(first, undefined)
  const b = await ctx.plugin(second, undefined)
  await b.restart()
  expect(applied).toEqual(['one', 'two', 'two'])
  expect(ctx.registry.get(first)?.fibers.length).toBe(2)
  await a.dispose()
  expect(ctx.registry.get(second)?.fibers.length).toBe(1)
  await b.dispose()
  expect(ctx.registry.has(first)).toBe(false)
})

it('passes explicit falsy service configuration to merge in precedence order', () => {
  class Example extends Service<unknown> {
    Config = { merge: (...values: unknown[]) => values }
  }
  const service = new Example(fixture(), 'merge-example')
  expect(service[Service.resolveConfig](false, 0)).toEqual([false, 0])
  expect(service[Service.resolveConfig]('', false)).toEqual(['', false])
  expect(service[Service.resolveConfig]()).toEqual([])
})
