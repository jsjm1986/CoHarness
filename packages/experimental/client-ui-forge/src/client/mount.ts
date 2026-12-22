/** Remote contribution and slot registrations of the forge panel. */

import type { Context, FiberState } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { ConnectionHandle, HostDescription } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { observeUserDocSave, type SessionBinding } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { IconBranchOutline16, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-experimental-client-ui-forge/remote'
import type { ForgeReviewThread } from '@deepseek-ai/dsh-experimental-forge/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { ForgeChangeRequestListState, ForgeChangeRequestStatesFrame, ForgePanelChangeRequest, ForgeWriteFrame, ForgeWriteTarget } from '../types.ts'
import { ReviewQueue } from './review-queue.ts'
import { ViewedFiles } from './viewed-files.ts'
import type { SettingsFormScope } from './settings-form/form-model.ts'
import { formatReviewComment, type ReviewSelection } from './review.ts'
import { formatThreadQuote } from './review-threads.ts'
import { WriteConfirmation, type WriteConfirmationInjected } from './WriteConfirmation.tsx'
import { ActionToast } from './ActionToast.tsx'
import { CHANGES_ID, changesDefinition } from './changes-address.ts'
import { createChangesStore } from './changes-store.ts'
import { ChangesTab, type ChangesTabInjected } from './ChangesTab.tsx'
import { ChangesTabTitle } from './ChangesTabTitle.tsx'
import { ForgeTab, type ForgeTabInjected } from './ForgeTab.tsx'
import { ForgeTabTitle } from './ForgeTabTitle.tsx'
import { HeaderButton, type HeaderButtonInjected } from './HeaderButton.tsx'
import { en, NS, zh, type ForgePanelKey } from './locales.ts'
import type { SessionListInjected } from './session-list.ts'
import { SessionHoverForge } from './SessionHoverForge.tsx'
import { SessionRowForge } from './SessionRowForge.tsx'
import {
  createNoticeSource, createPanelSource, createStreamSource, createVisibilitySource, foldStates, type PanelSource, type VisibilitySource,
} from './source.ts'
import { numberOf } from './status.ts'
import { WorktreeProgress, type WorktreeProgressInjected } from './WorktreeProgress.tsx'
import { WorktreeSettings } from './WorktreeSettings.tsx'
import { WorktreeSettingsForm, type WorktreeSettings as WorktreeSettingsFields } from './worktree-settings-form.ts'
import { WorktreeToggle, type WorktreeToggleInjected } from './WorktreeToggle.tsx'

/** Services required before the Remote contribution mounts. */
export const inject = ['remote', 'slots', 'locale', 'sidebarRightTabs', 'sidebarRight', 'sessions', 'connection', 'settingsScope']

declare module '@deepseek-ai/dsh-client-runtime/client' {
  interface SessionReferenceSourceMap {
    /** Retention behind the forge panel's per-Session streams and views. */
    forgePanel: true
  }
}

/** The Loader entry id the worktree service's settings namespace follows. */
export const WORKTREE_NS = 'worktree'

/** Registry id of the forge tab type, also its slot key. */
export const TAB_ID = '@deepseek-ai/dsh-experimental-client-ui-forge'

/** Kind of the forge tab. */
export const TAB_KIND = 'forge-panel'

/**
 * Open a URL in a new browsing context without giving it access to this page.
 * @param url - change request web URL.
 */
function openLink(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer')
}

/** Per-Session stores shared by the tab, the header button, the New Session option, and the worktree card. */
interface SessionStores {
  readonly panel: PanelSource
  readonly visibility: VisibilitySource
  readonly reviews: WeakMap<AbortSignal, ReviewQueue>
  readonly viewed: ViewedFiles
  /** The Session assembly its prompt sends through. */
  readonly binding: SessionBinding
  /** Count of quotes this Session's composer took through the append seam, by quote heading. */
  quotes: Map<'comment' | 'thread', number>
  readonly release: () => void
}

function registerUi(ctx: Context): void {
  const UNLOADING = 5 as FiberState.UNLOADING
  const NOOP_DISPOSE = (): void => {}
  const isLive = (): boolean => ctx.fiber.uid !== null && ctx.fiber.state !== UNLOADING
  const emptyStream = async function* (): AsyncIterable<never> {}
  const openStream = <T>(open: () => AsyncIterable<T>): AsyncIterable<T> => isLive() ? open() : emptyStream()
  const subscribeReset = (listener: () => void): (() => void) =>
    isLive() ? ctx.on('connection/reset', listener) : NOOP_DISPOSE
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'forge-panel: dictionaries')
  const t = ctx.locale.bind(NS)
  const prompts = createStreamSource<ForgeWriteFrame, ForgeWriteFrame | null>({
    connectionLocal: true,
    open: signal => openStream(() => ctx.remote.forgePanel.writeConfirmations(signal)),
    subscribeReset,
  }, null, (_, frame) => frame)
  ctx.effect(() => () => { prompts.close() }, 'forge-panel: write confirmations')
  const target = (url: string): ForgeWriteTarget => {
    const current = prompts.observable.getSnapshot().state
    return current === null ? url : { url, channel: current.channel }
  }
  const notices = createNoticeSource()
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort() })
  // Upstream's `workspace/archive-notice` waterfall and its `archive-followup-*`
  // events have no local seam: the local Workspace archive flow owns its notice
  // channel outright, so worktree cleanup results are not surfaced on archive.
  const stores = new Map<SessionId, SessionStores>()
  ctx.effect(() => () => {
    for (const store of [...stores.values()]) store.release()
    stores.clear()
  }, 'forge-panel: panel streams')
  const storesOf = (sessionId: SessionId): SessionStores => {
    let store = stores.get(sessionId)
    if (store === undefined) {
      const binding = ctx.sessions.binding(sessionId)
      if (binding === undefined) throw new Error(`forge-panel: Session ${sessionId} is not retained`)
      const panel = createPanelSource({
        open: signal => openStream(() => ctx.remote.forgePanel.follow(sessionId, signal)),
        subscribeReset,
      })
      // Cleanup rides the Session's scope: it runs when its last retainer
      // releases, or early through the entry's own release.
      const dispose = binding.ctx.effect(() => () => {
        panel.close()
        stores.delete(sessionId)
      }, 'forge-panel: release Session state')
      store = {
        panel, visibility: createVisibilitySource(), reviews: new WeakMap(), viewed: new ViewedFiles(sessionId), binding, quotes: new Map(),
        release: () => { void dispose() },
      }
      stores.set(sessionId, store)
    }
    return store
  }
  const settled = (result: RemoteResult<unknown>, failure: ForgePanelKey, codes: Partial<Record<string, ForgePanelKey>> = {}): boolean => {
    if (result.ok) return true
    notices.report(codes[result.error.code] ?? failure)
    return false
  }
  const copy = (text: string, copied: ForgePanelKey): void => {
    void writeClipboard(text).catch(() => false).then((written) => {
      if (written) notices.report(copied, { tone: 'success' })
      else notices.report('toast.copyFailed')
    })
  }
  const copyText = (text: string): void => { copy(text, 'toast.copied') }
  const copyPath = (path: string): void => { copy(path, 'toast.pathCopied') }
  /** Send the request for a change request to the Session as a message from the user. */
  const createChangeRequest = (sessionId: SessionId): void => {
    const text = t('changes.local.prompt')
    const session = ctx.sessions.binding(sessionId)?.session
    if (session === undefined) {
      notices.report('toast.promptFailed')
      return
    }
    void session.prompt([{ type: 'text', text }], 'queue').then(
      () => { notices.report('toast.prompted', { tone: 'success', params: { text } }) },
      () => { notices.report('toast.promptFailed') },
    )
  }
  /** Insert one quote into the Session's main input, numbered after the quotes of the same heading this Session already took. */
  const quoteInInput = (sessionId: SessionId, kind: 'comment' | 'thread', quote: (index: number) => string): boolean => {
    // The local append seam carries text only: quote numbering is approximated
    // by per-Session per-heading counters (upstream read the draft's own headings).
    const store = stores.get(sessionId)
    if (store === undefined) return false
    const index = (store.quotes.get(kind) ?? 0) + 1
    if (ctx.bail('conversation/append-input', { sessionId, text: quote(index) }) !== true) return false
    store.quotes.set(kind, index)
    return true
  }
  const addReviewToInput = (sessionId: SessionId, selection: ReviewSelection): boolean => quoteInInput(sessionId, 'comment',
    index => formatReviewComment(selection, index))
  // Upstream also passed `threadQuoteSummary(thread, range)` to the composer;
  // the local append seam carries text only, so the summary is dropped.
  const addThreadToInput = (sessionId: SessionId, thread: ForgeReviewThread, url: string, _range: string | null): boolean =>
    quoteInInput(sessionId, 'thread', index => formatThreadQuote(thread, url, index))
  /** How toasts name a change request: its number, else its title, else its URL. */
  const nameOf = (entry: ForgePanelChangeRequest): string => {
    const number = numberOf(entry)
    return number === null ? entry.snapshot?.title ?? entry.url : t('change.number', { number })
  }
  /** Tell the reader that the code host may have applied an action it did not confirm, which they should check there. */
  const reportUnknown = (entry: ForgePanelChangeRequest): void => {
    notices.report('toast.actionUnknown', { params: { name: nameOf(entry) } })
  }
  const remove = (sessionId: SessionId, entry: ForgePanelChangeRequest): void => {
    void ctx.remote.forgePanel.dismiss(sessionId, entry.url).then((result) => {
      if (!settled(result, 'toast.removeFailed')) return
      notices.report('toast.removed', {
        tone: 'success',
        params: { name: nameOf(entry) },
        // Restoring needs a provider that recognizes the URL; an unrecognized one is removed without undo.
        ...entry.ref === null ? {} : {
          undo: () => {
            void ctx.remote.forgePanel.track(sessionId, entry.url).then(restored => settled(restored, 'toast.undoFailed'))
          },
        },
      })
    })
  }
  const connection = ctx.get('connection') as ConnectionHandle
  const host: HostObservable<HostDescription | undefined> = {
    getSnapshot: () => connection.hostDescription.getSnapshot(),
    subscribe: listener => connection.hostDescription.subscribe(listener),
  }
  const restore = async (sessionId: SessionId): Promise<string | undefined> => {
    const result = await ctx.remote.forgePanel.restoreWorktree(sessionId)
    if (!result.ok) return result.error.message
    notices.report('toast.restored', { tone: 'success' })
    return undefined
  }
  const locale: HostObservable<string> = {
    getSnapshot: () => ctx.locale.getLocale().active,
    subscribe: listener => ctx.locale.subscribe(listener),
  }
  const tabFace = (sessionId: SessionId): ForgeTabInjected => {
    const store = storesOf(sessionId)
    return {
      hooks: { panel: store.panel.hooks.panel, host, locale },
      reviews: {
        open: (query, signal) => ctx.remote.forgePanel.reviewLists(query, signal),
        refresh: async () => { settled(await ctx.remote.forgePanel.reviewRefresh(), 'toast.refreshFailed') },
        attach: async url => settled(await ctx.remote.forgePanel.track(sessionId, url), 'toast.refreshFailed'),
        stage: async url => settled(await ctx.remote.forgePanel.reviewStage(sessionId, url), 'toast.refreshFailed'),
        description: (url, signal) => ctx.remote.forgePanel.reviewDescription(url, signal),
        activity: (url, signal) => ctx.remote.forgePanel.reviewActivity(url, signal),
        comment: async (url, body) => settled(await ctx.remote.forgePanel.reviewComment(target(url), body), 'toast.refreshFailed'),
      },
      reconnect: store.panel.reconnect,
      refresh: async () => {
        settled(await ctx.remote.forgePanel.refresh(sessionId), 'toast.refreshFailed')
      },
      remove: (entry) => { remove(sessionId, entry) },
      readChecks: async (url, headSha, signal) => {
        const result = await ctx.remote.forgePanel.changeRequestChecks(sessionId, url, headSha, signal)
        if (!result.ok) throw new Error(result.error.message)
        return result.value
      },
      markReady: async (entry) => {
        const result = await ctx.remote.forgePanel.markReady(sessionId, target(entry.url))
        if (result.ok) notices.report('toast.markedReady', { tone: 'success', params: { name: nameOf(entry) } })
        else if (result.error.code === 'forgePanel/action-unknown') reportUnknown(entry)
        else notices.report('toast.markReadyFailed', { params: { message: result.error.message } })
      },
      merge: async (entry, request) => {
        const result = await ctx.remote.forgePanel.merge(sessionId, target(entry.url), request.method, request.headSha)
        if (result.ok) notices.report('toast.merged', { tone: 'success', params: { name: nameOf(entry) } })
        else if (result.error.code === 'forgePanel/stale-head') notices.report('toast.mergeStale', { params: { name: nameOf(entry) } })
        else if (result.error.code === 'forgePanel/action-unknown') reportUnknown(entry)
        else notices.report('toast.mergeFailed', { params: { message: result.error.message } })
      },
      rerunChecks: async (entry, request) => {
        const result = await ctx.remote.forgePanel.rerunChecks(sessionId, target(entry.url), request)
        if (result.ok) notices.report('toast.rerunRequested', { tone: 'success', params: { name: nameOf(entry) } })
        else if (result.error.code === 'forgePanel/stale-head') notices.report('toast.rerunStale', { params: { name: nameOf(entry) } })
        else if (result.error.code === 'forgePanel/action-unknown') reportUnknown(entry)
        else notices.report('toast.rerunFailed', { params: { message: result.error.message } })
      },
      requestReviews: async (entry, reviewers) => {
        const result = await ctx.remote.forgePanel.requestReviews(sessionId, target(entry.url), reviewers)
        const login = reviewers.map(reviewer => reviewer.login).join(', ')
        if (result.ok) notices.report('toast.reviewRequested', { tone: 'success', params: { name: nameOf(entry), login } })
        else if (result.error.code === 'forgePanel/action-unknown') reportUnknown(entry)
        else notices.report('toast.reviewRequestFailed', { params: { message: result.error.message } })
      },
      reviewerCandidates: async (url, query, signal) => {
        const result = await ctx.remote.forgePanel.reviewerCandidates(sessionId, url, query, signal)
        if (!result.ok) throw new Error(result.error.message)
        return result.value
      },
      updateBranch: async (entry, request) => {
        const result = await ctx.remote.forgePanel.updateBranch(sessionId, target(entry.url), request.method, request.headSha)
        if (result.ok) notices.report('toast.branchUpdated', { tone: 'success', params: { name: nameOf(entry) } })
        else if (result.error.code === 'forgePanel/stale-head') notices.report('toast.branchUpdateStale', { params: { name: nameOf(entry) } })
        else if (result.error.code === 'forgePanel/action-unknown') reportUnknown(entry)
        else notices.report('toast.branchUpdateFailed', { params: { message: result.error.message } })
      },
      restore: () => {
        void restore(sessionId).then((message) => {
          if (message !== undefined) notices.report('toast.restoreFailed', { params: { message } })
        })
      },
      openLink,
      copyText,
      copyPath,
      reportVisible: store.visibility.set,
      createChangeRequest: () => { createChangeRequest(sessionId) },
    }
  }
  const canSaveToDocuments = observeUserDocSave(ctx)
  const changesFace = (sessionId: SessionId): ChangesTabInjected => {
    const store = storesOf(sessionId)
    return {
      hooks: { canSaveToDocuments },
      saveToDocuments: (source) => { ctx.get('userDocSave')?.open(source) },
      keyedHooks: { panel: visibility => visibility === 'visible' ? store.panel.hooks.panel : undefined },
      reconnect: store.panel.reconnect,
      localWrite: async (write, path, refresh) => {
        const result = await ctx.remote.forgePanel.localWrite(sessionId, write)
        refresh()
        if (!settled(result, 'local.failed') || !result.ok) return
        const tree = result.value.undo
        const paths = write.kind === 'stage' || write.kind === 'restore' ? write.files.map(file => file.path) : write.paths
        notices.report('local.changed', { tone: 'success', params: { path }, ...tree === null ? {} : {
          undo: () => {
            void ctx.remote.forgePanel.localWrite(sessionId, { kind: 'reindex', tree, paths }).then((restored) => {
              settled(restored, 'toast.undoFailed')
              refresh()
            })
          },
        } })
      },
      localDiff: (scope, signal) => ctx.remote.forgePanel.localDiff(sessionId, scope, signal),
      diffBases: (query, signal) => ctx.remote.forgePanel.diffBases(sessionId, null, query, signal),
      localText: (scope, path) => ctx.remote.forgePanel.localText(sessionId, scope, path),
      localCommits: (base, signal) => ctx.remote.forgePanel.localCommits(sessionId, null, base, signal),
      changeRequestDiff: (url, commits, signal) => ctx.remote.forgePanel.changeRequestDiff(sessionId, url, commits, signal),
      changeRequestCommits: (url, signal) => ctx.remote.forgePanel.changeRequestCommits(sessionId, url, signal),
      viewedFiles: store.viewed,
      changeRequestViewed: (url, headSha, signal) => ctx.remote.forgePanel.changeRequestViewed(sessionId, url, headSha, false, signal),
      setFileViewed: (url, request) => ctx.remote.forgePanel.setFileViewed(sessionId, target(url), request),
      changeRequestText: (url, commit, path) => ctx.remote.forgePanel.changeRequestText(sessionId, url, commit, path),
      addReviewToInput: selection => addReviewToInput(sessionId, selection),
      addThreadToInput: (thread, url, range) => addThreadToInput(sessionId, thread, url, range),
      changeRequestReview: (url, headSha, fresh, signal) =>
        ctx.remote.forgePanel.changeRequestReview(sessionId, url, headSha, fresh, signal),
      changeRequestReviewWrite: (url, write) => ctx.remote.forgePanel.changeRequestReviewWrite(sessionId, target(url), write),
      reviewQueue: ({ id, signal }) => {
        let queue = store.reviews.get(signal)
        if (queue === undefined) {
          const records = new ReviewQueue(`dsh.forge-review.tab.v1.${JSON.stringify([sessionId, id])}`)
          queue = records
          store.reviews.set(signal, records)
          const clear = (): void => { if (!records.close()) notices.report('review.saveFailed') }
          if (signal.aborted) clear()
          else {
            const release = ctx.effect(() => {
              const close = (): void => { clear(); void release() }
              signal.addEventListener('abort', close, { once: true })
              return () => { signal.removeEventListener('abort', close) }
            }, 'forge-panel: review tab lifetime')
          }
        }
        return queue
      },
      submitReview: (url, request) => ctx.remote.forgePanel.submitReview(sessionId, target(url), request),
      openLink,
      copyPath,
      createChangeRequest: () => { createChangeRequest(sessionId) },
      report: (key, params) => {
        notices.report(key, { tone: key === 'review.published' || key === 'review.submitted' || key === 'review.discarded' ? 'success' : 'failure',
          ...params === undefined ? {} : { params } })
      },
    }
  }
  const progressFace = (sessionId: SessionId): WorktreeProgressInjected => {
    const store = storesOf(sessionId)
    return {
      hooks: { panel: store.panel.hooks.panel },
      stop: () => {
        void ctx.remote.forgePanel.stopCreation(sessionId).then(result => settled(result, 'toast.worktreeFailed'))
      },
      retry: (fetch = true) => {
        void ctx.remote.forgePanel.retryWorktree(sessionId, fetch).then(result => settled(result, 'toast.worktreeFailed'))
      },
      withdraw: () => {
        void ctx.remote.forgePanel.cancelWorktree(sessionId).then(result => settled(result, 'toast.worktreeFailed'))
      },
      restore: () => restore(sessionId),
      leave: () => {
        void ctx.remote.forgePanel.continueInProject(sessionId).then(result => settled(result, 'toast.leaveFailed'))
      },
    }
  }
  const worktreeFace = (sessionId: SessionId): WorktreeToggleInjected => {
    const worktreeCodes: Partial<Record<string, ForgePanelKey>> = { 'forgePanel/session-started': 'toast.worktreeStarted' }
    const store = storesOf(sessionId)
    return {
      hooks: { panel: store.panel.hooks.panel },
      request: async (from, name) => settled(await ctx.remote.forgePanel.requestWorktree(sessionId, from, name ?? null), 'toast.worktreeFailed', worktreeCodes),
      cancel: async () => settled(await ctx.remote.forgePanel.cancelWorktree(sessionId), 'toast.worktreeFailed', worktreeCodes),
      branches: async () => {
        const result = await ctx.remote.forgePanel.worktreeBases(sessionId, '')
        if (!settled(result, 'toast.branchesFailed') || !result.ok) return undefined
        const { current, defaults, local, remotes } = result.value
        const ordered = [...current === null ? [] : [current], ...defaults, ...local, ...remotes.flatMap(group => group.branches)]
        return { current: current?.ref ?? null, branches: [...new Set(ordered.map(branch => branch.ref))] }
      },
    }
  }
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: TAB_ID, kind: TAB_KIND, title: () => t('tab.title'),
    guide: [{
      id: 'review', order: 15, title: () => t('guide.title'), description: () => t('guide.description'), icon: IconBranchOutline16,
    }],
  }), 'forge-panel: sidebar tab')
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: TAB_ID, locale: NS, inject: tabFace,
  }, ForgeTab))
  ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title', key: TAB_ID, locale: NS,
  }, ForgeTabTitle))
  ctx.effect(() => ctx.sidebarRightTabs.register(changesDefinition(t)), 'forge-panel: changes tab')
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: CHANGES_ID, locale: NS, store: createChangesStore(), inject: changesFace,
  }, ChangesTab))
  ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title', key: CHANGES_ID, locale: NS,
  }, ChangesTabTitle))
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'forge-panel',
    // Left of the schedule entry (-5) and the overflow menu (0), right of open-in-app (-10).
    order: -8,
    locale: NS,
    inject: (sessionId: SessionId): HeaderButtonInjected => {
      const store = storesOf(sessionId)
      return {
        hooks: { panel: store.panel.hooks.panel, visible: store.visibility.hooks.visible },
        toggle: (visible) => {
          if (!visible) { ctx.sidebarRight.openTab(TAB_KIND); return }
          const tab = ctx.sidebarRight.tabsIn(sessionId).find(tab => tab.kind === TAB_KIND)
          if (tab === undefined) return
          ctx.sidebarRight.close(tab.id)
        },
      }
    },
  }, HeaderButton))
  ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
    name: 'conversation.hero.options', id: 'forge-panel.worktree', locale: NS, inject: worktreeFace,
  }, WorktreeToggle))
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'forge-panel.worktree', order: 5, locale: NS, inject: progressFace,
  }, WorktreeProgress))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'forge-panel.toast', locale: NS,
    inject: () => ({ hooks: notices.hooks, dismiss: notices.dismiss }),
  }, ActionToast))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'forge-panel.confirm', locale: NS,
    inject: (): WriteConfirmationInjected => ({
      hooks: { prompt: prompts.observable },
      answer: async (id, accepted) => {
        const current = prompts.observable.getSnapshot().state
        if (current?.prompt?.id !== id) return false
        const result = await ctx.remote.forgePanel.answerWrite(current.channel, id, accepted)
        return result.ok && result.value
      },
    }),
  }, WriteConfirmation))
  // One stream of change request states serves every Session row while any row reads it.
  const states = createStreamSource<ForgeChangeRequestStatesFrame, ReadonlyMap<string, ForgeChangeRequestListState>>({
    open: signal => openStream(() => ctx.remote.forgePanel.changeRequestStates(signal)),
    subscribeReset,
  }, new Map(), foldStates)
  ctx.effect(() => () => { states.close() }, 'forge-panel: change request states')
  const listFace = (): SessionListInjected => ({ hooks: { states: states.observable } })
  ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
    name: 'sidebar.session.row.trailing', id: 'forge-panel.row', order: 10, locale: NS, inject: listFace,
  }, SessionRowForge))
  ctx.slots.inject('sidebar.session.row.hover', () => ctx.slots.register({
    name: 'sidebar.session.row.hover', id: 'forge-panel.row', order: 20, locale: NS, inject: listFace,
  }, SessionHoverForge))
  const bound = ctx.settingsScope.bind<WorktreeSettingsFields>({ namespace: WORKTREE_NS, source: 'host' })
  /* jscpd:ignore-start -- Scope adapter mirrors the settings-form wiring
     every plugin carries; client rules forbid importing another plugin's
     internals across packages. */
  const worktreeScope: SettingsFormScope<WorktreeSettingsFields> = {
    getSnapshot: () => bound.getSnapshot(),
    subscribe: listener => bound.subscribe(listener),
    mutate: async (ops, expectedRevision) => {
      await bound.mutate(ops.map(op => op.op === 'set'
        ? { op: 'set', path: [...op.path], value: op.value as JsonValue }
        : { op: 'unset', path: [...op.path] }), expectedRevision)
      const write = bound.getSnapshot().write
      if (write.status === 'error' || write.status === 'blocked') throw new Error('Worktree settings were not saved')
    },
  }
  /* jscpd:ignore-end */
  const worktreeSettings = new WorktreeSettingsForm(worktreeScope)
  ctx.effect(() => () => { worktreeSettings.dispose() }, 'forge-panel: worktree settings form')
  ctx.slots.inject('plugins.item', () => ctx.slots.register({
    name: 'plugins.item', id: WORKTREE_NS, label: () => t('checkout.worktree'), locale: NS, inject: () => worktreeSettings.inject(),
  }, WorktreeSettings))
}

/**
 * Mount the forge panel Remote, then the UI that calls it; the UI is withdrawn before the Remote.
 * @param ctx - client plugin lifetime.
 * @param contribution - generated forge panel Remote definitions.
 * @returns the disposer that removes both contributions.
 */
export async function mountForgePanel(ctx: Context, contribution: TypertRemoteContribution): Promise<() => Promise<void>> {
  const unmountRemote = await ctx.remote.$mount(contribution)
  const ui = ctx.inject(['remote.forgePanel', ...inject.slice(1)], registerUi)
  try {
    await ui
  } catch (error) {
    await ui.dispose()
    await unmountRemote()
    throw error
  }
  return async () => {
    await ui.dispose()
    await unmountRemote()
  }
}
