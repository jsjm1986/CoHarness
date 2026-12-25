/** Registers the conversation components, shared store, and service callbacks. */
import type { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { findToolCall } from './tool-node-reader.ts'
import type { Context } from '@deepseek-ai/cordis'
import { resolveSlotLabel, type BoundActions } from '@deepseek-ai/dsh-client-ui-slots'
import {
  createSnapshotStore, resolveWorkspacePath, workspacePathForResource, workspaceResourceAddress, type ISessions, type SessionId,
  permissionAvailabilitySource, permissionUnavailableReason, commitSessionNavigation,
  addressRuntimeUrl, sessionPersistenceKey, parseClientSessionKey, runtimeTargetKey,
  type NodeDraftOwner, type ObservableSnapshot, type ProjectUiPolicySnapshot,
} from '@deepseek-ai/dsh-client-runtime/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
// Type-only: the ctx.settingsScope Context merge. Cross-plugin collaboration
// goes through the service, never a value import (client bundle purity gate).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-connection/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { PermissionCatalog } from '@deepseek-ai/dsh-permission-presets/client'
import type { ViewTab } from './contract/views.ts'
import type {
  ApprovalInjected, ApprovalWait, ChatNodeInjected, ChatScrollPosition, ChatViewInjected, ComposerBarInjected,
  ComposerChainProps, ConversationInjected,
  ConversationViewportInjected, ConversationSessionHeaderInjected, ConversationSessionInjected, MessageImageLoader,
  DetailsInjected, WorkspaceSelectionOptions,
} from './contract/slots.ts'
import type { DraftDocumentId, InputNotice } from './input/contract.ts'
import { createChatStore } from './stores.ts'
import { ConversationController, UnsupportedImageMediaTypeError } from './service.ts'
import type { IConversation } from './service.ts'
import { ComposerBlockRegistry } from './input/blocks.ts'
import type { ComposerBlock } from './input/blocks.ts'
import { InputHub } from './input/hub.ts'
import { readPersistedDraft } from './input/persisted-draft.ts'
import { ComposerSubmissionPolicy } from './input/submission-policy.ts'
import { SessionPanelActivityHub } from './panel/activities.ts'
import { InputBar } from './skeleton/InputBar.tsx'
import { EnterBehaviorRow } from './settings/EnterBehaviorRow.tsx'
import type { EnterBehaviorRowInjected } from './settings/EnterBehaviorRow.tsx'
import { DisplaySettingsRow } from './settings/DisplaySettingsRow.tsx'
import type { DisplaySettingsRowInjected } from './settings/DisplaySettingsRow.tsx'
import { WorkbenchDisplayRow } from './settings/WorkbenchDisplayRow.tsx'
import { ChatView } from './chat/ChatView.tsx'
import { StatsPills, type StatsPillsInjected } from './chat/StatsPills.tsx'
import { ApprovalPanel } from './skeleton/ApprovalPanel.tsx'
import { todoDockEntry } from './skeleton/TodoPanel.tsx'
import { queueDockEntry } from './queue/QueueDock.tsx'
import { ConversationContent, ConversationRoot } from './skeleton/ConversationRoot.tsx'
import { ConversationViewportController, createConversationViewportStore, WORKBENCH_PANE_LIMIT } from './viewport.ts'
import type { ShortcutCommandId, ShortcutFixedCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import { installStopShortcut } from './stop-shortcut.ts'
import { ConversationSession, ConversationSessionHeader } from './skeleton/ConversationSession.tsx'
import { DetailsPanel } from './skeleton/DetailsPanel.tsx'
import { en, NS, zh, type ConversationKey } from './locales.ts'
import { registerConversationNodes } from './conversation-nodes/register.ts'
import { registerChatNodeRenderers } from './chat/register-node-renderers.ts'
import { bindDisclosure, bindDisclosureReset } from './chat/use-disclosure.ts'
import { CONVERSATION_SETTINGS_NAMESPACE, DEFAULT_TRANSCRIPT_VIEW_MODE, type ConversationSettings } from '../submission-settings.ts'
import { ConversationDisplaySettings } from './display-settings.ts'
import { TranscriptViewPolicy } from './transcript-view.ts'
import { PerformanceUsagePolicy } from './performance-usage.ts'
import { LinkOpeningPolicy } from './link-opening.ts'
import { CollapseTimingPolicy } from './collapse-timing.ts'
import { derivePresentationPolicy } from './presentation-policy.ts'
import { CollapseTimingRow, type CollapseTimingRowInjected } from './settings/CollapseTimingRow.tsx'
import { TranscriptViewRow, type TranscriptViewRowInjected } from './settings/TranscriptViewRow.tsx'
import { PerformanceUsageRow, type PerformanceUsageRowInjected } from './settings/PerformanceUsageRow.tsx'
import { LinkOpeningRow, type LinkOpeningRowInjected } from './settings/LinkOpeningRow.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The conversation skeleton, chat flow, commands, details, and docks copy. */
    conversation: ConversationKey
  }
}

/** Services required by the conversation plugin. */
export const inject = [
  'slots', 'layout', 'sessions', 'workspaces', 'locale', 'connection', 'remote', 'settingsScope',
  'conversationEvents', 'conversationViews',
]

// Static no-session sources for the composer-bar hooks compartment: module
// constants so the render side's per-source hook cache (observableHook) keeps
// one identity across every no-session render.
const ABSENT_NOTICES = {
  getSnapshot: (): InputNotice | null => null,
  subscribe: () => () => {},
}
/** No session, therefore nothing to block; same one-identity rule as above. */
const ABSENT_BLOCK = {
  getSnapshot: (): ComposerBlock | undefined => undefined,
  subscribe: () => () => {},
}
const EMPTY_LEXICON: ReadonlyMap<'/' | '@', readonly string[]> = new Map()
const ABSENT_LEXICON = {
  getSnapshot: () => EMPTY_LEXICON,
  subscribe: () => () => {},
}
const ABSENT_MENU_LAUNCHER = {
  getSnapshot: (): string | null => null,
  subscribe: () => () => {},
}
/** Registered identity of the developer-tools-gated trajectory view. */
const TRAJECTORY_VIEW_ID = 'trajectory'

/** Structural minimum of ui-sidebar-right's tab-type registry, reached via `ctx.reflect.get`. */
interface BrowserTabsRegistry {
  get(kind: string): unknown
  subscribe(listener: () => void): () => void
}

const EMPTY_DOCUMENTS: readonly [] = []
const ABSENT_DOCUMENTS = {
  getSnapshot: () => EMPTY_DOCUMENTS,
  subscribe: () => () => {},
}
/** No session, therefore no host catalog read; same one-identity rule as above. */
const ABSENT_PERMISSION_CATALOG = {
  getSnapshot: (): PermissionCatalog | undefined => undefined,
  subscribe: () => () => {},
}
/** Personal-scope policy placeholder while the projectUiPolicy service is
   absent (standalone profiles); one frozen snapshot so hook caching holds. */
const ABSENT_POLICY_SNAPSHOT: ProjectUiPolicySnapshot = Object.freeze({
  scope: 'personal', theme: 'follow-user', revision: 0, accountPermissions: 'unknown',
})
const ABSENT_POLICY = {
  getSnapshot: (): ProjectUiPolicySnapshot => ABSENT_POLICY_SNAPSHOT,
  subscribe: () => () => {},
}

const CHAT_NODE_INJECT: ChatNodeInjected = {
  hooks: {
    turnData: ({ useSession }, { nodeKey }) => function useTurnData(key) {
      return useSession((snapshot) => {
        const location = snapshot.chat.nodes.get(nodeKey)?.location
        return location?.kind === 'turn' || location?.kind === 'step'
          ? location.turn.data.get(key)
          : undefined
      })
    },
    disclosure: (_standard, { disclosureReset }) => bindDisclosure(disclosureReset),
    disclosureReset: (_standard, { disclosureReset }) => bindDisclosureReset(disclosureReset),
  },
}

/** Resolve the session-scoped conversation face (scope-addressed send/cancel), failing loud. */
function scopedConversation(sessions: ISessions, id: SessionId): IConversation {
  const scoped = sessions.scope(id)
  if (scoped === undefined) throw new Error(`ui-conversation: session "${id}" resolved no scope`)
  const conversation = scoped.get('conversation')
  if (conversation === undefined) throw new Error('ui-conversation: conversation service unavailable through the session scope')
  return conversation
}

/** Resolve package-internal attachment operations from the public service registration. */
function concreteConversation(ctx: Context): ConversationController {
  const conversation = ctx.get('conversation') as ConversationController | undefined
  if (conversation === undefined) throw new Error('ui-conversation: conversation service unavailable')
  return conversation
}

/** Chain routing: claim the composer while an approval wait is pending (pure — owner props only). */
function selectApproval({ interactions }: ComposerChainProps): ApprovalWait | null {
  return interactions.find((i): i is ApprovalWait => i.kind === 'approval') ?? null
}

/** Mounts the conversation plugin.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  const sessions = ctx.sessions
  const workspaces = ctx.workspaces
  const onFirstEditablePaint = () => { concreteConversation(ctx).markComposerEditable() }
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort() }, 'ui-conversation: navigation lifetime')
  const layout = ctx.layout
  const slots = ctx.slots
  const connection = ctx.get('connection') as ConnectionHandle

  const viewportStore = createConversationViewportStore()

  // The runtime-owned directory is the one catalog owner: it resolves each
  // Session to its own runtime's mirror, drops responses that predate the
  // latest invalidation, and clears on the owning connection's generation
  // boundary. A composition without it degrades to the same absent capability
  // path as a host that serves no permission presets.
  const permissionCatalogSource = ctx.get('permissionCatalog')
  const viewportAvailable = {
    getSnapshot: () => slots.entries('conversation.workbench.toolbar').length > 0,
    subscribe: (listener: () => void) => slots.subscribe('conversation.workbench.toolbar', listener),
  }


  registerConversationNodes(ctx)

  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-conversation: dictionaries')

  // Registration-time text (the view tab label) reads through the bound
  // translate as a thunk, so it follows the active locale without
  // re-registration; components read the standard `t` seat instead.
  const t = ctx.locale.bind(NS)

  // Apply-time construction keeps store identity bound to this fiber.
  const persistenceListeners = new Set<() => void>()
  const refreshPersistence = (): void => { for (const listener of [...persistenceListeners]) listener() }
  let accountWithdrawn = false
  ctx.effect(() => {
    const stopHost = connection.hostDescription.subscribe(refreshPersistence)
    const stopSessions = sessions.list.subscribe(refreshPersistence)
    const stopIdentity = connection.onPrincipalChange?.(() => { accountWithdrawn = true; refreshPersistence() })
    return () => { stopHost(); stopSessions(); stopIdentity?.() }
  }, 'ui-conversation: chat persistence ownership')
  ctx.inject(['projectUiPolicy'], inner => inner.effect(() => {
    const stop = inner.projectUiPolicy.subscribe(refreshPersistence)
    refreshPersistence()
    return () => { stop(); refreshPersistence() }
  }, 'ui-conversation: verified chat account'))
  ctx.inject(['deploymentContext'], inner => inner.effect(() => {
    const stop = inner.deploymentContext.subscribe(refreshPersistence)
    refreshPersistence()
    return stop
  }, 'ui-conversation: node draft mode'))
  const retainDraftOwner = (id: SessionId, owner: NodeDraftOwner): boolean => {
    if (accountWithdrawn || connection.documentIdentity?.principalId !== owner.accountId) return false
    const accountId = ctx.get('projectUiPolicy')?.getSnapshot().verifiedAccountId
    if (accountId !== undefined && accountId !== owner.accountId) return false
    const address = parseClientSessionKey(id)
    if (address?.runtime.runtimeId !== owner.target.runtimeId || address?.sessionId !== owner.sessionId) return false
    const current = sessions.runtimeIdentityFor?.(id)
    return current === undefined || (current.runtimeId === owner.target.runtimeId
      && (current.nodeId === undefined || current.nodeId === owner.target.nodeId))
  }
  const chatStore = createChatStore({
    pendingEntryOwner: (id) => {
      const entry = ctx.get('startupDraft')
      const document = connection.documentIdentity
      const account = ctx.get('projectUiPolicy')?.getSnapshot().verifiedAccountId
      const address = parseClientSessionKey(id)
      const target = sessions.runtimeIdentityFor?.(id)
      if (accountWithdrawn || entry?.savedSessionId === undefined || entry.scope !== 'personal'
        || document?.principalId !== entry.principalId || document.runtimeTarget.kind !== 'personal'
        || document.runtimeTarget.runtimeId !== entry.runtimeId || account !== undefined && account !== entry.principalId
        || address?.sessionId !== entry.savedSessionId || target?.kind !== 'personal'
        || target.runtimeId !== entry.runtimeId || target.nodeId !== entry.nodeId) return undefined
      return { accountId: entry.principalId, target, sessionId: address.sessionId,
        requestTimeoutMs: connection.metadataTiming.requestTimeoutMs }
    },
    nodeOwner: (id) => {
      const description = connection.hostDescription.getSnapshot()
      if (description?.executionAuthorityRequired === false) return undefined
      const deployment = ctx.get('deploymentContext')?.getSnapshot().context
      const accountId = ctx.get('projectUiPolicy')?.getSnapshot().verifiedAccountId
      const target = sessions.runtimeIdentityFor?.(id)
      if (deployment?.mode === 'single') {
        return target?.nodeId === deployment.entry.nodeId ? undefined : 'pending'
      }
      if (deployment?.mode !== 'multi') {
        return description?.executionAuthorityRequired === true || accountId !== undefined || connection.documentIdentity !== undefined
          ? 'pending' : undefined
      }
      if (description?.executionAuthorityRequired !== true || target?.runtimeId === undefined || accountId === undefined) return 'pending'
      return { accountId, target, sessionId: parseClientSessionKey(id)?.sessionId ?? id,
        requestTimeoutMs: connection.metadataTiming.requestTimeoutMs }
    },
    retainDuringRenewal: retainDraftOwner,
    isEntryDraftOwner: (id, owner) => {
      const entry = ctx.get('deploymentContext')?.getSnapshot().context?.entry
      return entry !== undefined && owner.target.nodeId === entry.nodeId
        && sessions.runtimeIdentityFor?.(id)?.nodeId === entry.nodeId
        && ctx.get('projectUiPolicy')?.getSnapshot().verifiedAccountId === owner.accountId
        && retainDraftOwner(id, owner)
    },
    key: (sessionId, intent) => {
      const required = connection.hostDescription.getSnapshot()?.executionAuthorityRequired
      const owner = sessionPersistenceKey(sessions, sessionId, required, ctx.get('projectUiPolicy')?.getSnapshot().verifiedAccountId, intent)
      if (owner === undefined) return undefined
      return required === false ? `dsh.conversation.chat.${sessionId}` : `dsh.conversation.chat.scoped.v1.${encodeURIComponent(owner)}`
    },
    subscribe: (listener) => { persistenceListeners.add(listener); return () => { persistenceListeners.delete(listener) } },
    onDispose: (dispose) => { ctx.effect(() => dispose, 'ui-conversation: persisted chat stores') },
    readDraft: readPersistedDraft,
    restoreDraft: (id, draft) => { inputHub.peek(id)?.setDraft(draft) },
  })
  const conversationSettings = ctx.settingsScope.bind<ConversationSettings>({
    namespace: CONVERSATION_SETTINGS_NAMESPACE,
    source: 'account-or-host',
  })
  const submissionPolicy = new ComposerSubmissionPolicy(conversationSettings)
  const displaySettings = new ConversationDisplaySettings(conversationSettings)
  const transcriptView = new TranscriptViewPolicy(
    conversationSettings, 'dshDesktop' in globalThis ? 'standard' : DEFAULT_TRANSCRIPT_VIEW_MODE)
  const collapseTiming = new CollapseTimingPolicy(conversationSettings)
  const presentation = derivePresentationPolicy(transcriptView.mode, collapseTiming.timing)
  const performancePolicy = new PerformanceUsagePolicy(conversationSettings)
  const linkOpening = new LinkOpeningPolicy(conversationSettings)
  ctx.effect(() => () => {
    submissionPolicy.dispose()
    displaySettings.dispose()
    transcriptView.dispose()
    collapseTiming.dispose()
    performancePolicy.dispose()
    linkOpening.dispose()
  }, 'ui-conversation: settings observers')
  registerChatNodeRenderers(ctx, performancePolicy.mode)

  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'transcript-view',
    order: 12,
    locale: NS,
    inject: (): TranscriptViewRowInjected => ({
      hooks: { transcriptView: transcriptView.mode, settings: transcriptView.settings },
      setTranscriptView: (mode) => { transcriptView.setMode(mode) },
    }),
  }, TranscriptViewRow))

  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'collapse-timing',
    order: 13,
    locale: NS,
    inject: (): CollapseTimingRowInjected => ({
      hooks: { collapseTiming: collapseTiming.timing, settings: collapseTiming.settings },
      setCollapseTiming: (timing) => { collapseTiming.setTiming(timing) },
    }),
  }, CollapseTimingRow))

  // The destination choice only exists once ui-sidebar-right provides its
  // tab-type registry; assemblies without one keep the external default and no
  // row. Observe `internal/service` instead of `ctx.inject(['sidebarRightTabs'])`
  // because ui-sidebar-right injects `conversationViewport` from this fiber:
  // a child inject here would create a mutual teardown cycle.
  ctx.effect(() => {
    let activeTabs: BrowserTabsRegistry | undefined
    let disposeRow: (() => void) | undefined
    const syncLinkOpening = (): void => {
      const tabs = ctx.reflect.get('sidebarRightTabs') as BrowserTabsRegistry | undefined
      if (tabs === activeTabs) return
      disposeRow?.()
      disposeRow = undefined
      activeTabs = tabs
      if (tabs === undefined) return
      const browserAvailable: ObservableSnapshot<boolean> = {
        getSnapshot: () => tabs.get('browser') !== undefined,
        subscribe: listener => tabs.subscribe(listener),
      }
      disposeRow = ctx.slots.inject('settings.general.item', () => ctx.slots.register({
        name: 'settings.general.item',
        id: 'link-opening',
        order: 17,
        locale: NS,
        inject: (): LinkOpeningRowInjected => ({
          hooks: { linkOpening: linkOpening.destination, browserAvailable, settings: linkOpening.settings },
          setLinkOpening: (destination) => { linkOpening.setDestination(destination) },
        }),
      }, LinkOpeningRow))
    }
    syncLinkOpening()
    const stopService = ctx.on('internal/service', (name) => {
      if (name === 'sidebarRightTabs') syncLinkOpening()
    })
    return () => {
      stopService()
      disposeRow?.()
      disposeRow = undefined
      activeTabs = undefined
    }
  }, 'ui-conversation: link-opening settings row')

  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'composer-enter',
    order: 20,
    locale: NS,
    inject: (): EnterBehaviorRowInjected => ({
      hooks: { busyEnter: submissionPolicy.busyEnter, settings: submissionPolicy.settings },
      setBusyEnter: (behavior) => { submissionPolicy.setBusyEnter(behavior) },
    }),
  }, EnterBehaviorRow))
  const displaySettingsInject = (): DisplaySettingsRowInjected => ({
    hooks: { displaySettings },
    setWidth: (value) => { displaySettings.setWidth(value) },
    setFullWidth: (value) => { displaySettings.setFullWidth(value) },
  })
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'conversation-display',
    order: 30,
    locale: NS,
    inject: displaySettingsInject,
  }, DisplaySettingsRow))
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'performance-usage',
    order: 32,
    locale: NS,
    inject: (): PerformanceUsageRowInjected => ({
      hooks: { performanceUsage: performancePolicy.mode, settings: performancePolicy.settings },
      setPerformanceUsage: (mode) => { performancePolicy.setMode(mode) },
    }),
  }, PerformanceUsageRow))
  // Same display-settings face inside the workbench sidebar panel: the hole is
  // declared by ui-workbench's sidebar registration and owned by this package.
  ctx.slots.inject('conversation.workbench.display', () => ctx.slots.register({
    name: 'conversation.workbench.display',
    locale: NS,
    inject: displaySettingsInject,
  }, WorkbenchDisplayRow))

  // Chat semantic reader positions by session, surviving view switches and
  // width reflow when the tab ring remounts the view. Deliberately not
  // persisted: a fresh page load keeps the open-jump-to-bottom default.
  const chatScrollPositions = new Map<SessionId, { current: ChatScrollPosition | null }>()

  const developerTools = ctx.settingsScope.developerTools.enabled
  const viewTabs = (): ViewTab[] => {
    const tabs: ViewTab[] = []
    const developerViews = developerTools.getSnapshot()
    for (const entry of slots.entries('conversation.view')) {
      /* v8 ignore next -- unreachable: list registration validates id at load. */
      if (entry.options.id === undefined) continue
      if (!developerViews && entry.options.id === TRAJECTORY_VIEW_ID) continue
      tabs.push({ id: entry.options.id, label: resolveSlotLabel(entry.options.label) ?? entry.options.id })
    }
    return tabs
  }
  const views = {
    list: viewTabs,
    subscribe: (fn: () => void) => {
      const stopSlot = slots.subscribe('conversation.view', fn)
      const stopPreference = developerTools.subscribe(fn)
      return () => { stopSlot(); stopPreference() }
    },
    version: () => slots.getVersion('conversation.view') + (developerTools.getSnapshot() ? 0 : 1),
  }

  // The composer-block registry: a plugin that knows a session cannot send —
  // ui-model-selection, when no adapter serves the session's route — raises a block
  // here, and the bar reads its own session's store. It cannot flow the other
  // way: this package must not import the plugins that would know.
  const composerBlocks = new ComposerBlockRegistry()

  // The per-session input machine registry (SessionInputResolver face; published as
  // ctx.conversation.input by the service below sharing this one instance).
  const inputHub = new InputHub(ctx, t, id => chatStore.canRestoreDraft(id), () => chatStore.hasUnsavedNodeDrafts(), (id) => {
    composerBlocks.forget(id)
    chatScrollPositions.delete(id)
    const viewport = ctx.get('conversationViewport') as ConversationViewportController | undefined
    viewport?.forgetReveal(id)
    const conversation = ctx.get('conversation') as ConversationController | undefined
    conversation?.forgetDocumentStore(id)
  })
  ctx.effect(() => {
    const guard = (event: BeforeUnloadEvent): void => { if (inputHub.hasUnsavedDrafts()) event.preventDefault() }
    const windowEvents = globalThis as {
      addEventListener?: typeof window.addEventListener
      removeEventListener?: typeof window.removeEventListener
    }
    windowEvents.addEventListener?.('beforeunload', guard)
    return () => { windowEvents.removeEventListener?.('beforeunload', guard) }
  }, 'ui-conversation: guard unsynchronized input')



  // Fixed input commands: the shortcuts catalog's non-editable rows plus the
  // double-Escape cancellation. When no composition carries the shortcuts
  // service the scope never runs and the composer keeps its local arbitration.
  const stop = (sessionId: SessionId): void => {
    scopedConversation(sessions, sessionId).cancel().catch(() => {
      // Stop failure is published through Session promptError.
    })
  }
  const stopShortcut = createSnapshotStore<readonly string[]>([])
  ctx.inject(['shortcuts'], (scope) => {
    const fixedInputs: readonly ShortcutFixedCommand[] = [
      { id: 'fixed.send' as ShortcutCommandId, label: () => t('input.send'), keys: ['Enter'],
        bindings: [{ code: 'Enter', modifiers: [] }], group: 'input' },
      { id: 'fixed.newline' as ShortcutCommandId, label: () => t('shortcut.newline'),
        keys: scope.shortcuts.describeBinding({ code: 'Enter', modifiers: ['shift'] }).keys,
        bindings: [{ code: 'Enter', modifiers: ['shift'] }], group: 'input' },
      { id: 'fixed.complementary' as ShortcutCommandId, label: () => t('shortcut.complementary'),
        keys: scope.shortcuts.describeBinding({ code: 'Enter', modifiers: ['primary'] }).keys,
        bindings: [{ code: 'Enter', modifiers: ['control'] }, { code: 'Enter', modifiers: ['meta'] }], group: 'input' },
      { id: 'fixed.slash' as ShortcutCommandId, label: () => t('shortcut.slash'), keys: ['/'],
        bindings: [{ code: 'Slash', modifiers: [] }], group: 'input' },
      { id: 'fixed.mention' as ShortcutCommandId, label: () => t('shortcut.mention'), keys: ['@'],
        bindings: [{ code: 'Digit2', modifiers: ['shift'] }], group: 'input' },
    ]
    for (const command of fixedInputs) {
      scope.effect(() => scope.shortcuts.registerFixed(command), `ui-conversation: ${command.id}`)
    }
    // Pane navigation commands: primary+digit on desktop, primary+alt+digit on
    // Web where ⌘1-9 already owns browser tab switching.
    for (let index = 0; index < WORKBENCH_PANE_LIMIT; index += 1) {
      const position = index + 1
      scope.effect(() => scope.shortcuts.register({
        id: `workbench.pane${position}` as ShortcutCommandId,
        label: () => t('shortcut.focusPane', { index: position }),
        aliases: [`focus pane ${position}`],
        defaults: {
          'desktop:macos': { code: `Digit${position}`, modifiers: ['primary'] },
          'desktop:windows': { code: `Digit${position}`, modifiers: ['primary'] },
          'desktop:linux': { code: `Digit${position}`, modifiers: ['primary'] },
          'web:macos': { code: `Digit${position}`, modifiers: ['primary', 'alt'] },
          'web:windows': { code: `Digit${position}`, modifiers: ['primary', 'alt'] },
        },
        regions: ['page', 'editable'], modals: [],
        resolve: () => {
          const state = viewport.snapshot.getSnapshot()
          const id = state.paneIds[index]
          if (state.mode !== 'workbench' || id === undefined) {
            return { status: 'blocked', reason: t('shortcut.noPane', { index: position }) }
          }
          return { status: 'handled', run: () => { viewport.focus(id) } }
        },
      }), `ui-conversation: workbench.pane${position}`)
    }
    scope.effect(() => scope.shortcuts.register({
      id: 'workbench.solo' as ShortcutCommandId,
      label: () => t('shortcut.soloPane'),
      aliases: ['solo pane', 'focus current pane'],
      defaults: {
        'desktop:macos': { code: 'Digit0', modifiers: ['primary'] },
        'desktop:windows': { code: 'Digit0', modifiers: ['primary'] },
        'desktop:linux': { code: 'Digit0', modifiers: ['primary'] },
        'web:macos': { code: 'Digit0', modifiers: ['primary', 'alt'] },
        'web:windows': { code: 'Digit0', modifiers: ['primary', 'alt'] },
      },
      regions: ['page', 'editable'], modals: [],
      resolve: () => {
        const state = viewport.snapshot.getSnapshot()
        const id = state.activePaneId ?? state.paneIds[0]
        if (state.mode !== 'workbench' || id === undefined || state.paneIds.length < 2) {
          return { status: 'blocked', reason: t('shortcut.notWorkbench') }
        }
        return { status: 'handled', run: () => { viewport.soloPane(id) } }
      },
    }), 'ui-conversation: workbench.solo')
    scope.effect(() => installStopShortcut(scope.shortcuts, sessions, stop), 'ui-conversation: fixed stop input')
    scope.effect(() => {
      const command: ShortcutFixedCommand = {
        id: 'response.stop' as ShortcutCommandId, label: () => t('input.stop'), keys: ['Esc', 'Esc'],
        bindings: [{ code: 'Escape', modifiers: [] }], group: 'input',
      }
      const dispose = scope.shortcuts.registerFixed(command)
      stopShortcut.set(command.keys)
      return () => { stopShortcut.set([]); dispose() }
    }, 'ui-conversation: fixed stop reference')
  })

  // The input machine feeds every session-scope slot
  // component through the standard provide channel — the 'input' hook plus
  // the two public actions. Materialization is the shell creation trigger
  // (per-session lazy; scope disposer tears down).
  ctx.effect(() => sessions.provide({
    hooks: ['input'],
    props: ['inputActions'],
    resolve: (binding) => {
      const shell = inputHub.shellFor(binding)
      return {
        hooks: { input: shell.state },
        props: { inputActions: shell.actions },
      }
    },
  }), 'ui-conversation: input standard-kit provider')

  // Draft initialization lands through the root event so New Session flows
  // need no reach into this package; the hub answers for the exact Session.
  // The per-session chat store is the durable draft owner: writes go through
  // it as well so an unmounted Session keeps the initialized text across
  // remount and reload, and a cleared draft cannot re-seed later.
  ctx.on('conversation/prepare-input', (id) => {
    ctx.slots.bindStore(chatStore, id)
    return chatStore.prepareInput(id)
  })
  ctx.on('conversation/append-input', ({ sessionId, text }) => {
    const chat = ctx.slots.bindStore(chatStore, sessionId), shell = inputHub.peek(sessionId)
    if (shell?.snapshot.phase === 'adjudicating' || shell?.snapshot.phase === 'submitting') return
    const previous = readPersistedDraft(chat.store.getSnapshot().draft)
    const updated = typeof previous === 'string' ? previous + text : { ...previous, text: previous.text + text }
    chat.actions.setDraft(updated)
    shell?.setDraft(updated)
    return true
  })
  ctx.effect(() => ctx.on('conversation/draft-initialize',
    (payload: { sessionId: SessionId; prompt?: string; clearPreviousDraft?: boolean }) => {
      const { sessionId, ...options } = payload
      const chat = ctx.slots.bindStore(chatStore, sessionId)
      const shell = inputHub.peek(sessionId)
      // A live submission owns the draft and refuses the change.
      if (shell !== undefined
        && (shell.snapshot.phase === 'adjudicating' || shell.snapshot.phase === 'submitting')) return
      // The existing draft is the live shell text when present, else the
      // persisted owner — an empty shell not yet seeded from the store does
      // not make a preserved draft adoptable.
      const stored = readPersistedDraft(chat.store.getSnapshot().draft)
      const current = shell === undefined || shell.snapshot.draft === ''
        ? typeof stored === 'string' ? stored : stored.text
        : shell.snapshot.draft
      const next = options.clearPreviousDraft === true ? options.prompt ?? ''
        : options.prompt !== undefined && current === '' ? options.prompt : undefined
      if (next === undefined) return
      chat.actions.setDraft(next)
      inputHub.requestDraftInitialization(sessionId, { prompt: next, clearPreviousDraft: true })
    }), 'ui-conversation: draft-initialize listener')

  // Resident current-session-optional shell. It owns the stable Hero/composer
  // frame while strict session slots fill only their session-bound regions.
  // The reserved `conversation` key keeps the layout's main selection on this
  // surface until a global panel is explicitly selected.
  const intents = ctx.get('conversationIntents')
  const intentSnapshot = intents?.snapshot ?? createSnapshotStore<import('@deepseek-ai/dsh-client-runtime/client').ConversationIntentsSnapshot>({ saved: [] })
  slots.register({
    name: 'main',
    key: 'conversation',
    locale: NS,
    store: viewportStore,
    children: {
      'conversation.workbench.toolbar': { kind: 'single', scope: 'root' },
      'conversation.workbench.empty': { kind: 'single', scope: 'root' },
      'conversation.workbench.pane.header': { kind: 'list', scope: 'session' },
    },
    inject: (): ConversationViewportInjected => ({
      hooks: { viewportAvailable, conversationIntents: intentSnapshot, draftFailures: chatStore.draftFailures },
      onRetryNodeDraft: (id) => { chatStore.retryDraft(id) },
      onIntentInput: (id, text) => { intents?.edit(id, text) },
      onIntentRetry: (id) => { intents?.resume(id) },
      onIntentHide: () => { intents?.hide() },
      onViewportFocus: (id) => { viewport.focus(id) },
      onViewportRemove: (id) => { viewport.remove(id); layout.closeDetails(id) },
      onViewportRatios: (ratios) => { viewport.setPaneRatios(ratios) },
      onViewportReorder: (id, index) => { viewport.reorder(id, index) },
      onViewportCollapse: (id, collapsed) => { viewport.setCollapsed(id, collapsed) },
      onViewportSolo: (id) => { viewport.soloPane(id) },
      onViewportMaximize: (_id, maximized) => { if (maximized) layout.closeDetails() },
    }),
  }, ConversationRoot)

  const viewport = new ConversationViewportController(sessions, slots.bindStore(viewportStore), workspaces)
  ctx.effect(function* () {
    yield () => { viewport.dispose() }
    yield ctx.effect(() => {
      const sync = (): void => { viewport.setEnabled(viewportAvailable.getSnapshot()) }
      const stop = viewportAvailable.subscribe(sync)
      sync()
      return () => { stop(); viewport.setEnabled(false) }
    }, 'ui-conversation: workbench contribution availability')
    const policy = ctx.inject(['projectUiPolicy'], inner => inner.effect(() => {
      const sync = (): void => {
        const required = connection.hostDescription.getSnapshot()?.executionAuthorityRequired
        const account = inner.projectUiPolicy.getSnapshot().verifiedAccountId
        viewport.setPersistenceScope(required === false ? 'local' : account !== undefined ? `account:${account}` : undefined)
      }
      const stopHost = connection.hostDescription.subscribe(sync)
      const stopIdentity = inner.projectUiPolicy.subscribe(sync)
      sync()
      return () => { stopHost(); stopIdentity(); viewport.setPersistenceScope(undefined) }
    }, 'ui-conversation: verified workbench persistence'))
    yield policy.dispose
    yield ctx.reflect.provide('conversationViewport', viewport)
  }, 'ui-conversation: conversation viewport capability')

  slots.registerFactory({
    name: 'conversation.content',
    scope: 'session-maybe',
    locale: NS,
    children: {
      'conversation.session': { kind: 'single', scope: 'session' },
      'conversation.session.header': { kind: 'single', scope: 'session' },
      'conversation.composer': { kind: 'chain', scope: 'session' },
      'conversation.composer.bar': { kind: 'single', scope: 'session-maybe' },
      'conversation.input.overlay': { kind: 'list', scope: 'session' },
      'conversation.input.dock': { kind: 'list', scope: 'session' },
      'conversation.composer.dock': { kind: 'list', scope: 'session' },
      'conversation.input.left': { kind: 'list', scope: 'session' },
      'conversation.input.right': { kind: 'list', scope: 'session' },
      'conversation.hero.brand.mark': { kind: 'single', scope: 'root' },
      'conversation.hero.workspace': { kind: 'single', scope: 'root' },
      'conversation.hero.context': { kind: 'list', scope: 'root' },
      'conversation.hero.agentPreset': { kind: 'single', scope: 'session-maybe' },
      'conversation.hero.options': { kind: 'list', scope: 'session' },
    },
    slots: {
      views: { scope: 'session' },
    },
    inject: (sessionId: SessionId | undefined): ConversationInjected => ({
      hooks: {
        composerBlock: sessionId === undefined ? ABSENT_BLOCK : composerBlocks.storeFor(sessionId),
        displaySettings,
        projectPolicy: ctx.get('projectUiPolicy') ?? ABSENT_POLICY,
      },
      selectWorkspace: async (workspaceId, options: WorkspaceSelectionOptions = {}) => {
        const from = sessionId === undefined ? undefined : inputHub.peek(sessionId)
        const original = from?.snapshot
        const navigation = AbortSignal.any([sessions.beginNavigation(), lifetime.signal])
        const target = workspaces.runtimeForWorkspace?.(workspaceId)
        const select = async (): Promise<void> => {
          const nextId = await workspaces.openWorkspace(workspaceId)
          if (navigation.aborted) return
          if (target !== undefined && sessions.ensureSession !== undefined) {
            const raw = sessions.runtimeIdentityFor?.(nextId) === undefined
              ? parseClientSessionKey(nextId)?.sessionId : undefined
            if (raw !== undefined && !await sessions.ensureSession(target, raw, navigation)) throw new Error(t('placeholder.unavailable'))
          }
          const archived = (id: SessionId): boolean => sessions.list.getSnapshot().archivedById[id] !== undefined
          || workspaces.list.getSnapshot().archivedSessionIds.includes(id)
          if (archived(nextId)) throw new Error(t('placeholder.unavailable'))
          await commitSessionNavigation(sessions, nextId, navigation, () => {
            if (archived(nextId)) throw new Error(t('placeholder.unavailable'))
            sessions.open(nextId)
            if (sessionId !== undefined && nextId !== sessionId) {
              // A workspace selection only owns the draft that initiated it.
              if (from === undefined || original === undefined || inputHub.peek(sessionId) !== from
                || from.snapshot.draftRev !== original.draftRev || from.snapshot.claim?.token !== original.claim?.token
                || from.snapshot.imageIds !== original.imageIds || from.snapshot.documentIds !== original.documentIds) return
              if (options.discardDraft === true) {
                inputHub.discardDraft(sessionId)
              } else if (runtimeTargetKey(sessions.runtimeIdentityFor?.(sessionId) ?? { kind: 'personal' })
              === runtimeTargetKey(sessions.runtimeIdentityFor?.(nextId) ?? { kind: 'personal' })) {
              // Carry the draft with its structured references and settled
              // attachments into the opened session; an in-flight document
              // upload cannot move without aborting it, so those stay behind.
                const to = inputHub.shell(nextId)
                const destination = to.snapshot
                if (destination.draft !== '' || destination.claim !== undefined
                  || destination.imageIds.length > 0 || destination.documentIds.length > 0) return
                if (!to.hasDraftMirror) {
                  const stored = readPersistedDraft(slots.bindStore(chatStore, nextId).store.getSnapshot().draft)
                  if ((typeof stored === 'string' ? stored : stored.text) !== '') return
                }
                const draft = from.draftSnapshot()
                const { documentIds } = from.snapshot
                if (from.transferImagesTo(to)) {
                  if (draft.text !== '' || draft.references.length > 0) {
                    to.setDraft(draft)
                    from.setDraft('')
                  }
                  const conversation = concreteConversation(ctx)
                  const moved: DraftDocumentId[] = []
                  for (const doc of conversation.documentStore(sessionId).getSnapshot()) {
                    if (!documentIds.includes(doc.id) || from.snapshot.lockedDocumentIds?.includes(doc.id) === true
                      || doc.status !== 'ready' || doc.docId === undefined) continue
                    const ref = { docId: doc.docId, name: doc.name, bytes: doc.bytes, mediaType: doc.mediaType }
                    if (!conversation.attachDocument(nextId, ref)) continue
                    from.removeDocument(doc.id)
                    moved.push(doc.id)
                  }
                  conversation.releaseDraftDocuments(sessionId, moved)
                }
              }
            }
          })
        }
        if (target !== undefined && sessions.usingRuntime !== undefined) await sessions.usingRuntime(target, navigation, select)
        else await select()
      },
      setDisplayWidth: (value) => { displaySettings.setWidth(value) },
    }),
  }, ConversationContent)

  // The strict session body fills the resident scrollport without owning it;
  // the Hero/composer path therefore stays fixed while the first blank
  // session appears after a Workspace pick.
  slots.register({
    name: 'conversation.session',
    children: {
      'conversation.view': { kind: 'list', scope: 'session' },
    },
    store: chatStore,
    inject: (sessionId: SessionId, _actions: BoundActions<typeof chatStore>): ConversationSessionInjected => {
      const conversation = concreteConversation(ctx)
      return {
        views,
        releaseSessionImages: (id) => { conversation.releaseSessionImages(id) },
        bindDraftMirror: write => inputHub.shell(sessionId).bindMirror(
          write, slots.bindStore(chatStore, sessionId).store.getSnapshot().draft,
        ),
      }
    },
  }, ConversationSession)

  const activityHub = new SessionPanelActivityHub()
  ctx.effect(function* () {
    yield () => { activityHub.dispose() }
    yield ctx.reflect.provide('sessionPanelActivities', activityHub)
  }, 'ui-conversation: Session activity providers')

  // Header chrome sits above the resident scrollport but shares the same
  // per-session chat store (active view) as its body and view entries.
  slots.register({
    name: 'conversation.session.header',
    locale: NS,
    children: {
      'conversation.session.header.lineage': { kind: 'single', scope: 'session' },
      'conversation.session.header.titleMeta': { kind: 'list', scope: 'session' },
      'conversation.session.header.actions': { kind: 'list', scope: 'session' },
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
      'conversation.session.header.corner': { kind: 'single', scope: 'session' },
    },
    store: chatStore,
    inject: (): ConversationSessionHeaderInjected => ({
      panel: {
        hub: activityHub,
        preferenceKey: connection.documentIdentity === undefined ? undefined
          : `dsh.sessionPanel.v1.${String(connection.documentIdentity.principalId)}`,
      },
      views,
      open: (id) => { sessions.open(id) },
    }),
  }, ConversationSessionHeader)

  // The default composer body: its own single slot inside the composer
  // chain's fallback. Public machine surface arrives via the
  // provide channel above; the keyboard command face and the stop/retry
  // verbs ride this inject (package-internal — hub and bar are one plugin).
  // Session-maybe: with no current session the machine faces are absent and
  // the hooks compartment binds static empty sources (module constants, so
  // observableHook caching and hook order stay stable across transitions).
  slots.register({
    name: 'conversation.composer.bar',
    locale: NS,
    children: {
      'conversation.input.attachments': { kind: 'single', scope: 'session-maybe' },
      'conversation.input.placeholder': { kind: 'chain', scope: 'session' },
      'conversation.input.plan': { kind: 'single', scope: 'session' },
      'conversation.input.model': { kind: 'single', scope: 'session' },
      'conversation.input.status': { kind: 'single', scope: 'session' },
      'conversation.context.marker': { kind: 'list', scope: 'session' },
      'conversation.context.control': { kind: 'list', scope: 'session' },
    },
    inject: (sessionId: SessionId | undefined): ComposerBarInjected => {
      if (sessionId === undefined) {
        return {
          keyboard: undefined,
          addImages: undefined,
          addDocuments: undefined,
          removeImage: undefined,
          removeDocument: undefined,
          retryDocument: undefined,
          draftImages: undefined,
          toggleCommandMenu: undefined,
          stop: undefined,
          command: undefined,
          hooks: {
            stopShortcut,
            busyEnter: submissionPolicy.busyEnter,
            notices: ABSENT_NOTICES,
            lexicon: ABSENT_LEXICON,
            menuLauncher: ABSENT_MENU_LAUNCHER,
            documents: ABSENT_DOCUMENTS,
            permissionCatalog: ABSENT_PERMISSION_CATALOG,
            permissionAvailability: permissionAvailabilitySource(undefined, undefined),
          },
        }
      }
      const conversation = concreteConversation(ctx)
      const shell = inputHub.shell(sessionId)
      const inputTriggers = inputHub.inputTriggers(sessionId)
      const permissionAvailability = permissionAvailabilitySource(
        ctx.get('projectUiPolicy'), sessions.binding(sessionId)?.hostDescription,
      )
      return {
        keyboard: shell,
        dropSession: async (id, offset, signal) => {
          const source = ctx.bail('workspace/take-session', id)
          if (source === undefined || source === sessionId) return
          const { draftRev } = shell.snapshot
          const cite = await ctx.bail('conversation/reference-session', { source, target: sessionId, signal })
            ?.catch(() => undefined)
          if (signal.aborted || inputHub.peek(sessionId) !== shell || shell.snapshot.draftRev !== draftRev) return
          if (cite === undefined) {
            shell.notify('error', t('message.cannotReference'))
            return
          }
          shell.insertReference({
            source: 'reference', ref: cite.mention, label: cite.label, appearance: 'session', clipboardText: cite.mention,
          }, { start: offset, end: offset, draftRev })
        },
        ...(conversation.firstEditableComposer.getSnapshot() ? {} : { onFirstEditablePaint }),
        addImages: (files) => {
          try {
            const images = conversation.createDraftImages(files)
            if (!shell.addImages(images.map(image => image.id))) {
              conversation.releaseDraftImages(images)
            }
            return null
          } catch (error: unknown) {
            if (error instanceof UnsupportedImageMediaTypeError) {
              // Positive copy: the supported list is fixed in imageMediaType,
              // and naming it beats echoing the rejected MIME type back.
              return t('image.unsupportedType')
            }
            return error instanceof Error ? error.message : String(error)
          }
        },
        addDocuments: (files) => {
          const documents = conversation.createDraftDocuments(sessionId, files)
          const ids = documents.map(document => document.id)
          if (!shell.addDocuments(ids)) {
            for (const id of ids) conversation.removeDraftDocument(sessionId, id)
          }
          return null
        },
        removeImage: (id) => {
          if (shell.removeImage(id)) conversation.releaseDraftImage(id)
        },
        removeDocument: (id) => {
          if (shell.removeDocument(id)) conversation.removeDraftDocument(sessionId, id)
        },
        retryDocument: (id) => {
          conversation.retryDraftDocument(sessionId, id)
        },
        draftImages: ids => conversation.draftImages(ids),
        toggleCommandMenu: inputTriggers === undefined
          ? undefined
          : (selection) => {
            shell.dismissPopup()
            const snapshot = shell.snapshot
            inputTriggers.toggleSource('command', {
              trigger: '/',
              query: '',
              quoted: false,
              position: snapshot.draft.slice(0, selection.start).trim() === '' ? 'leading' : 'inline',
              span: { ...selection, draftRev: snapshot.draftRev },
            })
          },
        stop: () => { stop(sessionId) },
        command: async (line) => {
          const permission = /^\/permission\s+(\S+)\s*$/.exec(line)?.[1]
          if (permission !== undefined
            && permissionUnavailableReason(permission, permissionAvailability.getSnapshot()) !== undefined) return false
          const session = sessions.binding(sessionId)?.session
          if (session === undefined) return false
          const result = await session.command(line)
          return result.ok && result.value.matched
        },
        hooks: {
          stopShortcut,
          busyEnter: submissionPolicy.busyEnter,
          notices: shell.notices,
          lexicon: shell.lexicon,
          menuLauncher: inputTriggers?.launcher ?? ABSENT_MENU_LAUNCHER,
          documents: conversation.documentStore(sessionId),
          permissionCatalog: permissionCatalogSource?.forSession(sessionId) ?? ABSENT_PERMISSION_CATALOG,
          permissionAvailability,
        },
      }
    },
  }, InputBar)

  // The approval takeover: a selector-routed entry of the chain this package
  // just declared (the ui-user-questions registration pattern; the entry lives here
  // because approval answering is core conversation UX, not an optional tool).
  // Zero business face — data and verbs both ride the matched carrier.
  // priority 1: question takeovers (default 0) win when both kinds are
  // pending — a question is a conversation the model is waiting on, while an
  // approval only blocks one tool call; answering the question first cannot
  // strand the approval (it re-elects the moment the question resolves).
  slots.register({
    name: 'conversation.composer',
    select: selectApproval,
    priority: 1,
    locale: NS,
    inject: (): ApprovalInjected => ({
      resolveReason: reason => ctx.locale.resolveText(reason),
    }),
  }, ApprovalPanel)

  // The chat view: first entry of the ring this package just declared.
  // ChatView owns only the stable ordered Node list. Business renderers are
  // independently keyed behind its one Node seat.
  slots.register({
    name: 'conversation.view',
    id: 'chat',
    order: 0,
    label: () => t('view.chat'),
    locale: NS,
    children: {
      'conversation.chat.node': { kind: 'keyed', scope: 'session', inject: CHAT_NODE_INJECT },
      'conversation.message.images': { kind: 'single', scope: 'session' },
      'conversation.chat.skill-preview': { kind: 'single', scope: 'session' },
    },
    store: chatStore,
    inject: (sessionId: SessionId, actions: BoundActions<typeof chatStore>): ChatViewInjected => {
      const conversation = concreteConversation(ctx)
      const scoped = scopedConversation(sessions, sessionId)
      const position = chatScrollPositions.get(sessionId) ?? { current: null }
      chatScrollPositions.set(sessionId, position)
      const loadImage: MessageImageLoader = Object.assign(
        (attachment: import('@deepseek-ai/dsh-attachment').ImageAttachmentRef) =>
          conversation.resolveImage(sessionId, attachment),
        { peek: (attachment: import('@deepseek-ai/dsh-attachment').ImageAttachmentRef) => conversation.peekImage(sessionId, attachment) },
      )
      return {
        quote: conversation.captureDraftAppender(sessionId),
        openDetails: (target) => {
          actions.select(target)
          layout.openDetails(sessionId, target)
        },
        openExternalLink: (url) => {
          if (linkOpening.destination.getSnapshot() === 'sidebar'
            && ctx.bail('web/browser-open', { sessionId, url }) === true) return
          window.open(url, '_blank', 'noopener,noreferrer')
        },
        presentation,
        fileMediaAddress: (address) => {
          const session = parseClientSessionKey(sessionId)
          const target = sessions.runtimeIdentityFor?.(sessionId)
          const url = new URL(address)
          url.searchParams.set('sessionId', session?.sessionId ?? sessionId)
          const runtime = target ?? session?.runtime
          if (runtime !== undefined) addressRuntimeUrl(url, runtime)
          const carrier = connection.forSession?.(sessionId) ?? connection
          try { return carrier.privateResourceUrl?.(url.href) ?? url.href }
          catch { return undefined } // The browser identity fence can close before the view unmounts.
        },
        fileMentions: owner => ctx.get('chatFileMentions')?.forClosing(owner),
        filePresence: (path, cwd) => {
          const registry = ctx.get('workspaceResources')
          const runtimeTarget = sessions.runtimeTargetFor?.(sessionId) ?? { kind: 'base' as const }
          const hidden = { getSnapshot: () => false, subscribe: () => () => {} }
          if (registry === undefined || !registry.hasProvider(runtimeTarget)) {
            return connection.isLoopback ? { ...hidden, getSnapshot: () => true } : hidden
          }
          let relative: string
          let address: ReturnType<typeof workspaceResourceAddress>
          try {
            relative = workspacePathForResource(cwd, path)
            address = workspaceResourceAddress(sessionId, relative)
          } catch {
            // Parent escapes, unsupported schemes and paths outside this workspace stay literal.
            return hidden
          }
          const source = registry.source({ runtimeTarget, sessionId, path: relative, address })
          return {
            subscribe: source.subscribe,
            getSnapshot: () => {
              const state = source.getSnapshot()
              return state.value?.type === (path.endsWith('/') ? 'directory' : 'file')
                && sessions.list.getSnapshot().byId[sessionId]?.cwd === cwd
            },
          }
        },
        openFile: async (path, options) => {
          const cwd = sessions.list.getSnapshot().byId[sessionId]?.cwd
          const runtimeTarget = sessions.runtimeTargetFor?.(sessionId) ?? { kind: 'base' as const }
          const description = connection.hostDescription.getSnapshot()
          const localDesktop = runtimeTarget.kind === 'base' && connection.isLoopback
            && description?.executionAuthorityRequired === false && description.canOpenPath
          const relativePath = workspacePathForResource(cwd, path)
          const address = workspaceResourceAddress(sessionId, relativePath)
          const opened = ctx.bail('workspace/resource-open', {
            runtimeTarget, sessionId, path: relativePath, address,
            ...(options?.line === undefined ? {} : { line: options.line }),
          })
          if (opened === true) return
          if (!localDesktop) throw new Error('Workspace file preview is unavailable in this application')
          if (!cwd) throw new Error('Session workspace is unavailable')
          return workspaces.openPath(resolveWorkspacePath(cwd, relativePath), null)
        },
        loadOlder: () => { void scoped.loadOlder() },
        loadHistoryUntil: targetSeq => scoped.loadHistoryUntil(targetSeq),
        loadImage,
        // Unregistered 'trajectory' id is safe: the tab ring falls back to
        // the first view, and the untouched inspect target stays inert.
        inspectCall: (callId) => {
          actions.setInspect({ callId })
          actions.setView(TRAJECTORY_VIEW_ID)
        },
        chatScroll: {
          save: (next) => { position.current = next },
          read: () => position.current,
        },
        hooks: { revealTarget: viewport.revealTarget(sessionId) },
        ackReveal: () => { viewport.ackReveal(sessionId) },
        forkAt: (seq) => {
          const navigation = AbortSignal.any([sessions.beginNavigation(), lifetime.signal])
          let renameFailed = false
          sessions.fork({
            sessionId, atSeq: seq, increaseTitle: true,
            onRenameFailure: () => { renameFailed = true },
          })
            .then((childId) => {
              if (navigation.aborted) return
              sessions.open(childId)
              if (renameFailed) inputHub.shell(childId).notify('error', t('message.branchRenameFailed'))
            })
            .catch(() => {
              if (!navigation.aborted) inputHub.peek(sessionId)?.notify('error', t('message.branchUnconfirmed'))
            })
        },
      }
    },
  }, ChatView)

  // Session stats stick with the composer; the two pills expose time and
  // token/cache details without adding another runtime or transport path.
  slots.register({
    name: 'conversation.composer.dock',
    id: 'stats',
    order: 0,
    locale: NS,
    inject: (): StatsPillsInjected => ({ hooks: { performanceUsage: performancePolicy.mode } }),
  }, StatsPills)

  // Class-plugin mount (packages/AGENTS.md service form): the service
  // registers itself as `conversation` and lives on its own child fiber.
  // Presentation registrants depend directly on their slot declarations;
  // this service remains only where conversation actions are required.
  ctx.plugin(ConversationController, { input: inputHub, blocks: composerBlocks })

  // The plan strip rides the input dock above the queue rows (same posture).
  ctx.plugin(todoDockEntry)

  // The read-only queue dock entry rides the same
  // registration path into the input dock declared above.
  ctx.plugin(queueDockEntry)

  slots.inject('details', () => slots.register({
    name: 'details',
    locale: NS,
    // `conversation.message.images` is already declared under `conversation.view`
    // (slot names are global), so the panel's gallery rides its own sibling seat.
    children: {
      'conversation.details.tool': { kind: 'single', scope: 'session' },
      'conversation.details.images': { kind: 'single', scope: 'session' },
    },
    inject: (sessionId: SessionId): DetailsInjected => ({
      readCall: async (callId, signal) => {
        const scope = sessions.scope(sessionId)
        const session = scope === undefined ? undefined : sessions.sessionOf(scope)
        if (session === undefined) throw new Error('Tool detail Session is unavailable')
        const chat = await session.readCallHistory(callId as ToolCallId, signal)
        return findToolCall({ chat }, callId)
      },
      loadImage: Object.assign(
        (attachment: import('@deepseek-ai/dsh-attachment').ImageAttachmentRef) =>
          concreteConversation(ctx).resolveImage(sessionId, attachment),
        { peek: (attachment: import('@deepseek-ai/dsh-attachment').ImageAttachmentRef) =>
          concreteConversation(ctx).peekImage(sessionId, attachment) },
      ),
      closeDetails: () => { layout.closeDetails() },
    }),
  }, DetailsPanel))

}
