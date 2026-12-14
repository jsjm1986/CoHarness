// @vitest-environment jsdom
// apply inject factories exercised end to end against the terminal thin
// API: the strict session API (views triple, draft mirror), the
// provide-channel input face (machine-sink submit choreography incl.
// transactional clear + failure retention), the resident API (history-first
// selectWorkspace and confirmed draft discard), the composer-bar stop face, openDetails = select action +
// layout orchestration, and the closeDetails details API. Complements
// chat-apply.spec.tsx (registration) and selection-survival.spec.tsx (store
// axis). History opening is NOT an inject concern — the runtime sessions
// service opens on watch (sessions-service.spec.ts owns that behavior).
//
// The inject APIs are read off the ledger entries deliberately (typed at
// this spec's own contract): these cases pin factory choreography the UI
// guards would mask. Rendering-path acceptance lives in
// chat-toolview-slot.spec.tsx.

import { describe, expect, it, vi } from 'vitest'
import { SlotTestRuntime, usePinnedBrowserLanguages, stubSettingsScope, stubDeveloperTools } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionBehaviorOverrides } from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { ISession, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { ProjectUiPolicyRuntime } from '@deepseek-ai/dsh-client-runtime/client'
import { apply, inject } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {
  ChatViewInjected, ComposerBarInjected, ConversationInjected, ConversationSessionHeaderInjected,
  ConversationSessionInjected, DetailsInjected,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ConversationController } from '../src/client/service.ts'
import type { createChatStore } from '../src/client/stores.ts'
import type { DraftSnapshot, InputActions, InputState } from '../src/client/input/contract.ts'

// The service reads its initial locale from the browser; these specs assert
// the shipped Chinese copy, so they state the browser they assume.
usePinnedBrowserLanguages('zh-CN')

const ROOT = 'root-1' as SessionId

type ChatInstance = ReturnType<ReturnType<typeof createChatStore>['create']>
type ChatActions = ChatInstance['actions']

/** ISession verb mocks, typed against the production face (['prompt'] etc. keep vitest mock ergonomics). */
function sessionFakeFor() {
  return {
    open: vi.fn(() => Promise.resolve()),
    loadOlder: vi.fn<ISession['loadOlder']>(() => Promise.resolve()),
    prompt: vi.fn<ISession['prompt']>(() => Promise.resolve({ ok: true, value: { accepted: true } })),
    cancel: vi.fn<ISession['cancel']>(() => Promise.resolve({ ok: true, value: { accepted: true } })),
  } satisfies SessionBehaviorOverrides
}

async function bench(desktop = false, developerTools = stubDeveloperTools()) {
  const runtime = await SlotTestRuntime.create()
  runtime.provide('connection', {
    api: { settings: {} }, isLoopback: desktop,
    hostDescription: {
      getSnapshot: () => desktop ? { canOpenPath: true, executionAuthorityRequired: false } : undefined,
      subscribe: () => () => {},
    },
  })
  // The plugin injects both; these specs exercise no settings path.
  runtime.provide('remote', { $on: () => () => {} })
  runtime.provide('remote.permissionPresets', { catalog: () => Promise.resolve({ ok: true, value: [] }) })
  const settingsScopeStub = stubSettingsScope()
  runtime.provide('settingsScope', { bind: () => settingsScopeStub.scope, developerTools: developerTools.preference } as never)
  const sessionFake = sessionFakeFor()
  await runtime.sessions.add({
    id: ROOT,
    summary: { title: 'R', displayTitle: 'R', cwd: '/proj' },
    session: sessionFake,
  })
  const layoutFake = { openDetails: vi.fn(), closeDetails: vi.fn() }
  runtime.provide('layout', layoutFake)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.provide('locale', locale)
  runtime.slots.installLocale(locale)

  // The AppFrame role: the conversation-package slots must be declared by a
  // live entry before apply can contribute into them.
  await runtime.root.declare({
    'main': { kind: 'keyed', scope: 'root' },
    'details': { kind: 'single', scope: 'session' },
  }, (_p: { renderSlot?: unknown }) => null)

  const feature = await runtime.mount({ inject: [...inject], apply })

  // The host face (store resolution) exists only inside the installed
  // renderer, so materialize it the way the shell does.
  runtime.renderRoot()
  const entryOf = (key: 'main' | 'conversation.session' | 'conversation.session.header' | 'conversation.composer.bar' | 'conversation.view' | 'details') =>
    runtime.slots.entries(key)[0]!
  /** Resolve store instance + call the inject the way the outlet would. */
  const conversationApi = (id: SessionId) => {
    const entry = entryOf('conversation.session')
    const instance = runtime.storeOf('conversation.session', id) as ChatInstance
    const injected = (entry.inject as unknown as (sessionId: SessionId, actions: ChatActions) => ConversationSessionInjected)(
      id, instance.actions)
    return { instance, injected }
  }
  const conversationHeaderApi = (id: SessionId) => {
    const entry = entryOf('conversation.session.header')
    const instance = runtime.storeOf('conversation.session.header', id) as ChatInstance
    const injected = (entry.inject as unknown as (sessionId: SessionId, actions: ChatActions) => ConversationSessionHeaderInjected)(
      id, instance.actions)
    return { instance, injected }
  }
  const residentApi = (id: SessionId | undefined) => {
    const definition = runtime.factoryOf('conversation.content')
    return (definition.inject as unknown as (sessionId: SessionId | undefined) => ConversationInjected)(id)
  }
  const composerApi = (id: SessionId | undefined) => {
    const entry = entryOf('conversation.composer.bar')
    return (entry.inject as unknown as (sessionId: SessionId | undefined) => ComposerBarInjected)(id)
  }
  /** Same resolution for the chat entry riding the view ring. */
  const chatViewApi = (id: SessionId) => {
    const entry = entryOf('conversation.view')
    const instance = runtime.storeOf('conversation.view', id) as ChatInstance
    const injected = (entry.inject as unknown as (sessionId: SessionId, actions: ChatActions) => ChatViewInjected)(
      id, instance.actions)
    return { instance, injected }
  }
  /** Materialize the input provide contribution the way the runtime does. */
  const inputApi = (id: SessionId) => {
    const info = runtime.sessions.provideInfo(id)!
    const state = info.hooks['input'] as {
      getSnapshot: () => InputState
      subscribe: (fn: () => void) => () => void
    }
    const actions = info.props['inputActions'] as InputActions
    return { state, actions }
  }
  return {
    runtime, feature, slots: runtime.slots, entryOf,
    conversationApi, conversationHeaderApi, residentApi, composerApi, chatViewApi, inputApi,
    sessionFake, layoutFake, settingsScopeStub,
  }
}

describe('conversation slot inject API', () => {
  it('assembles the thin API side-effect-free', async () => {
    const b = await bench()
    const { injected } = b.conversationApi(ROOT)
    // Assembly has no session side effects: opening the event window belongs
    // to the runtime watch path, not the inject factory.
    expect(b.sessionFake.open).not.toHaveBeenCalled()
    expect(injected.views.list().map(v => v.id)).toEqual(['chat'])

    const chatView = b.chatViewApi(ROOT)
    chatView.injected.loadOlder()
    expect(b.sessionFake.loadOlder).toHaveBeenCalledTimes(1)
    chatView.injected.forkAt(17)
    await vi.waitFor(() => {
      expect(b.runtime.sessions.calls).toContainEqual({ method: 'open', args: [ROOT] })
    })
    const onRenameFailure: unknown = expect.any(Function)
    expect(b.runtime.sessions.calls).toContainEqual({
      method: 'fork', args: [{ sessionId: ROOT, atSeq: 17, increaseTitle: true, onRenameFailure }],
    })
    await b.runtime.dispose()
  })

  it('opens a published fork with a title warning after the rename fails', async () => {
    const b = await bench()
    try {
      const notices = b.composerApi(ROOT).hooks.notices
      const create = vi.spyOn(b.runtime.ctx.sessions, 'fork').mockImplementationOnce(async (opts) => {
        if (!opts.onRenameFailure) throw new Error('title unavailable')
        opts.onRenameFailure('Roadmap (1)')
        return ROOT
      })
      b.chatViewApi(ROOT).injected.forkAt(17)
      await vi.waitFor(() => { expect(notices.getSnapshot()).toMatchObject({ text: '已创建分支，但未能设置标题。请在会话列表中重命名。' }) })
      expect(b.runtime.sessions.calls).toContainEqual({ method: 'open', args: [ROOT] })
      expect(create).toHaveBeenCalledOnce()
    } finally { await b.runtime.dispose() }
  })


  it('reports an unconfirmed branch in the source composer without opening another conversation', async () => {
    const b = await bench()
    try {
      const notices = b.composerApi(ROOT).hooks.notices
      const fork = vi.spyOn(b.runtime.ctx.sessions, 'fork').mockRejectedValueOnce(new Error('write failed'))
      b.chatViewApi(ROOT).injected.forkAt(17)
      await vi.waitFor(() => {
        expect(notices.getSnapshot()).toMatchObject({ level: 'error', text: '无法确认分支是否已创建，请先检查对话列表' })
      })
      expect(fork).toHaveBeenCalledOnce()
      expect(b.runtime.sessions.calls.some(call => call.method === 'open')).toBe(false)
    } finally { await b.runtime.dispose() }
  })

  it('drops a branch failure after the user starts another navigation', async () => {
    const b = await bench()
    try {
      const notices = b.composerApi(ROOT).hooks.notices
      const save = Promise.withResolvers<SessionId>()
      vi.spyOn(b.runtime.ctx.sessions, 'fork').mockReturnValueOnce(save.promise)
      b.chatViewApi(ROOT).injected.forkAt(17)
      b.runtime.ctx.sessions.beginNavigation()
      save.reject(new Error('rename failed'))
      await expect(save.promise).rejects.toThrow('rename failed')
      expect(notices.getSnapshot()).toBeNull()
    } finally { await b.runtime.dispose() }
  })

  it('binds the live scope policy into the pane hooks while the service is present', async () => {
    const b = await bench()
    // The absent service binds the static personal placeholder; a provided
    // runtime publishes through the same face (the steward marker the pane
    // reads for the composer hint).
    const absent = b.residentApi(ROOT)
    expect(absent.hooks.projectPolicy.getSnapshot().scope).toBe('personal')
    const policy = new ProjectUiPolicyRuntime()
    b.runtime.provide('projectUiPolicy', policy)
    const live = b.residentApi(ROOT)
    policy.set('project', 'follow-user', { projectId: 7, steward: true })
    expect(live.hooks.projectPolicy.getSnapshot().steward).toBe(true)
    await b.runtime.dispose()
  })

  it('the provide-channel input face submits through the machine sink: trim, transactional clear, failure retains the draft', async () => {
    const b = await bench()
    const { injected } = b.conversationApi(ROOT)
    const { state, actions } = b.inputApi(ROOT)
    // Whitespace-only: the machine treats it as empty — no prompt, draft kept.
    actions.setDraft('   ')
    actions.submit()
    expect(b.sessionFake.prompt).not.toHaveBeenCalled()
    expect(state.getSnapshot().draft).toBe('   ')
    // Success: the draft clears only after the sink settles.
    actions.setDraft('hello')
    actions.submit()
    await vi.waitFor(() => {
      expect(state.getSnapshot().draft).toBe('')
    })
    expect(b.sessionFake.prompt).toHaveBeenCalledWith([{ type: 'text', text: 'hello' }], 'queue', expect.any(AbortSignal))
    // Failure: the draft is retained through the round-trip.
    b.sessionFake.prompt.mockResolvedValueOnce({ ok: false, error: { code: 'agent-busy', message: 'b', details: { reason: 'b' } } })
    actions.setDraft('retry me')
    actions.submit()
    await vi.waitFor(() => {
      expect(b.sessionFake.prompt).toHaveBeenCalledTimes(2)
    })
    await new Promise(r => setTimeout(r, 0))
    expect(state.getSnapshot().draft).toBe('retry me')
    // Failure landing after new typing: no clobber (the interleaved edit wins).
    b.sessionFake.prompt.mockResolvedValueOnce({ ok: false, error: { code: 'agent-busy', message: 'b', details: { reason: 'b' } } })
    actions.submit()
    actions.setDraft('typed during flight')
    await new Promise(r => setTimeout(r, 0))
    expect(state.getSnapshot().draft).toBe('typed during flight')
    // The provide contribution is idempotent per session: one shell identity.
    expect(b.inputApi(ROOT).state).toBe(state)
    // The draft mirror rides the conversation inject face.
    const mirrored: (string | DraftSnapshot)[] = []
    const unbind = injected.bindDraftMirror(text => mirrored.push(text))
    expect(mirrored).toEqual(['typed during flight'])
    actions.setDraft('mirrored text')
    expect(mirrored).toEqual(['typed during flight', 'mirrored text'])
    unbind()
    // Stop failure is swallowed (promptError owns the display).
    b.sessionFake.cancel.mockResolvedValueOnce({ ok: false, error: { code: 'internal', message: 'x', details: {} } })
    b.composerApi(ROOT).stop!()
    await new Promise(r => setTimeout(r, 0))
    expect(b.sessionFake.cancel).toHaveBeenCalledTimes(1)
    await b.runtime.dispose()
  })

  it('inject fails loud when the session resolves no binding or the scope lacks the service', async () => {
    const b = await bench()
    const entry = b.entryOf('conversation.composer.bar')
    const injectFn = entry.inject as unknown as (sessionId: SessionId | undefined) => ComposerBarInjected
    // Unknown session: the keyboard face's binding resolution answers nothing.
    expect(() => { injectFn('ghost' as SessionId).stop!() }).toThrow(/resolved no binding/)
    // No session (session-maybe absent side): machine faces absent, static
    // hooks compartment still present so the render side's hook order holds.
    const absent = injectFn(undefined)
    expect(absent.keyboard).toBeUndefined()
    expect(absent.toggleCommandMenu).toBeUndefined()
    expect(absent.stop).toBeUndefined()
    expect(absent.hooks.notices.getSnapshot()).toBeNull()
    expect(absent.hooks.lexicon.getSnapshot().size).toBe(0)
    expect(absent.hooks.menuLauncher.getSnapshot()).toBeNull()
    expect(absent.hooks.documents.getSnapshot()).toBe(absent.hooks.documents.getSnapshot())
    // A scope whose service tree lost 'conversation' (the feature fiber
    // unloaded while a retained inject closure re-runs): fails loud too.
    const stop = injectFn(ROOT).stop!
    await b.feature.dispose()
    expect(() => { stop() }).toThrow(/unavailable through the session scope/)
    await b.runtime.dispose()
  })

  it('openDetails (chat view face) writes the selection through the store actions and opens the panel', async () => {
    const b = await bench()
    const { instance, injected } = b.chatViewApi(ROOT)
    injected.openDetails({ turnSeq: 2, callId: 'c1' })
    expect(instance.store.getSnapshot().selection).toEqual({ turnSeq: 2, callId: 'c1' })
    expect(b.layoutFake.openDetails).toHaveBeenCalledTimes(1)
    // The chat view shares the conversation entry's store instance: selection
    // writes land where the skeleton and details read.
    const conv = b.conversationApi(ROOT)
    expect(conv.instance).toBe(instance)
    await b.runtime.dispose()
  })

  it('opens remote files as resources even before Host description is available', async () => {
    const b = await bench()
    const accepted = vi.fn(() => true as const)
    b.runtime.ctx.on('workspace/resource-open', accepted)
    await b.chatViewApi(ROOT).injected.openFile('/proj/src/a.ts')
    expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ runtimeTarget: { kind: 'base' }, sessionId: ROOT, path: 'src/a.ts' }))
    expect(b.runtime.workspaces.calls.some(call => call.method === 'openPath')).toBe(false)
    await b.runtime.dispose()
  })

  it('retains a non-focused project target even from a loopback Web page', async () => {
    const b = await bench(true)
    b.runtime.ctx.sessions.runtimeTargetFor = () => ({ kind: 'project', projectId: 9 })
    const accepted = vi.fn(() => true as const)
    b.runtime.ctx.on('workspace/resource-open', accepted)
    await b.chatViewApi(ROOT).injected.openFile('src/a.ts')
    expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ runtimeTarget: { kind: 'project', projectId: 9 } }))
    expect(b.runtime.workspaces.calls.some(call => call.method === 'openPath')).toBe(false)
    await b.runtime.dispose()
  })

  it('reports an absent preview consumer and rejects outside-workspace links', async () => {
    const b = await bench()
    await expect(b.chatViewApi(ROOT).injected.openFile('src/a.ts')).rejects.toThrow('preview is unavailable')
    await expect(b.chatViewApi(ROOT).injected.openFile('/etc/passwd')).rejects.toThrow('outside')
    await b.runtime.dispose()
  })

  it('refuses an outside path on a local desktop before passing it to workspaces', async () => {
    const b = await bench(true)
    try {
      const { injected } = b.chatViewApi(ROOT)
      await expect(injected.openFile('../other/document.txt')).rejects.toThrow('outside')
      const list = b.runtime.ctx.sessions.list
      const summary = list.getSnapshot()
      const current = vi.spyOn(list, 'getSnapshot').mockReturnValue({ ...summary, byId: {} })
      try { await expect(injected.openFile('document.txt')).rejects.toThrow('workspace is unavailable') }
      finally { current.mockRestore() }
      expect(b.runtime.workspaces.calls.some(call => call.method === 'openPath')).toBe(false)
    } finally { await b.runtime.dispose() }
  })

  it('openFile on a local desktop resolves against session cwd and calls workspaces.openPath', async () => {
    const b = await bench(true)
    const { injected } = b.chatViewApi(ROOT)
    await injected.openFile('src/a.ts')
    await vi.waitFor(() => {
      expect(b.runtime.workspaces.calls).toContainEqual({ method: 'openPath', args: ['/proj/src/a.ts', null] })
    })
    await b.runtime.dispose()
  })

  it('openFile rejects when a local desktop cannot open the path', async () => {
    const b = await bench(true)
    b.runtime.workspaces.stub('openPath', () => Promise.reject(new Error('xdg-open is not available')))
    const { injected } = b.chatViewApi(ROOT)
    await expect(injected.openFile('src/a.ts')).rejects.toThrow('xdg-open is not available')
    await b.runtime.dispose()
  })

  it('routes external links to the browser bail or a new tab per the link-opening preference', async () => {
    const b = await bench()
    const windowOpen = vi.fn()
    vi.stubGlobal('open', windowOpen)
    const claimed: string[] = []
    b.runtime.ctx.on('web/browser-open', ({ url }) => {
      claimed.push(url)
      return true
    })
    const { injected } = b.chatViewApi(ROOT)
    expect(injected.openExternalLink).toBeDefined()
    injected.openExternalLink?.('https://example.com/a')
    expect(claimed).toEqual(['https://example.com/a'])
    expect(windowOpen).not.toHaveBeenCalled()

    b.settingsScopeStub.publish({
      status: 'ready', writable: true,
      value: {
        busyEnter: 'queue', chatContentWidth: 700,
        performanceUsage: 'detailed', linkOpening: 'new-tab',
      },
    })
    injected.openExternalLink?.('https://example.com/b')
    expect(claimed).toEqual(['https://example.com/a'])
    expect(windowOpen).toHaveBeenCalledWith('https://example.com/b', '_blank', 'noopener,noreferrer')
    vi.unstubAllGlobals()
    await b.runtime.dispose()
  })

  it('routes workspace switching through the history-first runtime owner and discards only when confirmed', async () => {
    const b = await bench()
    const resident = b.residentApi(ROOT)
    // Same-session history entry resolves to this session: no draft movement,
    // plain re-open.
    b.runtime.workspaces.stub('openWorkspace', () => Promise.resolve(ROOT))
    const { state, actions } = b.inputApi(ROOT)
    actions.setDraft('carry me')
    void resident.selectWorkspace('workspace-1' as never)
    await vi.waitFor(() => {
      expect(b.runtime.sessions.calls.filter(c => c.method === 'open')).toHaveLength(1)
    })
    expect(b.runtime.workspaces.calls).toContainEqual({ method: 'openWorkspace', args: ['workspace-1'] })
    expect(state.getSnapshot().draft).toBe('carry me')
    // Cross-session history entry: the draft moves to the opened session
    // unless the caller explicitly confirms the discard flow.
    const OTHER = 'other-1' as SessionId
    await b.runtime.sessions.add({ id: OTHER }, { current: false })
    b.runtime.workspaces.stub('openWorkspace', () => Promise.resolve(OTHER))
    void resident.selectWorkspace('workspace-2' as never)
    await vi.waitFor(() => {
      expect(b.runtime.sessions.calls).toContainEqual({ method: 'open', args: [OTHER] })
    })
    expect(state.getSnapshot().draft).toBe('')
    expect(b.inputApi(OTHER).state.getSnapshot().draft).toBe('carry me')
    actions.setDraft('discard me')
    void resident.selectWorkspace('workspace-3' as never, { discardDraft: true })
    await vi.waitFor(() => {
      expect(b.runtime.sessions.calls.filter(c => c.method === 'open')).toHaveLength(3)
    })
    expect(state.getSnapshot().draft).toBe('')
    await b.runtime.dispose()
  })

  it.each([true, false])('preserves both drafts after editing during workspace selection (discard = %s)', async (discardDraft) => {
    const b = await bench()
    try {
      const target = 'draft-target' as SessionId
      await b.runtime.sessions.add({ id: target }, { current: false })
      const source = b.inputApi(ROOT)
      const destination = b.inputApi(target)
      source.actions.setDraft('original')
      destination.actions.setDraft('saved on target')
      const opening = Promise.withResolvers<SessionId>()
      b.runtime.workspaces.stub('openWorkspace', () => opening.promise)
      const selecting = b.residentApi(ROOT).selectWorkspace('another-workspace' as never, { discardDraft })
      source.actions.setDraft('edited while opening')
      opening.resolve(target)
      await selecting
      expect(b.runtime.sessions.list.getSnapshot().current).toBe(target)
      expect(source.state.getSnapshot().draft).toBe('edited while opening')
      expect(destination.state.getSnapshot().draft).toBe('saved on target')
    } finally {
      await b.runtime.dispose()
    }
  })

  it('keeps an occupied destination and attachments added after confirmation in their own Sessions', async () => {
    const b = await bench()
    try {
      const target = 'occupied-target' as SessionId
      await b.runtime.sessions.add({ id: target }, { current: false })
      const source = b.inputApi(ROOT)
      const destination = b.inputApi(target)
      source.actions.setDraft('original')
      destination.actions.setDraft('saved on target')
      b.runtime.workspaces.stub('openWorkspace', () => Promise.resolve(target))
      await b.residentApi(ROOT).selectWorkspace('another-workspace' as never)
      expect(destination.state.getSnapshot().draft).toBe('saved on target')
      expect(source.state.getSnapshot().draft).toBe('original')
      b.runtime.sessions.open(ROOT)
      const selecting = b.residentApi(ROOT).selectWorkspace('another-workspace' as never, { discardDraft: true })
      const image = 'later-image' as InputState['imageIds'][number]
      source.actions.addImages([image])
      await selecting
      expect(source.state.getSnapshot()).toMatchObject({ draft: 'original', imageIds: [image] })
    } finally {
      await b.runtime.dispose()
    }
  })

  it('keeps a pending prompt image in its Session across removal, navigation and explicit discard', async () => {
    const b = await bench()
    try {
      const source = b.inputApi(ROOT)
      const composer = b.composerApi(ROOT)
      const resident = b.residentApi(ROOT)
      const conversation = b.runtime.ctx.get('conversation') as ConversationController
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof conversation.sendSession>>>()
      vi.spyOn(conversation, 'sendSession').mockReturnValue(pending.promise)
      const release = vi.spyOn(conversation, 'releaseDraftImage')
      const id = 'pending-image' as InputState['imageIds'][number]
      expect(source.actions.addImages([id])).toBe(true)
      source.actions.setDraft('send with image')
      source.actions.submit()
      composer.removeImage?.(id)
      const target = 'image-target' as SessionId
      await b.runtime.sessions.add({ id: target }, { current: false })
      b.runtime.workspaces.stub('openWorkspace', () => Promise.resolve(target))
      await resident.selectWorkspace('image-workspace' as never)
      expect(source.state.getSnapshot().imageIds).toEqual([id])
      expect(b.inputApi(target).state.getSnapshot().imageIds).toEqual([])
      b.runtime.sessions.open(ROOT)
      await resident.selectWorkspace('image-workspace' as never, { discardDraft: true })
      expect(source.state.getSnapshot().imageIds).toEqual([id])
      expect(release).not.toHaveBeenCalled()
      pending.resolve({ kind: 'error' })
      await vi.waitFor(() => { expect(source.state.getSnapshot().phase).toBe('plain') })
      composer.removeImage?.(id)
      expect(release.mock.calls).toEqual([[id]])
    } finally {
      await b.runtime.dispose()
    }
  })

  it('suppresses late workspace navigation and confirmed draft discard after a newer choice', async () => {
    const b = await bench()
    try {
      const resident = b.residentApi(ROOT)
      const { state, actions } = b.inputApi(ROOT)
      actions.setDraft('keep this draft')
      const oldTarget = 'older-target' as SessionId
      await b.runtime.sessions.add({ id: oldTarget }, { current: false })
      const older = Promise.withResolvers<SessionId>()
      b.runtime.workspaces.stub('openWorkspace', () => older.promise)
      const pending = resident.selectWorkspace('older-workspace' as never, { discardDraft: true })
      const newer = 'newer-selection' as SessionId
      await b.runtime.sessions.add({ id: newer }, { current: false })
      b.runtime.sessions.open(newer)
      older.resolve(oldTarget)
      await pending
      expect(b.runtime.sessions.list.getSnapshot().current).toBe(newer)
      expect(state.getSnapshot().draft).toBe('keep this draft')
    } finally {
      await b.runtime.dispose()
    }
  })

  it('selectWorkspace edge arms: no-session resident, empty-draft move, open failure retryable', async () => {
    const b = await bench()
    // No-session resident (hero before any session): connect resolves and
    // navigation proceeds without any draft choreography.
    const noSession = b.residentApi(undefined)
    b.runtime.workspaces.stub('openWorkspace', () => Promise.resolve(ROOT))
    void noSession.selectWorkspace('workspace-0' as never)
    await vi.waitFor(() => {
      expect(b.runtime.sessions.calls).toContainEqual({ method: 'open', args: [ROOT] })
    })

    // Cross-session history entry with an EMPTY draft: no move, no clearing.
    const OTHER = 'b9-other' as SessionId
    await b.runtime.sessions.add({ id: OTHER }, { current: false })
    const resident = b.residentApi(ROOT)
    const { state } = b.inputApi(ROOT)
    expect(state.getSnapshot().draft).toBe('')
    b.runtime.workspaces.stub('openWorkspace', () => Promise.resolve(OTHER))
    void resident.selectWorkspace('workspace-3' as never)
    await vi.waitFor(() => {
      expect(b.runtime.sessions.calls).toContainEqual({ method: 'open', args: [OTHER] })
    })
    expect(b.inputApi(OTHER).state.getSnapshot().draft).toBe('')

    // Open failure: the rejection propagates to the caller (the view owns
    // the rollback) and no further navigation happens.
    const opens = b.runtime.sessions.calls.filter(c => c.method === 'open').length
    b.runtime.workspaces.stub('openWorkspace', () => Promise.reject(new Error('offline')))
    await expect(resident.selectWorkspace('workspace-4' as never)).rejects.toThrow('offline')
    expect(b.runtime.sessions.calls.filter(c => c.method === 'open')).toHaveLength(opens)
    await b.runtime.dispose()
  })

  it('retains a confirmed draft when opening the resolved target fails', async () => {
    const b = await bench()
    const OTHER = 'open-fails-after-resolve' as SessionId
    await b.runtime.sessions.add({ id: OTHER }, { current: false })
    const resident = b.residentApi(ROOT)
    const { state, actions } = b.inputApi(ROOT)
    actions.setDraft('keep when open fails')
    b.runtime.workspaces.stub('openWorkspace', () => Promise.resolve(OTHER))
    const open = vi.spyOn(b.runtime.sessions, 'open').mockImplementation(() => {
      throw new Error('target disappeared')
    })
    await expect(resident.selectWorkspace('workspace-failure' as never, { discardDraft: true }))
      .rejects.toThrow('target disappeared')
    expect(state.getSnapshot().draft).toBe('keep when open fails')
    open.mockRestore()
    await b.runtime.dispose()
  })

  it('scopedConversation fails loud when the session resolves no scope', async () => {
    const b = await bench()
    // The chat-view inject resolves the scoped conversation service at inject
    // time: an unlisted session hits the scope() === undefined throw directly.
    const entry = b.entryOf('conversation.view')
    const injectFn = entry.inject as unknown as (sessionId: SessionId, actions: unknown) => unknown
    expect(() => injectFn('never-listed' as SessionId, {})).toThrow(/resolved no scope/)
    await b.runtime.dispose()
  })

  it('views read face projects the ring ledger (subscribe/version through ctx.slots)', async () => {
    const b = await bench()
    const { injected } = b.conversationApi(ROOT)
    const before = injected.views.version()
    const listener = vi.fn()
    const unsub = injected.views.subscribe(listener)
    // A second ring rider (what ui-trajectory does in production).
    const off = b.slots.register(
      { name: 'conversation.view', id: 'chat2', order: 5, label: 'X' } as never, (() => null) as never)
    await Promise.resolve() // ledger notifications batch per microtask
    expect(listener).toHaveBeenCalled()
    expect(injected.views.version()).toBeGreaterThan(before)
    expect(injected.views.list().map(v => v.id)).toEqual(['chat', 'chat2'])
    // Label falls back to the id when a rider declares none.
    const off2 = b.slots.register(
      { name: 'conversation.view', id: 'bare', order: 6 } as never, (() => null) as never)
    expect(injected.views.list().map(v => v.label)).toEqual(['对话', 'X', 'bare'])
    off()
    off2()
    unsub()
    await b.runtime.dispose()
  })

  it('filters the trajectory view while developer tools are disabled', async () => {
    const developerTools = stubDeveloperTools()
    const b = await bench(false, developerTools)
    const off = b.slots.register(
      { name: 'conversation.view', id: 'trajectory', order: 4, label: 'T' } as never, (() => null) as never)
    const { injected } = b.conversationApi(ROOT)
    await Promise.resolve() // ledger notifications batch per microtask
    expect(injected.views.list().map(v => v.id)).toEqual(['chat', 'trajectory'])
    const version = injected.views.version()
    developerTools.publish(false)
    expect(injected.views.list().map(v => v.id)).toEqual(['chat'])
    expect(injected.views.version()).toBeGreaterThan(version)
    developerTools.publish(true)
    expect(injected.views.list().map(v => v.id)).toEqual(['chat', 'trajectory'])
    off()
    await b.runtime.dispose()
  })
})

describe('details inject API', () => {
  it('details exposes close while its tab owns the call identity', async () => {
    const b = await bench()
    const entry = b.entryOf('details')
    const injected = (entry.inject as unknown as () => DetailsInjected)()
    // `loadImage` feeds the details panel's read_image gallery through the same
    // session-scoped attachment authorization the chat node renderer uses.
    expect(Object.keys(injected)).toEqual(['readCall', 'loadImage', 'closeDetails'])
    injected.closeDetails()
    expect(b.layoutFake.closeDetails).toHaveBeenCalledTimes(1)
    expect(entry.store).toBeUndefined()
    await b.runtime.dispose()
  })
})
