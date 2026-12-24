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
import { apply as applyHost } from '../src/index.ts'
import { apply, inject } from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'
import { ImageCatalogController } from '../src/client/model-catalog.ts'
import { createShownCallsStore, turnImagesDefinition } from '../src/client/turn-images.ts'

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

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
async function boot(options: {
  catalog?: ImageModelCatalog | undefined
  settings?: object
  resolveImage?: () => Promise<string>
  saveDialog?: { open: (source: object) => void }
} = {}) {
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
  if (options.saveDialog !== undefined) provide('userDocSave', options.saveDialog)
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
    const failed = mountEntry(entry('tool.call.toolview'), store, { callId: 'c1', phase: 'result', block: settled({ isError: true, content: [{ type: 'image', attachment: IMAGE }, { type: 'text', text: '余额不足' }] }) })
    expect(failed.container.querySelector('[data-state="failed"]')).not.toBeNull()
    expect(failed.container.textContent).toContain('余额不足')
    expect(failed.container.querySelector('img')).toBeNull()
    failed.unmount()
    mountEntry(entry('tool.call.toolview'), store, { callId: 'c1', phase: 'result', block: settled() })
    fireEvent.click(await screen.findByText(t('image.retry')))
    expect((await screen.findByRole('img')).getAttribute('src')).toBe('blob:again')
    // Without a document library the preview offers the download alone.
    fireEvent.click(screen.getByRole('button', { name: `${t('image.open')}: generated.png` }))
    expect(screen.getByRole('button', { name: t('image.download') })).toBeTruthy()
    expect(screen.queryByRole('button', { name: t('image.saveToDocuments') })).toBeNull()
  })

  it('has no image while the arguments are still being written', async () => {
    const { entry } = await boot()
    const { container } = mountEntry(entry('tool.call.toolview'), createShownCallsStore().create(), { callId: 'c1', phase: 'preparing', block: { phase: 'preparing', argsRaw: '' } })
    expect(container.querySelector('[data-state="preparing"]')?.textContent).toContain(t('row.title'))
  })

  it.each([
    ['cut off', { name: 'generate_image', argsRaw: '{"prompt":"红' }],
    ['of another type', { name: 'generate_image', argsRaw: '{"prompt":1}' }],
    ['missing', undefined],
  ])('shows a stopped call whose arguments are %s', async (_case, call) => {
    const { entry } = await boot()
    const { container } = mountEntry(entry('tool.call.toolview'), createShownCallsStore().create(), {
      callId: 'c1', phase: 'result', block: settled({ call, isError: true, error: { code: 'interrupted' }, content: [], meta: null }),
    })
    expect(container.querySelector('[data-state="stopped"]')?.textContent).toContain(t('row.stopped'))
    expect(container.querySelector('[title]')?.getAttribute('title') ?? '').toBe('')
    expect(container.querySelector('img')).toBeNull()
  })

  it('folds and opens a finished image, and says when its file was not saved', async () => {
    const { entry } = await boot()
    mountEntry(entry('tool.call.toolview'), createShownCallsStore().create(), { callId: 'c1', phase: 'result', block: settled({ meta: { saveError: '磁盘已满' } }) })
    await screen.findByRole('img')
    expect(screen.getByText(t('row.saveFailed', { message: '磁盘已满' }))).toBeTruthy()
    const toggle = () => document.querySelector('[data-tool="generate_image"] [aria-expanded]')!
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(toggle())
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle())
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
  })

  it('previews an image at full size, downloads it, and saves it to the document library', async () => {
    const saveDialog = { open: vi.fn() }
    const { entry } = await boot({ saveDialog })
    const { name: _name, ...unnamed } = IMAGE
    const block = settled({ content: [{ type: 'image', attachment: { ...unnamed, mediaType: 'image/jpeg' } }] })
    mountEntry(entry('tool.call.toolview'), createShownCallsStore().create(), { callId: 'c1', phase: 'result', block })
    fireEvent.click(await screen.findByRole('button', { name: `${t('image.open')}: ${t('image.name')}` }))
    const fileName = `${t('image.name')}.jpg`
    fireEvent.click(screen.getByRole('button', { name: t('image.saveToDocuments') }))
    expect(saveDialog.open).toHaveBeenCalledExactlyOnceWith({ kind: 'url', url: 'blob:image', fileName, mediaType: 'image/jpeg' })

    const saved = Promise.withResolvers<string>()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('image'))
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:download', revokeObjectURL: () => {} }))
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { saved.resolve(this.download) })
    fireEvent.click(screen.getByRole('button', { name: t('image.download') }))
    expect(await saved.promise).toBe(fileName)
    expect(fetch).toHaveBeenCalledWith('blob:image')

    fireEvent.click(screen.getByRole('button', { name: t('image.close') }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each(['resolves', 'rejects'] as const)('ignores a load that %s after the image left the screen', async (outcome) => {
    const load = Promise.withResolvers<string>()
    const { entry } = await boot({ resolveImage: () => load.promise })
    const { container, unmount } = mountEntry(entry('tool.call.toolview'), createShownCallsStore().create(), { callId: 'c1', phase: 'result', block: settled() })
    expect(container.querySelector('[data-state="loading"]')).not.toBeNull()
    unmount()
    if (outcome === 'resolves') load.resolve('blob:late')
    else load.reject(new Error('late'))
    await load.promise.catch(() => {})
    expect(document.querySelector('img, [data-state="failed"]')).toBeNull()
  })

  it('shows a reply only the images made before it, and nothing without any', async () => {
    const { entry } = await boot()
    const store = createShownCallsStore().create()
    const tail = (images: object[] | undefined) => mountEntry(entry('conversation.chat.turnTail'), store, {
      turn: { data: new Map(images === undefined ? [] : [['generatedImages', { images }]]) }, seq: 9,
    })
    expect(tail(undefined).container.innerHTML).toBe('')
    const later = { callId: 'c3', seq: 12, attachment: IMAGE }
    expect(tail([later]).container.innerHTML).toBe('')
    const { container } = tail([{ callId: 'c1', seq: 5, attachment: IMAGE }, { callId: 'c2', seq: 6, attachment: IMAGE }, later])
    expect(await screen.findAllByRole('img')).toHaveLength(2)
    expect(container.querySelector('[data-several]')).not.toBeNull()
  })

  it('follows only the events of one Turn that can carry its images', () => {
    const match = (type: string, data: object, over: object = {}) => turnImagesDefinition.match({ type, seq: 2, surfaceOp: 'append', data: { turn: 1, ...data }, ...over } as never)
    expect(match('turn/start', {})).toEqual({ id: '1', role: 'start' })
    expect(match('tool/call', { name: 'generate_image' })).toEqual({ id: '1', role: 'update' })
    expect(match('tool/call', { name: 'bash' })).toBeNull()
    expect(match('tool/result', {})).toEqual({ id: '1', role: 'update' })
    expect(match('turn/end', {})).toBeNull()
  })

  it('keeps published Turn data until another image arrives', () => {
    const update = (state: object, type: string, data: object) =>
      turnImagesDefinition.update({ state } as never, { event: { type, seq: 4, data } } as never)
    const state = { turn: 1, calls: new Set(['c1']), images: [] }
    expect(() => turnImagesDefinition.start({} as never, { event: { type: 'turn/end', data: {} } } as never, undefined as never)).toThrow('requires turn/start')
    expect(update(state, 'turn/end', {})).toBe(state)
    expect(update(state, 'tool/result', { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'no image' }] } })).toBe(state)
    const build = (current: object | undefined, scope: string, previous: object | null) =>
      turnImagesDefinition.buildLocationData?.({ state: current } as never, scope as never, previous as never)
    const published = build(state, 'turn', null)!
    expect(build(state, 'turn', published)).toBe(published)
    expect(build({ ...state, images: [] }, 'turn', published)).not.toBe(published)
    expect(build({ ...state, turn: 2 }, 'turn', published)).toMatchObject({ turn: 2 })
    expect(build(undefined, 'turn', null)).toBeNull()
    expect(build(state, 'step', null)).toBeNull()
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

  it('stores a size on Enter, ignores one that did not change, and clears an emptied one', async () => {
    const { scope } = await form({ catalog: { models: [choice('painter')], current: choice('painter'), failures: [] }, settings: { value: { size: '1:1' } } })
    const size = control(t('settings.size'))
    fireEvent.blur(size)
    fireEvent.change(size, { target: { value: ' 1:1 ' } })
    fireEvent.keyDown(size, { key: 'Enter' })
    expect(scope.set).not.toHaveBeenCalled()
    fireEvent.change(size, { target: { value: '3:2' } })
    fireEvent.keyDown(size, { key: 'a' })
    fireEvent.keyDown(size, { key: 'Enter', isComposing: true })
    expect(scope.set).not.toHaveBeenCalled()
    fireEvent.keyDown(size, { key: 'Enter' })
    expect(scope.set).toHaveBeenCalledExactlyOnceWith('size', '3:2')
    fireEvent.change(size, { target: { value: '' } })
    fireEvent.keyDown(size, { key: 'Enter' })
    expect(scope.unset).toHaveBeenCalledExactlyOnceWith('size')
    fireEvent.change(control(t('settings.quality')), { target: { value: 'low' } })
    expect(scope.set).toHaveBeenCalledWith('quality', 'low')
  })

  it('stores a first size and reports a change that was not saved', async () => {
    const { scope, settings } = await form({ catalog: { models: [choice('painter')], current: choice('painter'), failures: [] } })
    fireEvent.change(control(t('settings.size')), { target: { value: ' ' } })
    fireEvent.blur(control(t('settings.size')))
    expect(scope.set).not.toHaveBeenCalled()
    await act(async () => { settings.set({ status: 'ready', writable: true, value: {}, write: { status: 'error' } }) })
    expect(screen.getByRole('alert').textContent).toBe(t('settings.writeFailed'))
  })

  it('keeps the answer of the newest read and reads nothing while no form is open', async () => {
    const older = Promise.withResolvers<ImageModelCatalog | undefined>()
    const newest: ImageModelCatalog = { models: [choice('new')], current: null, failures: [] }
    const read = vi.fn<() => Promise<ImageModelCatalog | undefined>>().mockReturnValueOnce(older.promise).mockResolvedValue(newest)
    const catalog = new ImageCatalogController(read)
    catalog.invalidate()
    expect(read).not.toHaveBeenCalled()
    const first = catalog.load()
    await catalog.load()
    older.resolve(undefined)
    await first
    expect(catalog.state.getSnapshot()).toEqual({ status: 'ready', catalog: newest })
  })

  it('has one summary line and the same form on the Plugins page', async () => {
    applyHost()
    const { entry, settings } = await boot({ catalog: { models: [choice('painter')], current: null, failures: [] } })
    const { component, inject: face, ...registration } = entry('plugins.item')
    expect((registration as unknown as { label: () => string }).label()).toBe(t('settings.title'))
    const { hooks, ...actions } = face() as { hooks: Record<string, never> }
    const Component = component as ComponentType<Record<string, unknown>>
    const props = { ...actions, t, useImageCatalog: bindSnapshotSelector(hooks['imageCatalog']!), useImageSettings: bindSnapshotSelector(hooks['imageSettings']!) }
    const view = render(<Component {...props} view="summary" />)
    expect(view.container.textContent).toBe(t('settings.summary'))
    await act(async () => { view.rerender(<Component {...props} view="detail" />) })
    expect(control(t('settings.model'))).toBeTruthy()
    await act(async () => { settings.set({ status: 'unavailable', writable: false, value: undefined, write: { status: 'idle' } }) })
    expect(view.container.innerHTML).toBe('')
  })

  it('names the Host row on the Plugins page so its switch appears there', async () => {
    const { entry } = await boot()
    expect(entry('plugins.item').id).toBe('image-generation')
  })
})
