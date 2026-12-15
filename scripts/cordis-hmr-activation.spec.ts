/** Vendored HMR activation with a real Cordis registry and an instance-local module cache. */
import { Context, FiberState, type Plugin } from '@deepseek-ai/cordis'
import Loader, { type EntryOptions, type ModuleJob, type ModuleLoader } from '@deepseek-ai/cordis-plugin-loader'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { expect, it, onTestFinished, vi } from 'vitest'
import Hmr from '../vendor/hmr/src/index.ts'

async function fixture() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  ctx.baseUrl = new URL('.', import.meta.url).href
  await ctx.plugin(Loader)
  await ctx.plugin(Timer)
  const cache = new Map<string, Pick<ModuleJob, 'url' | 'linked' | 'module'>>()
  const modules = new Map<string, Plugin>()
  // Only Node's cache, module resolution and imports are replaced.
  const loader = {
    version: 'v2',
    loadCache: cache,
    resolveSync: (_base, { specifier }) => ({ url: specifier, format: 'module' }),
    async import(url: string) {
      const plugin = modules.get(url)
      if (!plugin) throw new Error(`missing module ${url}`)
      cache.set(url, { url, linked: Promise.resolve([]), module: { url, getNamespace: () => plugin } })
      return plugin
    },
  } satisfies Pick<Extract<ModuleLoader, { version: 'v2' }>, 'version' | 'resolveSync' | 'import'> & { loadCache: typeof cache }
  Object.assign(ctx.loader, { internal: loader })
  await ctx.plugin(Hmr, { root: [], debounce: 0, ignored: [] })
  const hmr = ctx.get('hmr')
  if (!hmr) throw new Error('HMR did not activate')
  const event = vi.fn()
  ctx.on('hmr/reload', () => { event() })
  const messages: unknown[] = []
  ctx.logger.exporter({ export: (message) => {
    if (message.type === 'info') messages.push(message.args[0])
  } })
  const mount = async (name: string, original: Plugin, replacement: Plugin) => {
    const url = new URL(name, ctx.baseUrl).href
    modules.set(url, original)
    // Numeric entry IDs enumerate first, but these reload scenarios require mount order.
    const options: EntryOptions = { id: name, name: url, config: { name } }
    const entry = ctx.loader.resolve(await ctx.loader.create(options))
    expect(entry.options.id).toBe(name)
    await ctx.loader.await()
    modules.set(url, replacement)
    hmr['stashed'].add(url)
    return { entry, url, previous: cache.get(url) }
  }
  return { ctx, cache, hmr, event, messages, mount }
}

function delayedReplacement() {
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const replacement = {
    async apply() {
      started.resolve(undefined)
      await release.promise
    },
  }
  return { started, release, replacement }
}

it('queues a second reload while the first batch is activating', async () => {
  const { hmr, mount, event } = await fixture()
  const { started, release, replacement } = delayedReplacement()
  const first = await mount('queued.mjs', { apply() {} }, replacement)
  const initial = hmr['partialReload']()
  await started.promise
  hmr['stashed'].add(first.url)
  const next = hmr['partialReload']()
  try {
    await Promise.resolve()
    expect(hmr['stashed'].has(first.url)).toBe(true)
    expect(event).not.toHaveBeenCalled()
  } finally {
    release.resolve(undefined)
    await Promise.all([initial, next])
  }
  expect(event).toHaveBeenCalledTimes(2)
  expect(hmr['stashed'].size).toBe(0)
})

it('retains edits arriving while a previous replacement is activating', async () => {
  const { hmr, mount, event } = await fixture()
  const { started, release, replacement } = delayedReplacement()
  const first = await mount('hold.mjs', { apply() {} }, replacement)
  const operation = hmr['partialReload']()
  try {
    await started.promise
    hmr['stashed'].add(first.url)
  } finally {
    release.resolve(undefined)
    await operation
  }
  expect(hmr['stashed'].has(first.url)).toBe(true)
  await hmr['partialReload']()
  expect(event).toHaveBeenCalledTimes(2)
  expect(hmr['stashed'].size).toBe(0)
})

it('announces a replacement only after its asynchronous activation has completed', async () => {
  const { ctx, hmr, event, messages, mount } = await fixture()
  const started = Promise.withResolvers<undefined>()
  const ready = Promise.withResolvers<undefined>()
  const replacement = { async apply(owner: Context, config: { name: string }) {
    started.resolve(undefined)
    await ready.promise
    owner.provide('test.current', config.name)
  } }
  const { entry } = await mount('async.mjs', { apply() {} }, replacement)
  const operation = hmr['partialReload']()
  try {
    await started.promise
    expect(event).not.toHaveBeenCalled()
    expect(messages).not.toContain('reload plugin at %C')
  } finally {
    ready.resolve(undefined)
    await operation
  }
  expect(ctx.get('test.current')).toBe('async.mjs')
  expect(entry.fiber).toBe(entry.fiber?.ctx.fiber)
  expect(entry.fiber?.state).toBe(FiberState.ACTIVE)
  expect(event).toHaveBeenCalledOnce()
  expect(hmr['stashed'].size).toBe(0)
})

it('restores the previous modules and services after a later replacement fails asynchronously', async () => {
  const { ctx, cache, hmr, event, messages, mount } = await fixture()
  const released = vi.fn()
  const original = { apply(owner: Context) { owner.provide('test.current', 'old') } }
  const replacement = { apply(owner: Context) {
    owner.provide('test.current', 'new')
    owner.effect(() => released)
  } }
  const first = await mount('first.mjs', original, replacement)
  const other = { apply(owner: Context) { owner.provide('test.other', 'old') } }
  const failure = { async apply() {
    await Promise.resolve()
    throw new Error('activation failed')
  } }
  const second = await mount('second.mjs', other, failure)
  await hmr['partialReload']()
  expect(event).not.toHaveBeenCalled()
  expect(messages).not.toContain('reload plugin at %C')
  expect(released).toHaveBeenCalledOnce()
  expect(ctx.get('test.current')).toBe('old')
  expect(ctx.get('test.other')).toBe('old')
  expect(ctx.registry.has(replacement)).toBe(false)
  expect(ctx.registry.has(failure)).toBe(false)
  for (const { entry, url, previous } of [first, second]) {
    expect(cache.get(url)).toBe(previous)
    expect(entry.fiber).toBe(entry.fiber?.ctx.fiber)
    expect(entry.fiber?.state).toBe(FiberState.ACTIVE)
    expect(entry.disabled).toBe(false)
    expect(hmr['stashed'].has(url)).toBe(true)
  }
})

it('leaves the next plugin running when the first replacement fails', async () => {
  const { ctx, hmr, event, mount } = await fixture()
  const failure = { async apply() { throw new Error('first failed') } }
  await mount('first.mjs', { apply() {} }, failure)
  const untouched = vi.fn()
  const { entry } = await mount('next.mjs', { apply: untouched }, { apply() {} })
  const initial = entry.fiber
  await hmr['partialReload']()
  expect(untouched).toHaveBeenCalledOnce()
  expect(entry.fiber === initial).toBe(true)
  expect(ctx.registry.has(failure)).toBe(false)
  expect(event).not.toHaveBeenCalled()
})

it('checks a pending replacement again after a later provider activates it', async () => {
  const { ctx, hmr, event, mount } = await fixture()
  const consumer = { apply(owner: Context) { owner.provide('test.label', 'original') } }
  const replacement = {
    inject: ['test.late'],
    async apply() {
      await Promise.resolve()
      throw new Error('late activation failure')
    },
  }
  await mount('consumer.mjs', consumer, replacement)
  await mount('provider.mjs', { apply() {} }, { apply(owner: Context) { owner.provide('test.late', true) } })
  await hmr['partialReload']()
  expect(ctx.get('test.label')).toBe('original')
  expect(ctx.get('test.late')).toBeUndefined()
  expect(ctx.registry.has(replacement)).toBe(false)
  expect(event).not.toHaveBeenCalled()
})

it('waits for earlier consumers to finish restoring when the old provider is mounted last', async () => {
  const { ctx, hmr, event, mount } = await fixture()
  const consumer = {
    inject: ['test.late'],
    async apply(owner: Context) {
      await owner.plugin(async () => { await Promise.resolve() })
      owner.provide('test.label', 'original')
    },
  }
  await mount('consumer.mjs', consumer, { apply() {} })
  const failure = { async apply() { throw new Error('provider failed') } }
  await mount('provider.mjs', { apply(owner: Context) { owner.provide('test.late', true) } }, failure)
  expect(ctx.get('test.label')).toBe('original')
  await hmr['partialReload']()
  expect(ctx.get('test.label')).toBe('original')
  expect(event).not.toHaveBeenCalled()
})
