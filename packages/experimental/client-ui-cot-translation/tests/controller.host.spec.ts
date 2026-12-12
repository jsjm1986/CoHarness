/** Remote translation enforces accepted routing and sanitizes provider failures. */
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, expect, it, vi } from 'vitest'
import { TranslationError } from '@deepseek-ai/dsh-experimental-translator'
import { SettingsProvider, settingsNamespace, type SettingsNamespace } from '@deepseek-ai/dsh-settings'
import type { TranslationProvider, TranslationRequest } from '@deepseek-ai/dsh-experimental-translator/types'
import type { CotTranslationPreferences } from '../src/preferences.ts'
import CotTranslationController from '../src/index.ts'

const roots: Context[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose())) })

class PreferenceSettings extends SettingsProvider {
  readonly values: Record<string, unknown> = {}
  get writable(): boolean { return true }
  protected async load(): Promise<Record<string, unknown>> { return this.values }
  protected async persist(namespace: SettingsNamespace, value: Record<string, unknown>): Promise<void> {
    this.values[namespace] = value
  }
}

type TestPreferences = Partial<CotTranslationPreferences> & { maxConcurrentTranslations?: number; maxReasoningChars?: number }
function fixture(preferences: TestPreferences = {}) {
  const ctx = new Context(); roots.push(ctx)
  const resolve = vi.fn((request: TranslationRequest) => ({ sourceLanguage: 'auto', ...request }))
  const translate = vi.fn<Context['translator']['translate']>(async () => 'translated')
  const availableProviders = vi.fn<Context['translator']['availableProviders']>(async () => ['bing', 'google'])
  ctx.provide('translator', { maxTextChars: 32, resolve, translate, availableProviders } as never)
  const resolveAgent = vi.fn<Context['sessionController']['resolveAgent']>(async () => ({ agent: {} as never }))
  ctx.provide('sessionController', { resolveAgent } as never)
  const config = CotTranslationController.Config(preferences)
  const controller = new CotTranslationController(ctx, config)
  return { ctx, controller, resolve, translate, availableProviders, resolveAgent, config }
}

it('surfaces provider lookup faults through the limits read', async () => {
  const b = fixture()
  b.availableProviders.mockRejectedValueOnce(new Error('lookup fault'))
  await expect(b.controller.limits(new AbortController().signal)).rejects.toThrow('lookup fault')
})

it('rejects a queued translation when its waiter aborts before a slot opens', async () => {
  const b = fixture({ maxConcurrentTranslations: 1 })
  const gate = Promise.withResolvers<string>()
  b.translate.mockImplementationOnce(() => gate.promise)
  const scoped = { text: 'reasoning', targetLanguage: 'ja' } as never
  const first = b.controller.translate(scoped, new AbortController().signal)
  const control = new AbortController()
  const second = b.controller.translate(scoped, control.signal)
  const observed = second.catch((error: unknown) => error)
  await vi.waitFor(() => { expect(b.translate).toHaveBeenCalledTimes(1) })
  await new Promise(resolve => setTimeout(resolve, 20))
  control.abort(new Error('withdrawn'))
  expect(await observed).toMatchObject({ message: 'withdrawn' })
  gate.resolve('translated')
  await first
})

it('publishes editable preferences and uses saved routing while the settings provider is attached', async () => {
  const b = fixture({ provider: 'bing' })
  const provider = b.ctx.plugin(PreferenceSettings)
  await provider
  const ns = settingsNamespace('cot-translation')
  await vi.waitFor(() => { expect(b.ctx.settings.describe().find(entry => entry.ns === ns)?.value).toEqual({ provider: 'bing', targetLanguage: 'auto' }) })
  await b.ctx.settings.update(ns, { provider: 'google', targetLanguage: 'ja' })
  expect((await b.controller.limits(new AbortController().signal)).preferences).toEqual({ provider: 'google', targetLanguage: 'ja' })
  await expect(b.controller.translate({ ...scoped, provider: 'bing' }, new AbortController().signal)).rejects.toMatchObject({ code: 'cotTranslation/failed' })
  await b.controller.translate({ ...scoped, provider: 'google', targetLanguage: 'ja' }, new AbortController().signal)
  expect(b.resolve).toHaveBeenLastCalledWith({ ...scoped, provider: 'google', targetLanguage: 'ja' })
  await provider.dispose()
  expect((await b.controller.limits(new AbortController().signal)).preferences).toEqual({ provider: 'bing', targetLanguage: 'auto' })
})

it('exposes configured limits without translating and uses explicit provider and target', async () => {
  const b = fixture({ provider: 'google' }), request = {
    text: 'original', targetLanguage: 'zh', provider: 'google' as const, sessionId: SessionId('source'),
  }
  expect(await b.controller.limits(new AbortController().signal)).toEqual({ maxTextChars: 32, maxReasoningChars: 65_536, maxFragments: 32,
    preferences: { provider: 'google', targetLanguage: 'auto' }, availableProviders: ['bing', 'google'] })
  expect(b.translate).not.toHaveBeenCalled()
  const signal = new AbortController().signal
  expect(await b.controller.translate(request, signal)).toBe('translated')
  expect(b.resolve).toHaveBeenCalledWith(request)
  expect(b.translate).toHaveBeenCalledWith({ sourceLanguage: 'auto', ...request }, expect.any(AbortSignal), expect.any(Function))
  expect(b.resolveAgent).not.toHaveBeenCalled()
})

const scoped = { text: 'original', targetLanguage: 'zh', sessionId: SessionId('source') }
const inactive = () => new TranslationError('TRANSLATION_SESSION_INACTIVE', 'Session is inactive')

it('joins ordinary Session activation only for an uncached inactive Session and retries once', async () => {
  const b = fixture(), signal = new AbortController().signal
  b.translate.mockRejectedValueOnce(inactive())
  await expect(b.controller.translate(scoped, signal)).resolves.toBe('translated')
  expect(b.resolveAgent).toHaveBeenCalledExactlyOnceWith(scoped.sessionId)
  expect(b.translate).toHaveBeenCalledTimes(2)
  expect(b.translate.mock.calls[0]).toEqual(b.translate.mock.calls[1])

  b.translate.mockRejectedValue(inactive())
  await expect(b.controller.translate(scoped, signal)).rejects.toMatchObject({ code: 'cotTranslation/failed' })
  expect(b.resolveAgent).toHaveBeenCalledTimes(2)
  expect(b.translate).toHaveBeenCalledTimes(4)
})

it.each([
  { error: new TranslationError('TRANSLATION_STORAGE_ERROR', 'unavailable'), request: scoped },
  { error: Object.assign(new Error('untyped failure'), { code: 'TRANSLATION_SESSION_INACTIVE' }), request: scoped },
  { error: inactive(), request: { text: 'original', targetLanguage: 'zh' } },
])('does not activate for an unrelated failure or a stateless request: $error', async ({ error, request }) => {
  const b = fixture()
  b.translate.mockRejectedValue(error)
  await expect(b.controller.translate(request, new AbortController().signal)).rejects.toMatchObject({ code: 'cotTranslation/failed' })
  expect(b.resolveAgent).not.toHaveBeenCalled()
  expect(b.translate).toHaveBeenCalledOnce()
})

it.each(['return', 'throw'] as const)('redacts an activation failure without retrying: %s', async (outcome) => {
  const b = fixture(), error = { code: 'internal', message: 'private startup output', details: {} } as const
  b.translate.mockRejectedValueOnce(inactive())
  if (outcome === 'return') b.resolveAgent.mockResolvedValueOnce({ error })
  else b.resolveAgent.mockRejectedValueOnce(error)
  await expect(b.controller.translate(scoped, new AbortController().signal)).rejects.toMatchObject({
    code: 'cotTranslation/failed', message: 'Translation failed', details: {},
  })
  expect(b.translate).toHaveBeenCalledOnce()
})

it.each(['provider', 'targetLanguage'] as const)('rechecks accepted %s after activation before sending text', async (preference) => {
  const b = fixture(), activation = Promise.withResolvers<Awaited<ReturnType<typeof b.resolveAgent>>>()
  b.translate.mockRejectedValueOnce(inactive())
  b.resolveAgent.mockReturnValueOnce(activation.promise)
  const task = b.controller.translate(scoped, new AbortController().signal)
  await vi.waitFor(() => { expect(b.resolveAgent).toHaveBeenCalledOnce() })
  Object.assign(b.config, CotTranslationController.Config(preference === 'provider' ? { provider: 'google' } : { targetLanguage: 'ja' }))
  activation.resolve({ agent: {} as never })
  await expect(task).rejects.toMatchObject({ code: 'cotTranslation/failed' })
  expect(b.translate).toHaveBeenCalledOnce()
})

it.each(['success', 'failure'] as const)('cancels the caller promptly while shared activation later settles: %s', async (outcome) => {
  const b = fixture(), activation = Promise.withResolvers<Awaited<ReturnType<typeof b.resolveAgent>>>()
  const warning = vi.spyOn(b.ctx.logger, 'warn').mockImplementation(() => {})
  const lifetime = new AbortController(), reason = new Error('reader closed')
  b.translate.mockRejectedValueOnce(inactive())
  b.resolveAgent.mockReturnValueOnce(activation.promise)
  const task = b.controller.translate(scoped, lifetime.signal)
  await vi.waitFor(() => { expect(b.resolveAgent).toHaveBeenCalledOnce() })
  lifetime.abort(reason)
  await expect(task).rejects.toBe(reason)
  expect(b.translate).toHaveBeenCalledOnce()
  if (outcome === 'success') activation.resolve({ agent: {} as never })
  else activation.reject(new Error('private startup output'))
  await activation.promise.catch(() => {})
  if (outcome === 'failure') {
    await vi.waitFor(() => { expect(warning).toHaveBeenCalledExactlyOnceWith('Reasoning translation Session activation failed after cancellation') })
  } else expect(warning).not.toHaveBeenCalled()
  expect(b.translate).toHaveBeenCalledOnce()
})

it('preserves cancellation that arrives with the inactive result before starting activation', async () => {
  const b = fixture(), lifetime = new AbortController(), reason = new Error('reader closed')
  b.translate.mockImplementationOnce(async () => { lifetime.abort(reason); throw inactive() })
  await expect(b.controller.translate(scoped, lifetime.signal)).rejects.toBe(reason)
  expect(b.resolveAgent).not.toHaveBeenCalled()
})

it('does not dispatch after activation resolves at the same time as cancellation', async () => {
  const b = fixture(), lifetime = new AbortController(), reason = new Error('reader closed')
  b.translate.mockRejectedValueOnce(inactive())
  b.resolveAgent.mockImplementationOnce(async () => { lifetime.abort(reason); return { agent: {} as never } })
  await expect(b.controller.translate(scoped, lifetime.signal)).rejects.toBe(reason)
  expect(b.translate).toHaveBeenCalledOnce()
})

it.each([
  { accepted: 'bing' as const, requested: 'google' as const },
  { accepted: 'google' as const, requested: 'bing' as const },
  { accepted: 'bing' as const, requested: 'deepseek-account' as const },
  { accepted: 'bing' as const, requested: 'deepseek-official' as const },
  { accepted: 'deepseek-account' as const, requested: 'deepseek-official' as const },
  { accepted: 'deepseek-official' as const, requested: 'bing' as const },
])('rejects $requested when the accepted provider is $accepted before lookup or dispatch', async ({ accepted, requested }) => {
  const b = fixture({ provider: accepted })
  await expect(b.controller.translate({ text: 'private original', targetLanguage: 'ja', provider: requested }, new AbortController().signal))
    .rejects.toMatchObject({ code: 'cotTranslation/failed', message: 'Translation failed', details: {} })
  expect(b.resolve).not.toHaveBeenCalled()
  expect(b.translate).not.toHaveBeenCalled()
})

it('redacts provider error text and preserves cancellation before and during translation', async () => {
  const b = fixture(), request = { text: 'private original', targetLanguage: 'ja' }
  b.translate.mockRejectedValueOnce(new Error('private provider response'))
  await expect(b.controller.translate(request, new AbortController().signal)).rejects.toMatchObject({
    code: 'cotTranslation/failed', message: 'Translation failed', details: {},
  })
  const abort = new Error('cancelled')
  await expect(b.controller.translate(request, AbortSignal.abort(abort))).rejects.toBe(abort)
  const pending = Promise.withResolvers<string>(), lifetime = new AbortController()
  b.translate.mockImplementationOnce(() => pending.promise)
  const task = b.controller.translate(request, lifetime.signal)
  lifetime.abort(abort); pending.reject(new Error('provider aborted'))
  await expect(task).rejects.toBe(abort)
})

it('rejects a different explicit target before saved-result lookup or provider dispatch', async () => {
  const b = fixture({ targetLanguage: 'ja' })
  await expect(b.controller.translate({ text: 'private original', targetLanguage: 'zh' }, new AbortController().signal))
    .rejects.toMatchObject({ code: 'cotTranslation/failed', message: 'Translation failed', details: {} })
  expect(b.resolve).not.toHaveBeenCalled()
  expect(b.translate).not.toHaveBeenCalled()
})

it('validates preference codes while providing volatile Bing and automatic language defaults', () => {
  const defaults = CotTranslationController.Config({})
  expect(defaults.provider.get()).toBe('bing')
  expect(defaults.targetLanguage.get()).toBe('auto')
  expect(() => CotTranslationController.Config({ targetLanguage: 'invalid language' })).toThrow()
})

it('reports accepted Host preferences and uses them when a request omits its provider', async () => {
  const b = fixture({ provider: 'google', targetLanguage: 'ja' }), signal = new AbortController().signal
  expect(await b.controller.limits(signal)).toEqual({ maxTextChars: 32, maxReasoningChars: 65_536, maxFragments: 32,
    preferences: { provider: 'google', targetLanguage: 'ja' }, availableProviders: ['bing', 'google'] })
  expect(await b.controller.translate({ text: 'original', targetLanguage: 'ja' }, signal)).toBe('translated')
  expect(b.resolve).toHaveBeenCalledWith({ text: 'original', provider: 'google', targetLanguage: 'ja' })
  await expect(b.controller.limits(AbortSignal.abort(new Error('cancelled query')))).rejects.toThrow('cancelled query')
})

it.each(['deepseek-account', 'deepseek-official'] as const)('keeps accepted %s cache lookup available when new requests are ineligible', async (provider) => {
  const b = fixture({ provider }), signal = new AbortController().signal
  expect(await b.controller.limits(signal)).toEqual({ maxTextChars: 32, maxReasoningChars: 65_536, maxFragments: 32,
    preferences: { provider, targetLanguage: 'auto' }, availableProviders: ['bing', 'google'] })
  const request = { text: 'original', provider, targetLanguage: 'zh', sessionId: SessionId('existing-source') }
  expect(await b.controller.translate(request, signal)).toBe('translated')
  expect(b.resolve).toHaveBeenCalledWith(request)
  expect(b.translate).toHaveBeenCalledWith({ sourceLanguage: 'auto', ...request }, expect.any(AbortSignal), expect.any(Function))
  expect(b.availableProviders).toHaveBeenCalledOnce()
})

it('preserves cancellation after a held native route catalog settles', async () => {
  const b = fixture(), pending = Promise.withResolvers<readonly TranslationProvider[]>(), caller = new AbortController()
  b.availableProviders.mockImplementationOnce(() => pending.promise)
  const task = b.controller.limits(caller.signal), reason = new Error('catalog cancelled')
  caller.abort(reason)
  pending.resolve(['bing', 'google'])
  await expect(task).rejects.toBe(reason)
})

it('withdraws a held preferences query and drains its accepted route lookup before disposal', async () => {
  const b = fixture(), physical = Promise.withResolvers<readonly TranslationProvider[]>()
  const entered = Promise.withResolvers<AbortSignal>(), caller = new AbortController()
  b.availableProviders.mockImplementationOnce(async (effective) => {
    if (effective === undefined) throw new Error('Expected a cancellation signal')
    entered.resolve(effective)
    return physical.promise
  })
  const query = b.controller.limits(caller.signal)
  const settled = Promise.allSettled([query])
  const effective = await entered.promise
  const withdrawn = new Promise<void>((resolve) => { effective.addEventListener('abort', () => { resolve() }, { once: true }) })
  let retired = false
  const disposal = b.ctx.fiber.dispose().then(() => { retired = true })
  try {
    await Promise.race([withdrawn, disposal])
    expect(effective.aborted).toBe(true)
    expect(caller.signal.aborted).toBe(false)
    await expect(query).rejects.toBe(effective.reason)
    expect(retired).toBe(false)
    await expect(b.controller.limits(caller.signal)).rejects.toBe(effective.reason)
    expect(b.availableProviders).toHaveBeenCalledTimes(1)
  } finally {
    physical.resolve(['bing', 'google'])
    await settled
    await disposal
  }
  expect(retired).toBe(true)
})

it('shares bounded dispatch across Sessions and releases canceled waiting capacity', async () => {
  const b = fixture({ maxConcurrentTranslations: 1, maxReasoningChars: 12 })
  const held = Promise.withResolvers<string>()
  b.translate.mockImplementationOnce(() => held.promise)
  const signal = new AbortController().signal, second = new AbortController()
  const request = { text: 'first', sessionId: SessionId('one'), targetLanguage: 'zh' }
  const first = b.controller.translate(request, signal)
  const queued = b.controller.translate({ ...request, text: 'second', sessionId: SessionId('two') }, second.signal)
  try {
    await expect(b.controller.translate({ ...request, text: 'third' }, signal)).rejects.toMatchObject({
      code: 'cotTranslation/failed', message: 'Translation is busy',
    })
    expect(b.translate).toHaveBeenCalledTimes(1)
    const reason = new Error('closed second disclosure')
    const aborted = expect(queued).rejects.toBe(reason)
    second.abort(reason)
    await aborted
    const next = b.controller.translate({ ...request, text: 'next' }, signal)
    held.resolve('first')
    expect(await Promise.all([first, next])).toEqual(['first', 'translated'])
    await expect(b.controller.translate({ ...request, text: 'x'.repeat(13) }, signal)).rejects.toMatchObject({ code: 'cotTranslation/failed' })
    expect(b.translate).toHaveBeenCalledTimes(2)
  } finally { held.resolve('first'); second.abort(); await Promise.allSettled([first, queued]) }
})

it('retains admission after cancellation until shared Session activation finishes', async () => {
  const b = fixture({ maxConcurrentTranslations: 1 })
  const activation = Promise.withResolvers<Awaited<ReturnType<typeof b.resolveAgent>>>()
  const entered = Promise.withResolvers<undefined>()
  b.resolveAgent.mockImplementationOnce(() => { entered.resolve(undefined); return activation.promise })
  b.translate.mockRejectedValueOnce(new TranslationError('TRANSLATION_SESSION_INACTIVE', 'inactive'))
  const source = new AbortController(), signal = new AbortController().signal
  const request = { text: 'first', targetLanguage: 'zh', sessionId: SessionId('first') }
  const first = b.controller.translate(request, source.signal)
  try {
    await entered.promise
    const reason = new Error('reader closed'), cancelled = expect(first).rejects.toBe(reason)
    source.abort(reason); await cancelled
    const second = b.controller.translate({ ...request, text: 'second' }, signal)
    await expect(b.controller.translate({ ...request, text: 'overflow' }, signal)).rejects.toMatchObject({ code: 'cotTranslation/failed' })
    expect(b.translate).toHaveBeenCalledTimes(1)
    activation.resolve({ agent: {} as never })
    expect(await second).toBe('translated')
    expect(b.translate).toHaveBeenCalledTimes(2)
  } finally { activation.resolve({ agent: {} as never }); source.abort(); await Promise.allSettled([first]) }
})

it('unloads queued requests immediately and drains provider work that outlasts public cancellation', async () => {
  const b = fixture({ maxConcurrentTranslations: 1 }), physical = Promise.withResolvers<undefined>()
  const started = Promise.withResolvers<undefined>()
  b.translate.mockImplementationOnce(async (_spec, signal, retain) => {
    retain?.(physical.promise)
    started.resolve(undefined)
    return await new Promise<string>((_resolve, reject) => signal?.addEventListener('abort', () => { reject(new Error('provider canceled', { cause: signal.reason })) }, { once: true }))
  })
  const request = { text: 'held', targetLanguage: 'zh' }, signal = new AbortController().signal
  const first = b.controller.translate(request, signal)
  await started.promise
  const second = b.controller.translate({ ...request, text: 'queued' }, signal)
  const rejected = Promise.allSettled([first, second])
  let retired = false
  const disposal = b.ctx.fiber.dispose().then(() => { retired = true })
  try {
    expect((await rejected).map(x => x.status)).toEqual(['rejected', 'rejected'])
    expect(retired).toBe(false)
    expect(b.translate).toHaveBeenCalledTimes(1)
  } finally { physical.resolve(undefined); await disposal }
  expect(retired).toBe(true)
})
