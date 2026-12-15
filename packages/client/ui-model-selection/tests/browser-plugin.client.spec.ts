/**
 * ui-model-selection browser half on a real cordis Context with fake command/slots/
 * connection faces and real session scopes: the plugin mounts ModelDirectoryResolver
 * as `models`, the /model contribution and the conversation.input.model
 * seat both register, and BOTH entries resolve the SAME per-session
 * directory through the service — a selection submitted through the seat's
 * inject face is the current the popup's next options pass marks active
 * (and the reverse), the one-shared-state contract of the dual entry.
 * Scope disposal drops the directory (HMR safety).
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { createScope } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import type { ConnectionHandle, ModelSelection, RpcError } from '@deepseek-ai/dsh-api-remotes/client'
import type { CommandContribution, SelectOption } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { ModelSelectInjected } from '../src/client/slots.ts'
import { apply, inject } from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'

const sid = (k: string): SessionId => k as SessionId

const GROUPS = [{
  id: 'deepseek-official',
  name: 'DeepSeek',
  models: [
    {
      id: 'deepseek-v4-flash',
      name: 'DeepSeek-V4-Flash',
      inputModalities: ['text'],
      reasoning: {
        efforts: [
          { id: 'off', name: 'Off' },
          { id: 'high', name: 'High' },
          { id: 'max', name: 'Max' },
        ],
        defaultEffort: 'high',
      },
    },
    {
      id: 'deepseek-v4-pro',
      name: 'DeepSeek-V4-Pro',
      inputModalities: ['text', 'image'],
      reasoning: {
        efforts: [
          { id: 'off', name: 'Off' },
          { id: 'high', name: 'High' },
          { id: 'max', name: 'Max' },
        ],
        defaultEffort: 'high',
      },
    },
  ],
}]

/** Boot the plugin over fake faces + a stateful fake host (current moves on selectModel). */
async function bench(groups = GROUPS, failures: { id: string; name: string; message: string }[] = []) {
  const ctx = new Context()
  let current: ModelSelection = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
  let selectionFailure: RpcError | undefined
  let offline = false
  const calls = { models: 0, select: 0 }
  ctx.provide('connection', { api: { sessions: {
    models: () => {
      calls.models += 1
      if (offline) return Promise.reject(new Error('offline'))
      return Promise.resolve({
        result: { ok: true as const, value: { current, routable, groups, failures } },
      })
    },
    selectModel: (payload: { provider: string; model: string; reasoningEffort?: string }) => {
      calls.select += 1
      if (offline) return Promise.reject(new Error('offline'))
      if (selectionFailure !== undefined) {
        return Promise.resolve({ result: { ok: false as const, error: selectionFailure } })
      }
      current = {
        provider: payload.provider,
        model: payload.model,
        ...payload.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: payload.reasoningEffort },
      }
      return Promise.resolve({ result: { ok: true as const, value: { selected: current } } })
    },
  } } })
  // Whether the Host reports an adapter for the current route; the composer
  // block follows this, never catalog membership.
  let routable = true
  const blocks = new Map<SessionId, { reason: string } | undefined>()
  ctx.provide('conversation', {
    blocks: {
      set: (id: SessionId, block: { reason: string } | undefined) => { blocks.set(id, block) },
    },
  })
  let contribution: CommandContribution | undefined
  ctx.provide('commandUi', {
    register(c: CommandContribution) {
      contribution = c
      return () => { contribution = undefined }
    },
  })
  const seats = new Map<string, {
    inject: ((sessionId: SessionId) => ModelSelectInjected) | undefined
    locale: string | undefined
  }>()
  ctx.provide('slots', {
    inject(_name: string, callback: () => () => void) { return callback() },
    register(options: { name: string; locale?: string; inject?: (sessionId: SessionId) => ModelSelectInjected }) {
      seats.set(options.name, { inject: options.inject, locale: options.locale })
      return () => { seats.delete(options.name) }
    },
  })
  const localeRuntime = new LocaleRuntime(ctx)
  // This spec asserts the shipped Chinese copy. There is no jsdom `window` in
  // this lane, so browser-language detection never runs and the locale comes
  // from FALLBACK_LOCALE (en): state the asserted locale explicitly.
  localeRuntime.setLocale('zh')
  ctx.provide('locale', localeRuntime)
  const scopes = new Map<SessionId, Context>()
  const addressed = new Set<SessionId>()
  ctx.provide('sessions', {
    scope: (id: SessionId) => scopes.get(id),
    subagentAddress: (id: SessionId) => addressed.has(id)
      ? { parentSessionId: sid('parent'), childSessionId: id, mode: 'continuable' as const }
      : undefined,
  })
  new TestRemote(ctx)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  await ctx.plugin(function probe() {}).await()
  const mint = (key: string) => {
    const handle = createScope(ctx, sid(key))
    scopes.set(sid(key), handle.ctx)
    return handle
  }
  return {
    ctx, fiber, mint, calls,
    disconnect: () => { offline = true },
    contribution: () => {
      if (contribution?.ui.kind !== 'popupSelect') throw new Error('model command must select an option')
      return { ...contribution, ui: contribution.ui }
    },
    seat: () => seats.get('conversation.input.model')!,
    hostCurrent: () => current,
    setHostCurrent: (selection: ModelSelection) => { current = selection },
    setSelectionFailure: (error: RpcError | undefined) => { selectionFailure = error },
    address: (id: SessionId) => { addressed.add(id) },
    setRoutable: (next: boolean) => { routable = next },
    blockOf: (key: string) => blocks.get(sid(key)),
  }
}

const projection = (id: string) => ({ sessionId: sid(id) })

describe('ui-model-selection dual entry', () => {
  it('registers the /model contribution and the composer model seat', async () => {
    const b = await bench()
    expect(b.contribution().name).toBe('model')
    expect(b.contribution().ui.kind).toBe('popupSelect')
    expect(b.seat().inject).toBeTypeOf('function')
    // Copy rides the standard locale seat.
    expect(b.seat().locale).toBe('model')
  })

  it('separates slash-bearing provider and model ids and disables catalog errors', async () => {
    const groups = [['a/b', 'c'], ['a', 'b/c']].map(([id, model]) => ({
      id: id!, name: id!, models: [{ ...GROUPS[0]!.models[0]!, id: model! }],
    }))
    const b = await bench(groups, [{ id: 'missing', name: 'Missing', message: 'offline' }])
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    const items = await b.contribution().ui.options(projection('s1'), new AbortController().signal)
    const row = items.find((item: SelectOption) => item.group?.name === 'a')!
    await b.contribution().ui.onSelect(row, projection('s1'))
    expect(face.hooks.modelDirectory.getSnapshot().current).toMatchObject({ provider: 'a', model: 'b/c' })
    expect(new Set(items.map((item: SelectOption) => item.id)).size).toBe(3)
    expect(items.find((item: SelectOption) => item.label === 'Missing')?.disabled).toBe(true)
  })

  it('popup options group rows under provider headings and mark the host current', async () => {
    const b = await bench()
    b.mint('s1')
    const options = await b.contribution().ui.options(projection('s1'), new AbortController().signal)
    expect(options.map((o: SelectOption) => o.label)).toEqual(['DeepSeek-V4-Flash', 'DeepSeek-V4-Pro'])
    expect(options.map((o: SelectOption) => o.group?.label)).toEqual(['DeepSeek', 'DeepSeek'])
    expect(options.every((o: SelectOption) => o.detail === undefined)).toBe(true)
    expect(b.contribution().ui.searchMode).toBe('fuzzy-label')
    expect(options[0]).toMatchObject({ active: true })
    expect(options[1]?.active).toBeUndefined()
  })

  it('uses the active locale when loading or selecting loses its transport', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    b.disconnect()
    await expect(b.contribution().ui.options(projection('s1'), new AbortController().signal)).rejects.toThrow()
    expect(face.hooks.modelDirectory.getSnapshot().error).toBe('无法加载模型列表，请重试')
    await expect(face.select({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })).resolves.toBe(false)
    expect(face.selectionError()).toBe('无法确认模型切换结果，请重新加载模型列表以查看当前选择')
    b.ctx.locale.setLocale('en')
    await expect(face.select({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })).resolves.toBe(false)
    expect(face.selectionError()).toBe('Could not confirm the model change. Reload models to check the current selection.')
    await b.fiber.dispose()
  })

  it('uses actionable localized copy when an image-bearing session rejects a text-only model', async () => {
    const b = await bench()
    b.mint('s1')
    b.setSelectionFailure({
      code: 'model-unavailable',
      message: 'Model "deepseek-v4-flash" does not accept image input, but this session already contains images; select an image-capable model.',
      details: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    })
    const face = b.seat().inject!(sid('s1'))
    await b.contribution().ui.options(projection('s1'), new AbortController().signal)
    await expect(face.select({
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
    })).resolves.toBe(false)
    expect(face.hooks.modelDirectory.getSnapshot().error).toBe(
      '无法切换模型：当前对话含有图片，DeepSeek-V4-Flash 仅支持文本。请选择“支持图片”的模型，或新建纯文本对话。',
    )
    const options = await b.contribution().ui.options(projection('s1'), new AbortController().signal)
    const flash = options.find((o: SelectOption) => o.label === 'DeepSeek-V4-Flash')!
    await expect(b.contribution().ui.onSelect(flash, projection('s1'))).rejects.toThrow(
      '无法切换模型：当前对话含有图片，DeepSeek-V4-Flash 仅支持文本。请选择“支持图片”的模型，或新建纯文本对话。',
    )
  })

  it('a seat selection is the current the popup marks active next — one shared state', async () => {
    const b = await bench()
    b.mint('s1')
    const seatFace = b.seat().inject!(sid('s1'))
    // Switch through the SEAT entry; the directory holds the submission until it settles.
    const selection = { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'max' }
    const settled = seatFace.select(selection)
    expect(seatFace.hooks.modelDirectory.getSnapshot()).toMatchObject({ status: 'selecting', pending: selection })
    expect(await settled).toBe(true)
    expect(seatFace.hooks.modelDirectory.getSnapshot()).toMatchObject({ status: 'ready', pending: null })
    expect(b.hostCurrent()).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'max',
    })
    expect(seatFace.hooks.modelDirectory.getSnapshot().current).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'max',
    })
    // The POPUP's next options pass reflects it without a seat-side reload.
    const options = await b.contribution().ui.options(projection('s1'), new AbortController().signal)
    expect(options.find((o: SelectOption) => o.label === 'DeepSeek-V4-Pro')).toMatchObject({ active: true })
  })

  it('a popup selection lands on the seat store — the reverse direction of the same state', async () => {
    const b = await bench()
    b.mint('s1')
    const seatFace = b.seat().inject!(sid('s1'))
    const options = await b.contribution().ui.options(projection('s1'), new AbortController().signal)
    const pro = options.find((o: SelectOption) => o.label === 'DeepSeek-V4-Pro')!
    await b.contribution().ui.onSelect(pro, projection('s1'))
    expect(seatFace.hooks.modelDirectory.getSnapshot().current).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'high',
    })
  })

  it('both entries share one directory instance per session, isolated across sessions', async () => {
    const b = await bench()
    b.mint('a')
    b.mint('b')
    const faceA = b.seat().inject!(sid('a'))
    const faceA2 = b.seat().inject!(sid('a'))
    const faceB = b.seat().inject!(sid('b'))
    expect(faceA.hooks.modelDirectory).toBe(faceA2.hooks.modelDirectory)
    expect(faceA.hooks.modelDirectory).not.toBe(faceB.hooks.modelDirectory)
    // The service face resolves the same instance the seat inject handed out.
    expect(b.ctx.modelDirectories.directoryFor(sid('a')).store).toBe(faceA.hooks.modelDirectory)
  })

  it.each(['adapters', 'settings'] as const)('keeps a write busy and reports its rejection across a %s refresh', async (event) => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    const selection = { provider: 'deepseek-official', model: 'deepseek-v4-pro' }
    b.setSelectionFailure({ code: 'model-unavailable', message: 'Model unavailable', details: selection })
    const result = face.select(selection)
    if (event === 'adapters') b.ctx.remote.$dispatch('llm/adapters-updated', [])
    else b.ctx.remote.$dispatch('settings/document-updated', ['llm-deepseek', 1])
    expect(face.hooks.modelDirectory.getSnapshot()).toMatchObject({ status: 'selecting', pending: selection })
    await expect(face.select(selection)).resolves.toBe(false)
    expect(b.calls.select).toBe(1)
    await expect(result).resolves.toBe(false)
    const snapshot = face.hooks.modelDirectory.getSnapshot()
    expect(snapshot).toMatchObject({ status: 'error', pending: null })
    expect(snapshot.error).toMatch(/\S/)
  })

  it('drops a pending selection on connection reset and ignores its late settlement', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    await b.ctx.modelDirectories.directoryFor(sid('s1')).load()
    const late = face.select({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })
    expect(face.hooks.modelDirectory.getSnapshot().pending).toEqual({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })
    b.ctx.emit('connection/reset')
    expect(face.hooks.modelDirectory.getSnapshot()).toMatchObject({ status: 'loading', pending: null })
    await late
    expect(face.hooks.modelDirectory.getSnapshot().pending).toBeNull()
  })

  it('drops an unconsumed local selection and restores the Host target after reconnect', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    await face.select({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })
    b.setHostCurrent({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })

    b.ctx.emit('connection/reset')
    expect(face.hooks.modelDirectory.getSnapshot()).toMatchObject({ current: null, status: 'loading' })
    await Promise.resolve()
    expect(face.hooks.modelDirectory.getSnapshot()).toMatchObject({
      current: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      status: 'ready',
    })
  })

  it('scope disposal drops the directory; a reborn scope gets a fresh one', async () => {
    const b = await bench()
    const first = b.mint('s1')
    const face1 = b.seat().inject!(sid('s1'))
    await first.fiber.dispose()
    b.mint('s1')
    const face2 = b.seat().inject!(sid('s1'))
    expect(face2.hooks.modelDirectory).not.toBe(face1.hooks.modelDirectory)
  })

  it('blocks the composer only once the Host reports the route unservable', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))

    // Before the first load nothing is known. `null` is not `false`: a slow
    // or unreachable Host must never lock a working composer.
    expect(b.blockOf('s1')).toBeUndefined()
    face.load()
    await Promise.resolve()
    await Promise.resolve()
    expect(b.blockOf('s1')).toBeUndefined()

    b.setRoutable(false)
    b.ctx.remote.$dispatch('llm/adapters-updated', [])
    await Promise.resolve()
    await Promise.resolve()
    expect(b.blockOf('s1')?.reason).toBe(zh['blocked.composer'])

    // Recovering clears it without a reload of the surface.
    b.setRoutable(true)
    b.ctx.remote.$dispatch('settings/document-updated', ['llm-deepseek', 1])
    await Promise.resolve()
    await Promise.resolve()
    expect(b.blockOf('s1')).toBeUndefined()
  })

  it('never blocks on catalog membership alone', async () => {
    const b = await bench()
    b.mint('s1')
    const face = b.seat().inject!(sid('s1'))
    // A model the route serves but no longer advertises: the seat prompts for
    // a selection, the composer stays usable. Blocking here would break a
    // supported configuration (a narrowed `models` list over a live route).
    b.setHostCurrent({ provider: 'deepseek-official', model: 'unlisted' })
    face.load()
    await Promise.resolve()
    await Promise.resolve()
    const snapshot = face.hooks.modelDirectory.getSnapshot()
    expect(snapshot.groups.flatMap(group => group.models.map(model => model.id))).not.toContain('unlisted')
    expect(b.blockOf('s1')).toBeUndefined()
  })

  it('releases live Session blocks and invalidations when the model plugin unloads first', async () => {
    const b = await bench()
    const scope = b.mint('s1')
    b.setRoutable(false)
    const oldResolver = b.ctx.modelDirectories
    const old = oldResolver.directoryFor(sid('s1'))
    await old.load()
    expect(b.blockOf('s1')).toBeDefined()

    await b.fiber.dispose()
    expect(b.blockOf('s1')).toBeUndefined()
    expect(() => oldResolver.directoryFor(sid('s1'))).toThrow('disposed')
    b.ctx.remote.$dispatch('llm/adapters-updated', [])
    b.ctx.emit('connection/reset')
    expect(b.calls.models).toBe(1)
    await expect(old.select({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })).rejects.toThrow()
    expect(b.calls.select).toBe(0)

    const replacement = b.ctx.plugin({ inject: [...inject], apply })
    await replacement.await()
    await b.ctx.modelDirectories.directoryFor(sid('s1')).load()
    b.ctx.remote.$dispatch('settings/document-updated', ['llm-deepseek', 1])
    expect(b.calls.models).toBe(3)
    expect(b.blockOf('s1')).toBeDefined()
    await scope.fiber.dispose()
    expect(b.blockOf('s1')).toBeUndefined()
    await replacement.dispose()
    await b.ctx.fiber.dispose()
  })

  it('aborts an outstanding catalog read when the Session scope closes', async () => {
    const b = await bench()
    const scope = b.mint('s1')
    const methods = (b.ctx.get('connection') as ConnectionHandle).api.sessions
    const reply = Promise.withResolvers<Awaited<ReturnType<typeof methods.models>>>()
    const models = vi.spyOn(methods, 'models').mockReturnValueOnce(reply.promise)
    const directory = b.ctx.modelDirectories.directoryFor(sid('s1'))
    const reading = directory.load()
    const readSignal = models.mock.calls[0]?.[1]
    await scope.fiber.dispose()
    expect(readSignal?.aborted).toBe(true)
    reply.reject(new Error('Catalog read cancelled'))
    await expect(reading).rejects.toThrow('Catalog read cancelled')
    expect(b.blockOf('s1')).toBeUndefined()
    await b.ctx.fiber.dispose()
  })

  it('clears its block when the session scope goes', async () => {
    const b = await bench()
    const scope = b.mint('s1')
    b.setRoutable(false)
    const face = b.seat().inject!(sid('s1'))
    face.load()
    await Promise.resolve()
    await Promise.resolve()
    expect(b.blockOf('s1')).toBeDefined()

    await scope.fiber.dispose()
    expect(b.blockOf('s1')).toBeUndefined()
  })

  it('an unknown session fails loud at the seat inject', async () => {
    const b = await bench()
    expect(() => b.seat().inject!(sid('ghost'))).toThrow(/resolved no scope/)
  })

  it('withholds both model entries from addressed subagent sessions without Agent-bound RPCs', async () => {
    const b = await bench()
    b.mint('child')
    b.address(sid('child'))

    expect(b.contribution().available(projection('child'))).toBe(false)
    await expect(b.contribution().ui.options(
      projection('child'),
      new AbortController().signal,
    )).rejects.toThrow(/unavailable for addressed subagent/)

    const face = b.seat().inject!(sid('child'))
    expect(face.available).toBe(false)
    face.load()
    await expect(face.select({ provider: 'deepseek', model: 'deepseek-v4-pro' })).resolves.toBe(false)
    await expect(b.ctx.modelDirectories.directoryFor(sid('child')).load())
      .rejects.toThrow(/unavailable for addressed subagent/)
    await expect(b.ctx.modelDirectories.directoryFor(sid('child')).select({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
    })).rejects.toThrow(/unavailable for addressed subagent/)
    b.ctx.emit('connection/reset')
    await Promise.resolve()
    expect(b.calls).toEqual({ models: 0, select: 0 })
  })
})
