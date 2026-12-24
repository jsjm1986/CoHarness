// @vitest-environment jsdom
/** The generated image in the conversation, and the image-model form, through the plugin's own registrations. */
import { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { ImageModelCatalog, ImageModelChoice } from '@deepseek-ai/dsh-image-generation/client'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentType } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply, inject } from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'
import { createShownCallsStore, turnImagesDefinition } from '../src/client/turn-images.ts'

afterEach(cleanup)

const t = makeTranslate(zh, commonZh)
const IMAGE = { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: 9, width: 800, height: 600, name: 'generated.png' }
const choice = (model: string, over: Partial<ImageModelChoice> = {}): ImageModelChoice =>
  ({ provider: 'mine', providerName: '我的中转站', model, modelName: model.toUpperCase(), acceptsReferences: true, ...over })

interface Registered {
  name: string
  id?: string
  key?: string
  inject: (...args: unknown[]) => Record<string, unknown>
  component: ComponentType<never>
}

/** Mount the plugin over recording services. */
async function boot(options: { catalog?: ImageModelCatalog | undefined; settings?: object; resolveImage?: () => Promise<string> } = {}) {
  const ctx = new Context()
  const registered: Registered[] = []
  const listeners = new Map<string, () => void>()
  const settings = createSnapshotStore<object>({ status: 'ready', writable: true, value: {}, write: { status: 'idle' }, ...options.settings })
  const scope = {
    getSnapshot: () => settings.getSnapshot(), subscribe: (listener: () => void) => settings.subscribe(listener),
    set: vi.fn(async () => {}), unset: vi.fn(async () => {}),
  }
  const answers = { catalog: options.catalog }
  const models = vi.fn(async () => answers.catalog === undefined ? { ok: false, error: { message: 'offline' } } : { ok: true, value: answers.catalog })
  const provide = (name: string, value: unknown) => { ctx.provide(name as never, value as never) }
  provide('slots', {
    inject: (_name: string, register: () => unknown) => register(),
    register: (entry: Omit<Registered, 'component'>, component: Registered['component']) => { registered.push({ ...entry, component }); return () => {} },
  })
  provide('locale', { bind: () => t, register: () => () => {} })
  provide('conversation', { resolveImage: vi.fn(options.resolveImage ?? (async () => 'blob:image')) })
  provide('conversationEvents', { register: vi.fn(() => () => {}) })
  const $on = (event: string, listener: () => void) => { listeners.set(event, listener); return () => {} }
  const remote = { imageGeneration: { models }, $forTarget: () => ({ $on }) }
  provide('remote', remote)
  provide('remote.imageGeneration', remote.imageGeneration)
  provide('settingsScope', { bind: () => scope })
  await ctx.plugin({ inject, apply: () => { apply(ctx) } })
  const entry = (name: string): Registered => registered.find(candidate => candidate.name === name)!
  const emit = async (event: string) => { await act(async () => { listeners.get(event)?.() }) }
  return { registered, entry, settings, scope, models, answers, emit }
}

/** Render one conversation entry with the store both entries share. */
function mountEntry(entry: Registered, store: ReturnType<ReturnType<typeof createShownCallsStore>['create']>, props: object) {
  const Component = entry.component as ComponentType<Record<string, unknown>>
  return render(<Component {...entry.inject('s1')} {...props} t={t} useStore={bindSnapshotSelector(store.store as never)} actions={store.actions} />)
}

const settled = (over: object = {}) => ({
  kind: 'tool-result', seq: 5, time: 2, callId: 'c1', call: { name: 'generate_image', argsRaw: '{"prompt":"红色风筝"}' }, isError: false,
  content: [{ type: 'text', text: 'Generated' }, { type: 'image', attachment: IMAGE }], meta: { model: 'Painter', path: '/work/kite.png' }, subCalls: [], ...over,
})

describe('generated image in the conversation', () => {
  it('shows progress, then the finished image with its model and saved file', async () => {
    const { entry } = await boot()
    const store = createShownCallsStore().create()
    const running = mountEntry(entry('tool.call.toolview'), store, { callId: 'c1', phase: 'start', block: { phase: 'start', argsRaw: '{"prompt":"红色风筝"}' } })
    expect(running.container.textContent).toContain(t('row.running'))
    expect(running.container.textContent).toContain('红色风筝')
    running.unmount()
    const done = mountEntry(entry('tool.call.toolview'), store, { callId: 'c1', phase: 'result', block: settled() })
    expect((await screen.findByRole('img')).getAttribute('src')).toBe('blob:image')
    expect(done.container.textContent).toContain('Painter')
    expect(done.container.textContent).toContain('/work/kite.png')
  })

  it('shows each image once: the reply takes it over and the row folds', async () => {
    const { entry } = await boot()
    const store = createShownCallsStore().create()
    const block = settled()
    mountEntry(entry('tool.call.toolview'), store, { callId: 'c1', phase: 'result', block })
    await screen.findByRole('img')
    const turn = { data: new Map([['generatedImages', { images: [{ callId: 'c1', seq: 5, attachment: IMAGE }] }]]) }
    mountEntry(entry('conversation.chat.turnTail'), store, { turn, seq: 9 })
    await screen.findByRole('img')
    expect(document.querySelectorAll('[data-generated-images] img')).toHaveLength(1)
    expect(document.querySelectorAll('[data-tool="generate_image"] img')).toHaveLength(0)
  })

  it('states why a call failed, and offers to load an image again', async () => {
    const resolveImage = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error('gone')).mockResolvedValue('blob:again')
    const { entry } = await boot({ resolveImage })
    const store = createShownCallsStore().create()
    const failed = mountEntry(entry('tool.call.toolview'), store, { callId: 'c1', phase: 'result', block: settled({ isError: true, content: [{ type: 'text', text: '余额不足' }] }) })
    expect(failed.container.querySelector('[data-state="failed"]')).not.toBeNull()
    expect(failed.container.textContent).toContain('余额不足')
    failed.unmount()
    mountEntry(entry('tool.call.toolview'), store, { callId: 'c1', phase: 'result', block: settled() })
    fireEvent.click(await screen.findByText(t('image.retry')))
    expect((await screen.findByRole('img')).getAttribute('src')).toBe('blob:again')
  })

  it('collects only successful images of its own tool', () => {
    const event = (type: string, data: object, seq: number) => ({ type, seq, data: { turn: 1, ...data } })
    const content = [{ type: 'image', attachment: IMAGE }]
    const result = (callId: string, isError = false) => event('tool/result', { message: { toolCallId: callId, isError, content } }, 4)
    const call = (callId: string, seq: number) => event('tool/call', { callId, name: 'generate_image' }, seq)
    let state = turnImagesDefinition.start({} as never, { event: event('turn/start', {}, 1) } as never, undefined as never)
    for (const next of [call('c1', 2), call('c2', 3), result('c1'), result('c2', true), result('other')]) {
      state = turnImagesDefinition.update({ state } as never, { event: next } as never)
    }
    expect(state).toMatchObject({ images: [{ callId: 'c1', attachment: IMAGE }] })
    // The engine rejects Turn data published under any other key than the definition's kind.
    expect(turnImagesDefinition.buildLocationData?.({ state } as never, 'turn', null))
      .toEqual({ kind: 'turn', turn: 1, key: turnImagesDefinition.kind, value: { images: state.images } })
  })
})

describe('image model settings', () => {
  async function form(options: Parameters<typeof boot>[0]) {
    const bench = await boot(options)
    const entry = bench.entry('settings.models.footer')
    const { hooks, ...actions } = entry.inject() as { hooks: Record<string, never> }
    const Component = entry.component as ComponentType<Record<string, unknown>>
    await act(async () => {
      render(<Component {...actions} t={t} useImageCatalog={bindSnapshotSelector(hooks['imageCatalog']!)} useImageSettings={bindSnapshotSelector(hooks['imageSettings']!)} />)
    })
    return bench
  }
  const control = (label: string) => screen.getByLabelText<HTMLSelectElement>(label)

  it('offers personal and company models together and stores the choice by its route', async () => {
    const company = choice('studio', { provider: 'org-a', providerName: '公司' })
    const { scope } = await form({ catalog: { models: [choice('painter'), company], current: choice('painter'), failures: [] } })
    expect([...control(t('settings.model')).options].map(option => option.textContent)).toEqual([
      t('settings.model.first', { model: 'PAINTER' }), 'PAINTER · 我的中转站', 'STUDIO · 公司',
    ])
    fireEvent.change(control(t('settings.model')), { target: { value: JSON.stringify(['org-a', 'studio']) } })
    expect(scope.set).toHaveBeenCalledWith('route', { provider: 'org-a', model: 'studio' })
    fireEvent.change(control(t('settings.model')), { target: { value: '' } })
    expect(scope.unset).toHaveBeenCalledWith('route')
  })

  it('stores a size when the field is left and returns quality to automatic', async () => {
    const { scope } = await form({ catalog: { models: [choice('painter')], current: choice('painter'), failures: [] }, settings: { value: { quality: 'high' } } })
    const size = control(t('settings.size'))
    fireEvent.change(size, { target: { value: '16:9 2K' } })
    expect(scope.set).not.toHaveBeenCalled()
    fireEvent.blur(size)
    expect(scope.set).toHaveBeenCalledWith('size', '16:9 2K')
    fireEvent.change(control(t('settings.quality')), { target: { value: 'auto' } })
    expect(scope.unset).toHaveBeenCalledWith('quality')
  })

  it('names a withdrawn choice instead of silently using another model', async () => {
    await form({ catalog: { models: [choice('painter')], current: null, failures: [] }, settings: { value: { route: { provider: 'org-a', model: 'studio' } } } })
    expect(screen.getByText(t('settings.model.unavailable'))).toBeTruthy()
    expect(control(t('settings.model')).selectedOptions[0]?.textContent).toBe(t('settings.model.missing', { model: 'studio' }))
  })

  it('explains an empty list, retries a failed read, and follows Host changes', async () => {
    const { answers, emit } = await form({ catalog: undefined })
    answers.catalog = { models: [], current: null, failures: [] }
    await act(async () => { fireEvent.click(screen.getByText(t('settings.retry'))) })
    expect(screen.getByText(t('settings.model.empty'))).toBeTruthy()
    answers.catalog = { models: [choice('painter', { acceptsReferences: false })], current: choice('painter', { acceptsReferences: false }), failures: ['备用'] }
    await emit('credentials/reference-updated')
    expect(screen.getByText(t('settings.model.noReferences'))).toBeTruthy()
    expect(screen.getByText(t('settings.failures', { names: '备用' }))).toBeTruthy()
  })

  it('is read-only without write permission and absent while the plugin is off', async () => {
    await form({ catalog: { models: [choice('painter')], current: choice('painter'), failures: [] }, settings: { writable: false } })
    expect(control(t('settings.model')).disabled).toBe(true)
    expect(screen.getByText(t('settings.readOnly'))).toBeTruthy()
    cleanup()
    await form({ settings: { status: 'unavailable', value: undefined } })
    expect(document.body.textContent).toBe('')
  })

  it('names the Host row on the Plugins page so its switch appears there', async () => {
    const { entry } = await boot()
    expect(entry('plugins.item').id).toBe('image-generation')
  })
})
