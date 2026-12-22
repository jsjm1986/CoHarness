// @vitest-environment jsdom
// apply wiring: the conversation service provided, the chat view registered
// as the first 'conversation.view' ring entry declaring the whole-Tool seat,
// the slot registrations land against a root entry's children declarations
// (the AppFrame role), and the shared store handle rides all strict session
// entries. Tool composition belongs to ui-tool and its machinery spec.

import { describe, expect, it, vi } from 'vitest'
import { SlotTestRuntime, usePinnedBrowserLanguages, stubSettingsScope, stubDeveloperTools } from '@deepseek-ai/dsh-client-test-runtime'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-conversation/client'

// The service reads its initial locale from the browser; these specs assert
// the shipped Chinese copy, so they state the browser they assume.
usePinnedBrowserLanguages('zh-CN')

const ROOT = 'root-1' as SessionId
const CHILD = 'child-1' as SessionId

/** ui-sidebar-right's tab-type registry with no tab type registered; the row's inject gate only needs the object. */
function sidebarRightTabsFake() {
  return { get: () => undefined, subscribe: () => () => {}, register: () => () => {} }
}

async function bench(withBrowserRegistry = true) {
  const runtime = await SlotTestRuntime.create()
  runtime.provide('connection', {
    api: { settings: {} }, isLoopback: false,
    hostDescription: { getSnapshot: () => undefined, subscribe: () => () => {} },
  })
  // The plugin injects both; these specs exercise no settings path.
  runtime.provide('remote', { $on: () => () => {} })
  runtime.provide('remote.permissionPresets', { catalog: () => Promise.resolve({ ok: true, value: [] }) })
  runtime.provide('settingsScope', { bind: () => stubSettingsScope().scope, developerTools: stubDeveloperTools().preference } as never)
  await runtime.sessions.add({ id: ROOT, summary: { title: 'R', displayTitle: 'R' } }, { current: false })
  await runtime.sessions.add(
    { id: CHILD, summary: { title: 'C', displayTitle: 'C', parentId: ROOT } }, { current: false })
  runtime.provide('layout', { openDetails: vi.fn(), closeDetails: vi.fn() })
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.provide('locale', locale)
  runtime.slots.installLocale(locale)

  // Declared by ui-layout's root entry in production; the test root declares
  // them here so the contributions land.
  await runtime.root.declare({
    'main': { kind: 'keyed', scope: 'root' },
    'details': { kind: 'single', scope: 'session' },
    'settings.general.item': { kind: 'list', scope: 'root' },
  }, (_p: { renderSlot?: unknown }) => null)

  // The product composition always carries ui-sidebar-right; the link-opening
  // row's inject gate only needs the registry, not a 'browser' tab type.
  if (withBrowserRegistry) runtime.provide('sidebarRightTabs', sidebarRightTabsFake())

  const feature = await runtime.mount({ inject: [...inject], apply })
  return { runtime, feature, slots: runtime.slots }
}

/** First stored entry for a key (inject/store live directly on StoredEntry). */
function renderEntryOf(slots: Awaited<ReturnType<typeof bench>>['slots'], key: 'main' | 'conversation.session' | 'conversation.session.header' | 'conversation.view' | 'details') {
  return slots.entries(key)[0] as undefined | { inject?: unknown; store?: unknown }
}

describe('apply wiring', () => {
  it('provides the conversation service', async () => {
    const b = await bench()
    expect(b.runtime.ctx.get('conversation')).toBeDefined()
    await b.runtime.dispose()
  })

  it('registers the chat view and its keyed business-node seat', async () => {
    const b = await bench()
    const entries = b.slots.entries('conversation.view')
    expect(entries.map(e => e.options.id)).toEqual(['chat'])
    // Label is a locale thunk resolving through the zh dictionary.
    expect(resolveSlotLabel(entries[0]?.options.label)).toBe('对话')
    expect(entries[0]?.options.order).toBe(0)
    // Declaring is claiming: the chat entry's registration put the hole on
    // the ledger with the contract's kind/scope.
    const nodeSlot = b.slots.spec('conversation.chat.node')
    expect(nodeSlot).toMatchObject({ kind: 'keyed', scope: 'session' })
    expect(nodeSlot?.inject?.hooks?.turnData).toBeTypeOf('function')
    await b.runtime.dispose()
  })

  it('occupies the slots + the ring; session entries share one store handle', async () => {
    const b = await bench()
    const conversation = renderEntryOf(b.slots, 'main')
    const conversationSession = renderEntryOf(b.slots, 'conversation.session')
    const conversationHeader = renderEntryOf(b.slots, 'conversation.session.header')
    const chatView = renderEntryOf(b.slots, 'conversation.view')
    const details = renderEntryOf(b.slots, 'details')
    expect(conversation?.inject).toBeTypeOf('function')
    expect(chatView?.inject).toBeTypeOf('function')
    expect(details?.inject).toBeTypeOf('function')
    // Conversation entries share draft state; resource details receive their exact call from the tab owner.
    expect(conversationSession?.store).toBeDefined()
    expect(conversationHeader?.store).toBe(conversationSession?.store)
    expect(details?.store).toBeUndefined()
    expect(chatView?.store).toBe(conversationSession?.store)
    // The preset picker follows the Runtime of an already-bound blank Session.
    expect(b.slots.spec('conversation.hero.brand.mark')).toEqual({ kind: 'single', scope: 'root' })
    expect(b.slots.spec('conversation.hero.workspace')).toEqual({ kind: 'single', scope: 'root' })
    expect(b.slots.spec('conversation.hero.agentPreset')).toEqual({ kind: 'single', scope: 'session-maybe' })
    // The conversation body is a session-maybe Factory: its strict-session
    // `views` local position defaults to the conversation.session entry.
    expect(b.slots.snapshot('factory:conversation.content')).toMatchObject([{
      type: 'factory', name: 'conversation.content', scope: 'session-maybe',
    }])
    expect(b.slots.entries('settings.general.item').map(entry => entry.options.id)).toEqual([
      'transcript-view', 'collapse-timing', 'link-opening', 'composer-enter', 'conversation-display', 'performance-usage',
    ])
    await b.runtime.dispose()
  })

  it('keeps the chat view live while the optional tab registry appears and leaves', async () => {
    const b = await bench(false)
    const linkOpening = () => b.slots.entries('settings.general.item').some(row => row.options.id === 'link-opening')
    expect(linkOpening()).toBe(false)
    expect(b.slots.entries('conversation.view')).toHaveLength(1)
    const registry = await b.runtime.mount({
      inject: ['conversationViewport'],
      apply(ctx) { ctx.provide('sidebarRightTabs', sidebarRightTabsFake()) },
    })
    await vi.waitFor(() => { expect(linkOpening()).toBe(true) })
    await registry.dispose()
    expect(linkOpening()).toBe(false)
    expect(b.slots.entries('conversation.view')).toHaveLength(1)
    // Remount a viewport-dependent provider and dispose the whole runtime to prove teardown does not deadlock.
    await b.runtime.mount({
      inject: ['conversationViewport'],
      apply(ctx) { ctx.provide('sidebarRightTabs', sidebarRightTabsFake()) },
    })
    await vi.waitFor(() => { expect(linkOpening()).toBe(true) })
    await b.runtime.dispose()
  })

  it('leaves per-Tool rows to the ui-tool plugin', async () => {
    const b = await bench()
    // The actual toolview declaration activates every registrant. The
    // file-mutation registrant claims both write and edit for the diff card; the
    // one search row registers under both grep and glob; the web rows register
    // one component under both web tool names.
    expect(b.slots.entries('conversation.chat.node').map(entry => entry.options.key)).not.toContain('tool-call')
    // Stats stick with the composer (not inside ChatView).
    expect(b.slots.entries('conversation.composer.dock').map(e => e.options.id)).toEqual(['stats'])
    await b.runtime.dispose()
  })

  it('releases Session-local stores while other Sessions continue using their own projections', async () => {
    const { runtime } = await bench()
    try {
      const conversation = runtime.ctx.get('conversation') as import('../src/client/service.ts').ConversationController
      const viewport = runtime.ctx.get('conversationViewport')!
      conversation.input.for(runtime.sessions.scope(ROOT)!)
      conversation.input.for(runtime.sessions.scope(CHILD)!)
      const oldBlock = conversation.blocks.storeFor(ROOT)
      const oldDocuments = conversation.documentStore(ROOT)
      const oldReveal = viewport.revealTarget(ROOT)
      const otherDocuments = conversation.documentStore(CHILD)
      await runtime.sessions.remove(ROOT)
      expect(conversation.blocks.storeFor(ROOT)).not.toBe(oldBlock)
      expect(conversation.documentStore(ROOT)).not.toBe(oldDocuments)
      expect(viewport.revealTarget(ROOT)).not.toBe(oldReveal)
      expect(conversation.documentStore(CHILD)).toBe(otherDocuments)
    } finally { await runtime.dispose() }
  })

  it('awaits the viewport consumer before releasing staged windows', async () => {
    const b = await bench()
    const viewport = b.runtime.ctx.get('conversationViewport')!
    const dispose = vi.spyOn(viewport as import('../src/client/viewport.ts').ConversationViewportController, 'dispose')
    const started = Promise.withResolvers<undefined>()
    const released = Promise.withResolvers<undefined>()
    const consumer = b.runtime.ctx.inject(['conversationViewport'], inner => inner.effect(() => async () => {
      started.resolve(undefined)
      await released.promise
    }))
    await consumer.await()
    const closing = b.feature.dispose()
    try {
      await started.promise
      expect(dispose).not.toHaveBeenCalled()
    } finally { released.resolve(undefined); await closing; await b.runtime.dispose() }
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('plugin fiber disposal collects every registration (unload cascade, ring and hole included)', async () => {
    const b = await bench()
    await b.feature.dispose()
    expect(b.slots.entries('main')).toHaveLength(0)
    // The declared ring collapses with its declaring entry, and the chat
    // entry's keyed hole (with the sample's registration) collapses with it.
    expect(b.slots.entries('conversation.view')).toHaveLength(0)
    expect(b.slots.entries('conversation.chat.node')).toHaveLength(0)
    expect(b.slots.spec('conversation.chat.node')).toBeUndefined()
    expect(b.slots.entries('details')).toHaveLength(0)
    expect(b.slots.entries('settings.general.item')).toHaveLength(0)
    expect(b.runtime.ctx.get('conversation')).toBeUndefined()
    await b.runtime.dispose()
  })
})
