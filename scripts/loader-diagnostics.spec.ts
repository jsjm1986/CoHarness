/** Group updates, service isolation and delayed diagnostics through the installed Cordis plugins. */
import { Context } from '@deepseek-ai/cordis'
import Loader, { Group, interpolate } from '@deepseek-ai/cordis-plugin-loader'
import { expect, it, onTestFinished, vi } from 'vitest'
import { handleError } from '../vendor/hmr/src/error.ts'
import { ConsoleExporter } from '../vendor/logger-console/src/shared.ts'

function context(): Context {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  return ctx
}

it('reports a cyclic configuration path while allowing the same setting in sibling branches', () => {
  const shared = { value: 1 }
  expect(interpolate({}, { first: shared, second: shared })).toEqual({ first: shared, second: shared })
  const group: unknown[] = []
  group.push(group)
  expect(() => interpolate({}, { group })).toThrow(/circular.*group\[0\]/i)
})

it('logs a cyclic error chain once per cause and includes the original failure', () => {
  const ctx = context()
  const first = new Error('first')
  const second = new Error('second', { cause: first })
  first.cause = second
  const messages: unknown[] = []
  ctx.logger.exporter({ export: (message) => { messages.push(message.args[0]) } })
  ctx.logger.error(first)
  expect(messages).toHaveLength(2)
  expect(messages[0]).toBe(second)
  expect(messages[1]).toBe(first)
})

it('skips a circular aggregate edge without dropping repeated sibling errors', () => {
  const ctx = context()
  const shared = new Error('common cause')
  const group = new AggregateError([shared])
  group.errors.push(group, shared)
  const messages: unknown[] = []
  ctx.logger.exporter({ export: (message) => { messages.push(message.args[0]) } })
  ctx.logger.error(group)
  expect(messages).toEqual([shared, shared])
})

it('applies a configured service intercept only within the requesting entry', async () => {
  const ctx = context()
  await ctx.plugin(Loader)
  const seen: unknown[] = []
  ctx.provide('readerSettings', true)
  ctx.loader.builtins.reader = { apply(owner: Context) { seen.push(owner[Context.intercept].readerSettings) } }
  const setting = { name: 'project-request' }
  await ctx.loader.create({ name: 'cordis:reader', inject: { readerSettings: setting } })
  await ctx.loader.await()
  expect(seen).toEqual([setting])
  expect(ctx[Context.intercept].readerSettings).toBeUndefined()
})

it('rejects duplicate child identifiers before replacing the active group', async () => {
  const ctx = context()
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  ctx.loader.builtins.child = { apply() {} }
  const prior = { id: 'prior', name: 'cordis:child' }
  const id = await ctx.loader.create({ name: 'cordis:group', group: true, config: [prior] })
  await ctx.loader.await()
  const entry = ctx.loader.resolve(id)
  const error = vi.spyOn(ctx.logger, 'error').mockImplementation(() => {})
  const child = { id: 'next', name: 'cordis:child' }
  try {
    await expect(entry.update({ config: [child, { ...child }] })).rejects.toThrow(/duplicate.*next/i)
    expect(entry.subgroup!.data).toEqual([prior])
    expect(entry.fiber!.config).toEqual([prior])
    expect(ctx.loader.resolve('prior').fiber).toBeDefined()
    await entry.update({ config: [child] })
    expect(entry.subgroup!.data).toEqual([child])
  } finally {
    error.mockRestore()
  }
})

it('releases an unused isolation key even if an earlier key is still shared', async () => {
  const ctx = context()
  await ctx.plugin(Loader)
  ctx.loader.builtins.child = { apply() {} }
  const first = { shared: 'pair', separate: 'solo' }
  const id = await ctx.loader.create({ name: 'cordis:child', isolate: first })
  await ctx.loader.create({ name: 'cordis:child', isolate: { shared: first.shared } })
  await ctx.loader.await()
  const entry = ctx.loader.resolve(id)
  const { shared, separate } = entry.ctx[Context.isolate]
  expect(typeof separate).toBe('symbol')
  await entry.update({ isolate: {} })
  await entry.update({ isolate: first })
  expect(entry.ctx[Context.isolate].shared).toBe(shared)
  expect(entry.ctx[Context.isolate].separate).not.toBe(separate)
})

it('keeps the compiler message when the referenced file is unavailable', () => {
  const ctx = context()
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
  try {
    handleError(ctx, { errors: [{ text: 'missing declaration', location: { file: 'missing-fixture.ts', line: 1, column: 1 } }] })
    expect(warn).toHaveBeenCalledWith('missing declaration')
  } finally {
    warn.mockRestore()
  }
})

it('validates label spacing at configuration time and renders the recorded timestamp', () => {
  expect(() => ConsoleExporter.Config({ label: { margin: -1 } })).toThrow()
  const config = ConsoleExporter.Config({ label: { margin: 0 }, showTime: 'yyyy ' })
  const exporter = new ConsoleExporter(context(), config)
  const ts = new Date(2001, 5, 2).getTime()
  expect(exporter.render({ sn: 1, ts, name: 'fixture', type: 'info', level: 2, args: ['ready'] })).toMatch(/^2001 /u)
})
