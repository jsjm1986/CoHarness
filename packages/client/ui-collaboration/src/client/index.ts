/**
 * Gateway collaboration browser plugin: owns the account-context transport,
 * project scope selector, root-conversation visibility UI, and project
 * read-only composer policy.
 */
import { clientSessionKey } from '@deepseek-ai/dsh-client-runtime/client'
import type { ClientContext, SessionCreateOptions, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { ComposerChainProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import {
  CollaborationClient, createBrowserCollaborationTransport, conversationProject,
  type CollaborationVisibility,
} from './collaboration-client.ts'
import {
  SessionSharesClient, createBrowserSessionSharesTransport,
} from './session-shares-client.ts'
import { pinSharedSessionOpen } from './share-open.ts'
import {
  ConversationShareAction, type ConversationShareInjected,
} from './ConversationShareAction.tsx'
import {
  SessionExternalShareAction, type SessionExternalShareActionInjected,
} from './SessionExternalShareAction.tsx'
import {
  SessionShareRowHover, SessionShareRowMenuItem, SessionShareRowTrailing,
  type SessionShareRowInjected, type SessionShareRowMenuInjected,
} from './SessionShareRowIndicators.tsx'
import {
  SessionShareOverlay, SharerSessionWarningDock,
  type SessionShareOverlayInjected, type SharerWarningDockInjected,
} from './SessionShareBanner.tsx'
import { LogoutButton, type LogoutButtonInjected } from './LogoutButton.tsx'
import {
  ReadOnlyComposer, type ProjectReadOnlyMatch,
} from './ReadOnlyComposer.tsx'
import { HeroComputerLabel } from './HeroComputerLabel.tsx'
import { ScopeControl, type ScopeControlInjected } from './ScopeControl.tsx'
import { ComputerControl } from './ComputerControl.tsx'
import { SessionComputerLabel } from './SessionComputerLabel.tsx'
import { SettingsComputerLabel } from './SettingsComputerLabel.tsx'
import { StewardChip, type StewardChipInjected } from './StewardChip.tsx'
import { en, NS, zh, type CollaborationKey } from './locales.ts'

export type {
  CollaborationContext, CollaborationScope, CollaborationSnapshot, ProjectConfiguration,
  CollaborationScopeTarget, CollaborationVisibility, ConversationAccess, ConversationCollaboration,
  ConversationDetail, ConversationParticipant, ProjectInvitation, ProjectMembership, ProjectThemePolicy, UserSummary,
} from './collaboration-client.ts'
export type {
  CreateSessionSharePayload, ExternalShareContext, SessionShareAudience, SessionShareCreatedView,
  SessionShareDialogTarget, SessionShareMode, SessionSharePolicy, SessionSharesSnapshot,
  SessionShareSummaryEntry, SessionShareToast, SessionShareView,
} from './session-shares-client.ts'
export type { ConversationShareActionProps, ConversationShareInjected } from './ConversationShareAction.tsx'
export type { SessionExternalShareActionInjected, SessionExternalShareActionProps } from './SessionExternalShareAction.tsx'
export type {
  SessionShareRowHoverProps, SessionShareRowInjected,
  SessionShareRowMenuInjected, SessionShareRowMenuProps, SessionShareRowTrailingProps,
} from './SessionShareRowIndicators.tsx'
export type {
  SessionShareOverlayInjected, SessionShareOverlayProps, SharerWarningDockInjected, SharerWarningDockProps,
} from './SessionShareBanner.tsx'
export type { SessionShareDialogProps } from './SessionShareDialog.tsx'
export type { IncomingSharesDialogProps } from './IncomingSharesDialog.tsx'
export type { LogoutButtonInjected, LogoutButtonProps } from './LogoutButton.tsx'
export type { ProjectReadOnlyMatch, ReadOnlyComposerProps } from './ReadOnlyComposer.tsx'
export type { ScopeControlInjected, ScopeControlProps } from './ScopeControl.tsx'
export type { ProjectSettingsModalProps } from './ProjectSettingsModal.tsx'
export type { ProjectManagerMode, ProjectManagerModalProps } from './ProjectManagerModal.tsx'
export type { CollaborationKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Project scope and shared-conversation copy. */
    collaboration: CollaborationKey
  }
}

// One outstanding browser request per tab. Online authority stays with the signed-in Gateway page.
function independentMaintenance(ctx: ClientContext, managementUrl?: string): StewardChipInjected['maintenance'] {
  let pending: AbortController | undefined
  ctx.effect(() => () => pending?.abort(), 'ui-collaboration: close online diagnostic listener')
  return {
    ...managementUrl && { managementUrl },
    read(sessionId) {
      if (!sessionId || !managementUrl) return
      const binding = ctx.sessions.binding(sessionId)
      if (!binding) return
      const input = ctx.get('conversation')?.input.for(binding.ctx)
      if (!input) return
      const t = ctx.locale.bind(NS)
      const unavailable = () => { input.notify('error', t('steward.unavailable')) }
      const target = new URL('/admin/steward/diagnostics', managementUrl)
      target.searchParams.set('origin', location.origin)
      pending?.abort()
      const popup = window.open(target, '_blank')
      if (!popup) { unavailable(); return }
      const request = pending = new AbortController()
      window.addEventListener('message', (event: MessageEvent<unknown>) => {
        if (event.origin !== target.origin || event.source !== popup) return
        if (ctx.sessions.binding(sessionId) !== binding) { request.abort(); return }
        if (event.data === 'steward:ready') {
          popup.postMessage('steward:read', target.origin)
          return
        }
        const data = event.data
        if (!data || typeof data !== 'object' || !('type' in data)) return
        if (data.type !== 'steward:report' && data.type !== 'steward:denied') return
        request.abort()
        if (data.type !== 'steward:report' || !('report' in data) || !data.report || typeof data.report !== 'object') { unavailable(); return }
        const { checkedAt, overview, firstAffected } = data.report as Record<string, unknown>
        if (typeof checkedAt !== 'string' || !Number.isFinite(Date.parse(checkedAt))
          || !overview || typeof overview !== 'object') { unavailable(); return }
        const { spaces, currentReports, runtimeIssues, pluginIssues, restartNotices } = overview as Record<string, unknown>
        if (![spaces, currentReports, runtimeIssues, pluginIssues, restartNotices].every(Number.isSafeInteger)) { unavailable(); return }
        const previous = input.state.getSnapshot().draft
        const summary = t('steward.prompt', { time: new Date(checkedAt).toLocaleString(), spaces: String(spaces),
          current: String(currentReports), runtime: String(runtimeIssues), plugin: String(pluginIssues), restart: String(restartNotices) })
        const first = typeof firstAffected === 'string' && /^[0-9a-f-]{36}$/iu.test(firstAffected)
          ? t('steward.first', { id: firstAffected }) : undefined
        input.setDraft([previous, summary, first].filter(Boolean).join('\n'))
      }, { signal: request.signal })
    },
  }
}

/** Error raised before a read-only project can create a root session. */
class ProjectReadOnlyError extends Error {
  constructor() {
    super('read-only project members cannot create sessions')
    this.name = 'ProjectReadOnlyError'
  }
}

/** Required services for collaboration slots, session creation, and copy. */
export const inject = ['slots', 'sessions', 'locale', 'deploymentContext']

/**
 * Compose Gateway collaboration behavior and presentation.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-collaboration: dictionaries')

  const ownerDirectory = ctx.get('gatewayEntryRequests')
  const independent = (globalThis as { __DSH_INDEPENDENT_STEWARD__?: { managementUrl?: string } }).__DSH_INDEPENDENT_STEWARD__
  const canNavigate = (): boolean => ctx.get('conversation')?.input.hasUnsavedDrafts() !== true
    && ctx.get('conversationIntents')?.hasUnsavedDrafts() !== true
  ctx.on('web/runtime-switch-blocked', () => canNavigate() ? undefined : true)
  const softSwitch = ctx.get('switchWebRuntime')
  const collaboration = new CollaborationClient(createBrowserCollaborationTransport({
    ...(ownerDirectory === undefined ? {} : {
      loadProjectMetadata: (nodeId, ids, signal) => ownerDirectory.projectMetadata(nodeId, ids, signal),
    }),
    canNavigate,
    ...(softSwitch === undefined ? {} : { softSwitch }),
  }))
  const sessionShares = new SessionSharesClient(createBrowserSessionSharesTransport())
  ctx.on('conversation/document-admission', (sessionId) => {
    if (sessionShares.getSnapshot().isShareView) return 'deny'
    const snapshot = collaboration.getSnapshot()
    if (snapshot.context === undefined && snapshot.status === 'unavailable') return
    if (!snapshot.contextVerified || snapshot.context === undefined) return 'deny'
    const target = ctx.sessions.runtimeIdentityFor?.(sessionId)
    const projectId = target?.kind === 'personal' ? undefined : target?.kind === 'project' ? target.projectId : conversationProject(snapshot, sessionId)
    if (projectId !== undefined) {
      const project = snapshot.context.projects.find(item => item.projectId === projectId)
      if (project === undefined || project.mode === 'ro') return 'deny'
    }
    const detail = snapshot.conversations[sessionId]
    if (detail?.status === 'ready' && !detail.detail.access.canWrite) return 'deny'
    return
  })
  const projectUiPolicy = ctx.get('projectUiPolicy')
  ctx.effect(() => {
    let loadedSummaryKey: string | undefined
    if (sessionShares.getSnapshot().isShareView) {
      void sessionShares.loadShareContext()
    } else {
      void collaboration.load()
    }
    const syncPolicy = (): void => {
      if (sessionShares.getSnapshot().isShareView) {
        projectUiPolicy?.setAccountPermissions('shared')
        const shareContext = sessionShares.getSnapshot().shareContext
        if (shareContext !== undefined) {
          ctx.sessions.setBaseRuntimeTarget?.(shareContext.runtimeKind === 'project' && shareContext.projectId !== undefined
            ? {
              kind: 'project',
              projectId: shareContext.projectId,
              projectName: shareContext.projectName ?? '',
              runtimeId: shareContext.runtimeId,
              nodeId: shareContext.nodeId,
              nodeName: shareContext.nodeName,
            }
            : {
              kind: 'personal',
              runtimeId: shareContext.runtimeId,
              nodeId: shareContext.nodeId,
              nodeName: shareContext.nodeName,
            })
        }
        return
      }
      const snapshot = collaboration.getSnapshot()
      const context = snapshot.context
      projectUiPolicy?.setVerifiedAccountId(snapshot.contextVerified ? context?.user.id : undefined)
      const scope = context?.scope
      if (context?.environment !== undefined && snapshot.contextVerified && !snapshot.scopeBusy) {
        const location = { runtimeId: context.environment.id, nodeId: context.environment.nodeId,
          ...(context.environment.nodeName === undefined ? {} : { nodeName: context.environment.nodeName }) }
        ctx.sessions.setBaseRuntimeTarget?.(scope?.kind === 'project'
          ? { kind: 'project', projectId: scope.projectId, projectName: scope.projectName, ...location }
          : { kind: 'personal', ...location })
      }
      if (snapshot.contextVerified && context !== undefined && !snapshot.scopeBusy) {
        const nextSummaryKey = `${String(context.user.id)}:${context.environment?.id ?? (scope?.kind === 'project' ? `project:${String(scope.projectId)}` : 'personal')}`
        if (loadedSummaryKey !== nextSummaryKey) {
          loadedSummaryKey = nextSummaryKey
          sessionShares.resetAccount(true)
          void sessionShares.loadSummary()
        }
      } else if (loadedSummaryKey !== undefined) {
        loadedSummaryKey = undefined
        sessionShares.resetAccount(false)
      }
      const full = context?.user.role === 'admin' && context.fullAccess === true
      const auto = context?.autoReviewEligible === true
      projectUiPolicy?.setAccountPermissions(!snapshot.contextVerified || snapshot.scopeBusy ? 'unknown'
        : full ? auto ? 'full-and-auto' : 'full' : auto ? 'auto' : 'standard')
      projectUiPolicy?.setStewardProjects(
        context?.projects.filter(project => project.kind === 'steward').map(project => project.projectId) ?? [],
      )
      if (scope?.kind !== 'project') projectUiPolicy?.set('personal')
      else projectUiPolicy?.set('project', scope.uiThemePolicy ?? 'follow-user', {
        projectId: scope.projectId,
        projectName: scope.projectName,
        canManage: scope.canManage === true,
        steward: scope.steward === true,
      })
    }
    const unsubscribe = collaboration.subscribe(syncPolicy)
    const unsubscribeShares = sessionShares.subscribe(syncPolicy)
    const refreshVisibleShares = (): void => {
      if (loadedSummaryKey !== undefined && !document.hidden) sessionShares.refreshVisibleSummary()
    }
    if (typeof window !== 'undefined') window.addEventListener('focus', refreshVisibleShares)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', refreshVisibleShares)
    syncPolicy()
    return () => {
      unsubscribe()
      unsubscribeShares()
      if (typeof window !== 'undefined') window.removeEventListener('focus', refreshVisibleShares)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refreshVisibleShares)
      projectUiPolicy?.set('personal')
      projectUiPolicy?.setVerifiedAccountId(undefined)
      projectUiPolicy?.setAccountPermissions('unknown')
      projectUiPolicy?.setStewardProjects([])
      collaboration.dispose()
      sessionShares.dispose()
    }
  }, 'ui-collaboration: account context')
  ctx.on('connection/will-reset', (initialConnection) => {
    if (!initialConnection && !sessionShares.getSnapshot().isShareView) {
      collaboration.invalidateContext()
    }
  })
  ctx.on('connection/reset', (initialConnection) => {
    if (sessionShares.getSnapshot().isShareView) {
      void sessionShares.loadShareContext()
      return
    }
    if (initialConnection === true) {
      if (!collaboration.getSnapshot().contextVerified) void collaboration.load()
      return
    }
    collaboration.invalidateContext()
    void collaboration.refresh()
  })

  ctx.on('sessions/prepare-create', async (_options, next): Promise<SessionCreateOptions> => {
    if (sessionShares.getSnapshot().isShareView) throw new ProjectReadOnlyError()
    const prepared = await next()
    const snapshot = collaboration.getSnapshot()
    const target = prepared.runtimeTarget
    const id = target?.kind === 'personal' ? undefined : target?.kind === 'project' ? target.projectId
      : snapshot.context?.scope.kind === 'project' ? snapshot.context.scope.projectId : undefined
    if (snapshot.status !== 'ready' || id === undefined) return prepared
    const mode = snapshot.context?.projects.find(project => project.projectId === id)?.mode
      ?? (snapshot.context?.scope.kind === 'project' && snapshot.context.scope.projectId === id ? snapshot.context.scope.mode : undefined)
    if (mode !== 'rw') throw new ProjectReadOnlyError()
    if (prepared.visibility === 'private') return prepared
    return { ...prepared, visibility: snapshot.context?.scope.kind === 'project' && snapshot.context.scope.projectId === id
      ? snapshot.stagedVisibility : 'project' }
  })

  ctx.on('sessions/confirm-blank-reuse', async (request, next): Promise<boolean> => {
    const reusable = await next()
    if (!reusable) return false
    const snapshot = collaboration.getSnapshot()
    const target = request.options.runtimeTarget
    if ((target ?? snapshot.context?.scope)?.kind !== 'project') return true
    if (snapshot.status !== 'ready' || !snapshot.contextVerified) return false
    const expected = request.options.visibility
    if (expected === undefined) return false
    const id = request.options.runtimeTarget === undefined
      ? request.sessionId : clientSessionKey(request.options.runtimeTarget, request.sessionId)
    return collaboration.matchesConversationVisibility(id, expected)
  })

  const hooks = { collaboration, deployment: ctx.deploymentContext }
  const logoutInjected = (): LogoutButtonInjected => ({ hooks })
  const scopeInjected = (): ScopeControlInjected => ({
    hooks,
    refreshDeployment: () => ctx.deploymentContext.invalidate(),
    switchScope: scope => collaboration.switchScope(scope),
    dismissScopeOffer: () => { collaboration.dismissScopeOffer() },
    dismissScopeError: () => { collaboration.dismissScopeError() },
    toggleFavorite: () => { collaboration.toggleCurrentSpaceFavorite() },
    loadEnvironments: cursor => collaboration.loadEnvironments(cursor),
    ...(ownerDirectory === undefined ? {} : {
      loadProjectNames: (nodeId, ids, signal) => collaboration.loadProjectNames(nodeId, ids, signal),
    }),
    chooseEnvironment: () => { window.location.assign('/?environments=1') },
    openEnvironmentTab: (runtimeId) => { window.open(`/?dshRuntime=${encodeURIComponent(runtimeId)}`, '_blank', 'noopener,noreferrer') },
    openEnvironmentPickerTab: () => { window.open('/?environments=1', '_blank', 'noopener,noreferrer') },
    stageVisibility: (visibility: CollaborationVisibility) => { collaboration.stageVisibility(visibility) },
    createProject: (name, nodeId) => collaboration.createProject(name, nodeId),
    checkCreatedProject: (id, refresh) => collaboration.checkCreatedProject(id, refresh),
    listComputers: () => collaboration.listComputers(),
    listInvitations: projectId => collaboration.listInvitations(projectId),
    inviteMember: (projectId, username, mode) => collaboration.inviteMember(projectId, username, mode),
    acceptInvitation: id => collaboration.acceptInvitation(id),
    listUsers: projectId => collaboration.listUsers(projectId),
    getInvitationCount: () => collaboration.getInvitationCount(),
    loadProjectConfiguration: projectId => collaboration.loadProjectConfiguration(projectId),
    setProjectThemePolicy: (projectId, policy) => collaboration.setProjectThemePolicy(projectId, policy),
    listProjectSshTargets: projectId => collaboration.listProjectSshTargets(projectId),
    shareProjectSshTarget: (projectId, targetId, shared) => collaboration.shareProjectSshTarget(projectId, targetId, shared),
    listIncomingShares: async () => {
      await sessionShares.loadIncoming()
      return sessionShares.getSnapshot().incomingShares
    },
  })
  const openShareDialogFor = (sessionId: SessionId, title?: string): void => {
    const resolvedTitle = title !== undefined && title.length > 0
      ? title
      : (ctx.sessions.list.getSnapshot().byId[sessionId]?.title ?? '')
    sessionShares.openDialog(sessionId, resolvedTitle)
  }
  const shareHooks = { collaboration, sessionShares }
  const shareRowInjected = (): SessionShareRowInjected => ({ hooks: shareHooks })
  const shareRowMenuInjected = (): SessionShareRowMenuInjected => ({
    hooks: shareHooks,
    openShareDialog: openShareDialogFor,
  })
  const externalShareActionInjected = (): SessionExternalShareActionInjected => ({
    hooks: shareHooks,
    openShareDialog: openShareDialogFor,
  })
  const sharerWarningDockInjected = (): SharerWarningDockInjected => ({
    hooks: shareHooks,
    openShareDialog: openShareDialogFor,
    revokeAllForSession: sessionId => sessionShares.revokeAllForSession(sessionId),
    showToast: (text, tone) => { sessionShares.showToast(text, tone) },
  })
  // Shared-session auto-open: the share context can resolve before `session.list`
  // lands, and `ctx.sessions.open` throws `sessions.select: unknown session` in
  // that window — crashing the overlay through the slot ErrorBoundary. The pin
  // watcher resolves the runtime-qualified key reactively and opens only once
  // the row exists.
  let cancelPendingSharedOpen: (() => void) | undefined
  const openSharedSessionSafely = (sessionId: SessionId): void => {
    cancelPendingSharedOpen?.()
    cancelPendingSharedOpen = pinSharedSessionOpen(ctx.sessions, sessionId)
  }
  ctx.effect(() => () => {
    cancelPendingSharedOpen?.()
    cancelPendingSharedOpen = undefined
  }, 'ui-collaboration: shared-open watch')
  const shareOverlayInjected = (): SessionShareOverlayInjected => ({
    hooks: shareHooks,
    openSharedSession: openSharedSessionSafely,
    retryShare: () => { void sessionShares.loadShareContext() },
    leaveShare: () => sessionShares.leaveShare(),
    closeDialog: () => { sessionShares.closeDialog() },
    listForSession: (sessionId, signal) => sessionShares.listForSession(sessionId, signal),
    createShare: input => sessionShares.createShare(input),
    revokeShare: shareId => sessionShares.revokeShare(shareId),
    listUsers: () => sessionShares.listUsers(),
    showToast: (text, tone) => { sessionShares.showToast(text, tone) },
    dismissToast: (id) => { sessionShares.dismissToast(id) },
  })
  const conversationInjected = (sessionId: SessionId): ConversationShareInjected => ({
    hooks,
    load: () => collaboration.loadConversation(sessionId),
    refresh: () => collaboration.loadConversation(sessionId, { force: true }),
    setVisibility: visibility => collaboration.setVisibility(sessionId, visibility),
  })

  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'collaboration-scope',
    order: -20,
    locale: NS,
    inject: scopeInjected,
  }, ScopeControl))

  ctx.slots.inject('shell.mobile.header.context', () => ctx.slots.register({
    name: 'shell.mobile.header.context',
    id: 'collaboration-computer',
    order: 0,
    locale: NS,
    inject: scopeInjected,
  }, ComputerControl))

  ctx.slots.inject('conversation.hero.context', () => ctx.slots.register({
    name: 'conversation.hero.context', id: 'collaboration-blank-computer', order: 0, locale: NS, inject: scopeInjected,
  }, HeroComputerLabel))

  ctx.slots.inject('settings.action', () => ctx.slots.register({
    name: 'settings.action', id: 'collaboration-settings-computer', order: -20, locale: NS, inject: scopeInjected,
  }, SettingsComputerLabel))

  ctx.slots.inject('plugins.context', () => ctx.slots.register({
    name: 'plugins.context', id: 'collaboration-plugin-computer', order: -20, locale: NS, inject: scopeInjected,
  }, SettingsComputerLabel))
  ctx.slots.inject('plugins.detail.actions', () => ctx.slots.register({
    name: 'plugins.detail.actions', id: 'collaboration-plugin-detail-computer', order: -20, locale: NS, inject: scopeInjected,
  }, SettingsComputerLabel))

  ctx.slots.inject('sidebar.settings.action', () => ctx.slots.register({
    name: 'sidebar.settings.action',
    id: 'collaboration-logout',
    order: 0,
    locale: NS,
    inject: logoutInjected,
  }, LogoutButton))

  const maintenance = independent && independentMaintenance(ctx, independent.managementUrl)
  ctx.slots.inject('conversation.input.status', () => ctx.slots.register({
    name: 'conversation.input.status',
    locale: NS,
    inject: (): StewardChipInjected => ({ hooks, ...maintenance && { maintenance } }),
  }, StewardChip))

  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'collaboration-sharing',
    order: -20,
    locale: NS,
    inject: conversationInjected,
  }, ConversationShareAction))

  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'collaboration-external-share',
    order: -10,
    locale: NS,
    inject: externalShareActionInjected,
  }, SessionExternalShareAction))

  ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
    name: 'sidebar.session.row.trailing',
    id: 'collaboration-external-share-trailing',
    order: -10,
    locale: NS,
    inject: shareRowInjected,
  }, SessionShareRowTrailing))

  ctx.slots.inject('sidebar.session.row.hover', () => ctx.slots.register({
    name: 'sidebar.session.row.hover',
    id: 'collaboration-external-share-hover',
    order: -10,
    locale: NS,
    inject: shareRowInjected,
  }, SessionShareRowHover))

  ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
    name: 'sidebar.workspaces.session.menu.item',
    id: 'collaboration-external-share-menu',
    order: 250,
    locale: NS,
    inject: shareRowMenuInjected,
  }, SessionShareRowMenuItem))

  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock',
    id: 'collaboration-external-share-warning',
    order: -50,
    locale: NS,
    inject: sharerWarningDockInjected,
  }, SharerSessionWarningDock))

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'collaboration-external-share-overlay',
    locale: NS,
    inject: shareOverlayInjected,
  }, SessionShareOverlay))

  ctx.slots.inject('conversation.session.header.titleMeta', () => ctx.slots.register({
    name: 'conversation.session.header.titleMeta',
    id: 'collaboration-session-computer',
    order: -20,
    locale: NS,
    inject: scopeInjected,
  }, SessionComputerLabel))

  ctx.effect(() => {
    let disposeComposer: (() => void) | undefined
    const reconcile = (): void => {
      const shareSnap = sessionShares.getSnapshot()
      const shareReadOnly = shareSnap.isShareView
        && shareSnap.shareViewStatus === 'active'
        && shareSnap.shareContext?.mode === 'ro'
      const scope = collaboration.getSnapshot().context?.scope
      const snapshot = collaboration.getSnapshot()
      const readOnly = shareReadOnly
        || (scope?.kind === 'project' && scope.mode === 'ro')
        || snapshot.context?.projects.some(project => project.mode === 'ro') === true
      if (readOnly && disposeComposer === undefined) {
        disposeComposer = ctx.slots.inject('conversation.composer', () => ctx.slots.register({
          name: 'conversation.composer',
          priority: 100,
          locale: NS,
          select: (owner: ComposerChainProps): ProjectReadOnlyMatch | null => {
            const currentShare = sessionShares.getSnapshot()
            if (currentShare.isShareView
              && currentShare.shareViewStatus === 'active'
              && currentShare.shareContext?.mode === 'ro') {
              return 'share-read-only'
            }
            const current = collaboration.getSnapshot()
            const id = conversationProject(current, owner.session?.sessionId)
            const project = current.context?.projects.find(project => project.projectId === id)
            const mode = project?.mode ?? (current.context?.scope.kind === 'project' && current.context.scope.projectId === id ? current.context.scope.mode : undefined)
            return mode === 'ro' ? 'project-read-only' : null
          },
        }, ReadOnlyComposer))
      } else if (!readOnly && disposeComposer !== undefined) {
        disposeComposer()
        disposeComposer = undefined
      }
    }
    const unsubscribe = collaboration.subscribe(reconcile)
    const unsubscribeShares = sessionShares.subscribe(reconcile)
    reconcile()
    return () => {
      unsubscribe()
      unsubscribeShares()
      disposeComposer?.()
    }
  }, 'ui-collaboration: read-only composer')
}
