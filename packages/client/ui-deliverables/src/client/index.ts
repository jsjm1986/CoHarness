/** Session-owned delivery cards, historical comparisons, and current-file references. */
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type { ChatFileMentions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { browserDownloadNotice, createSnapshotStore, downloadBrowserFile, workspaceFileDownloadUrl, resolveWorkspacePath, workspacePathForResource } from '@deepseek-ai/dsh-client-runtime/client'
import { DownloadToast, type DownloadFeedback, type DownloadInjected } from './DownloadToast.tsx'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
// Type-only: the ctx.settingsScope Context merge (the developerTools member
// supplies the changed-files gate). Cross-plugin collaboration goes through
// the service, never a value import.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { changesReviewAddress } from '../changes.ts'
import { ChangesDiffStore } from './changes-diff.ts'
import { ChangesSummaryStore } from './changes-summary.ts'
import { PresentedOpenController } from './present-open.ts'
import { PresentRow } from './PresentRow.tsx'
import { DeliverablesTail, type DeliverablesInjected } from './Deliverables.tsx'
import { ReviewTab, type ReviewInjected } from './ReviewTab.tsx'
import { ReviewTabTitle } from './ReviewTabTitle.tsx'
import { CHANGES_REVIEW_ID, changesReviewDefinition } from './review-definition.ts'
import { createReviewStore } from './review-store.ts'
import { ProducedFiles } from './ProducedFiles.tsx'
import { en, NS, zh, type DeliverablesKey } from './locales.ts'
import {
  deliverablesDefinition, producedFileMentions, selectProducedFiles, presentedForClosing,
} from './turn-deliverables.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Produced-files row copy. */
    'deliverables': DeliverablesKey
  }
}

export { ProducedFiles, type ProducedFilesProps } from './ProducedFiles.tsx'
export { producedForClosing } from './turn-deliverables.ts'

/** Required services for the tail-slot registration and its dictionaries. */
export const inject = [
  'slots', 'locale', 'conversationEvents', 'connection', 'sessions', 'sidebarRightTabs', 'sidebarRight', 'settingsScope',
]

/**
 * Client plugin body: register the dictionaries and the turn-tail entry.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  const connection = ctx.get('connection') as ConnectionHandle
  const transportFor = (sessionId: SessionId): ConnectionHandle => {
    const target = ctx.sessions.runtimeTargetFor?.(sessionId)
    const transport = target === undefined ? connection : connection.forTarget?.(target)
    if (transport === undefined) throw new Error('Workspace review runtime is unavailable')
    return transport
  }
  ctx.conversationEvents.register(deliverablesDefinition)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-deliverables: dictionaries')
  ctx.slots.inject(
    'conversation.chat.turnTail',
    () => ctx.slots.register({
      name: 'conversation.chat.turnTail',
      id: '@deepseek-ai/dsh-client-ui-deliverables/produced-files',
      order: 10,
      locale: NS,
      inject: (sessionId) => {
        const transport = transportFor(sessionId)
        return {
          isLoopback: transport === connection && transport.isLoopback,
          openWorkspaceFiles: () => { ctx.sidebarRight.openTabIn(sessionId, 'files') },
          hooks: { hostDescription: transport.hostDescription, showCodeDiff: ctx.settingsScope.developerTools.enabled },
        }
      },
    }, ProducedFiles),
  )
  // The prose side of the same vocabulary: the chat view reaches this face
  // via ctx.get, so its absence — this plugin composed out — is the off state.
  const resources = new Map<SessionId, {
    summaries: ChangesSummaryStore
    diffs: ChangesDiffStore
    opener: PresentedOpenController
    detach: () => Promise<void>
  }>()
  const forSession = (sessionId: SessionId) => {
    const found = resources.get(sessionId)
    if (found !== undefined) return found
    const scope = ctx.sessions.scope(sessionId)
    if (scope === undefined) throw new Error('Workspace review requires a retained Session')
    const target = ctx.sessions.runtimeTargetFor?.(sessionId) ?? { kind: 'base' as const }
    const transport = transportFor(sessionId)
    const fetchRecord = async (url: string, signal: AbortSignal): Promise<Response> => {
      const parsed = new URL(url, 'https://workspace.invalid')
      if (parsed.searchParams.get('sessionId') !== sessionId) throw new Error('Review request belongs to another Session')
      const seq = Number(parsed.searchParams.get('seq'))
      const response = parsed.pathname === '/api/changes.summary'
        ? await transport.api.workspaceChanges.summary({ sessionId, seq }, signal)
        : await transport.api.workspaceChanges.diff({ sessionId, seq, index: Number(parsed.searchParams.get('index')) }, signal)
      if (!response.result.ok) {
        const { code } = response.result.error
        return new Response(null, { status: code === 'internal' || code === 'cancelled' ? 500 : 403 })
      } else {
        return response.result.value === null ? new Response(null, { status: 404 }) : Response.json(response.result.value)
      }
    }
    const summaries = new ChangesSummaryStore(fetchRecord)
    const diffs = new ChangesDiffStore(fetchRecord)
    const desktop = () => {
      const description = transport.hostDescription.getSnapshot()
      return { name: '', available: target.kind === 'base' && transport.isLoopback
        && description?.executionAuthorityRequired === false && description.canOpenPath,
      fileManager: description?.fileManager ?? null }
    }
    const opener = new PresentedOpenController(desktop, async (path, action, application, signal) => {
      const cwd = ctx.sessions.list.getSnapshot().byId[sessionId]?.cwd
      if (!cwd) throw new Error('Session workspace is unavailable')
      const absolute = resolveWorkspacePath(cwd, workspacePathForResource(cwd, path))
      const result = await transport.api.host.openPath(
        application === undefined ? { path: absolute, action } : { path: absolute, action, application }, signal)
      if (!result.result.ok) throw new Error(result.result.error.code)
    }, async (path, signal) => {
      const cwd = ctx.sessions.list.getSnapshot().byId[sessionId]?.cwd
      if (!cwd) throw new Error('Session workspace is unavailable')
      const relative = workspacePathForResource(cwd, path)
      const result = await transport.api.host.fileApplications({ path: resolveWorkspacePath(cwd, relative) }, signal)
      if (!result.result.ok) throw new Error(result.result.error.code)
      return result.result.value.applications
    })
    const owned = {
      summaries,
      diffs,
      opener,
      detach: (): Promise<void> => Promise.resolve(detachScope()),
    }
    const detachScope = scope.effect(() => {
      const unsubscribe = transport.hostDescription.subscribe(() => { opener.resetHost() })
      return async () => {
        unsubscribe()
        if (resources.get(sessionId) === owned) resources.delete(sessionId)
        await Promise.all([summaries.dispose(), diffs.dispose(), opener.dispose()])
      }
    }, 'ui-deliverables: authorized Session reads')
    resources.set(sessionId, owned)
    return owned
  }
  ctx.effect(() => async () => {
    const entries = [...resources.values()]
    resources.clear()
    await Promise.all(entries.map(entry => entry.detach()))
  }, 'ui-deliverables: readers')
  ctx.on('connection/reset', () => {
    for (const { summaries, diffs, opener } of resources.values()) {
      summaries.reset(); diffs.reset(); opener.resetHost()
    }
  })
  const relativeWorkspacePath = (sessionId: SessionId, path: string): string => {
    const cwd = ctx.sessions.list.getSnapshot().byId[sessionId]?.cwd
    return workspacePathForResource(cwd, path)
  }
  const download = createSnapshotStore<DownloadFeedback | null>(null)
  let downloadId = 0
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'deliverables.download', locale: NS,
    inject: (): DownloadInjected => ({ hooks: { download }, dismiss: () => { download.set(null) } }),
  }, DownloadToast))
  const downloadForSession = (sessionId: SessionId) => (path: string): void => {
    void downloadBrowserFile(() => workspaceFileDownloadUrl(
      connection, sessionId, relativeWorkspacePath(sessionId, path), ctx.sessions.runtimeTargetFor?.(sessionId),
    ), { fileName: path.split('/').at(-1) ?? 'download' }).then((outcome) => {
      download.set({ id: ++downloadId, message: browserDownloadNotice(outcome) })
    })
  }
  const saveForSession = (sessionId: SessionId): ((path: string) => void) | undefined => {
    const userDocSave = ctx.get('userDocSave')
    if (userDocSave === undefined) return undefined
    return (path: string) => {
      const target = ctx.sessions.runtimeTargetFor?.(sessionId)
      userDocSave.open({
        kind: 'workspace-file',
        sessionId,
        path: relativeWorkspacePath(sessionId, path),
        ...(target === undefined ? {} : { runtimeTarget: target }),
      })
    }
  }
  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail', id: '@deepseek-ai/dsh-client-ui-deliverables', locale: NS,
    inject: (sessionId): DeliverablesInjected => {
      const { summaries, diffs, opener } = forSession(sessionId)
      const share = ctx.get('artifactShare')
      const savePresentedToDocuments = saveForSession(sessionId)
      return {
        hooks: {
          presentedOpen: opener.state, presentedHost: opener.host, presentedApps: opener.apps,
          changesSummary: summaries.state, changesDiff: diffs.state,
          showCodeDiff: ctx.settingsScope.developerTools.enabled,
        },
        reloadPresentedHost: () => opener.loadHost(),
        loadChangesSummary: (id, seq) => summaries.load(id, seq),
        loadChangesDiff: (id, seq, index) => diffs.load(id, seq, index),
        loadPresentedApps: (key, path) => { opener.loadApplications(key, path) },
        openPresented: (id, seq, index, action, path, application) => opener.open(id, seq, index, action, path, application),
        openChanged: (id, seq, index, action, path, application) => opener.openChanged(id, seq, index, action, path, application),
        openChangesReview: (coordinates, index) => {
          if (coordinates.sessionId !== sessionId) throw new Error('Review navigation belongs to another Session')
          ctx.sidebarRight.openSessionResource(sessionId, changesReviewAddress(coordinates), { params: { index } })
        },
        ...(ctx.get('deploymentContext')?.getSnapshot().context?.allowDownloads === false ? {} : { downloadPresented: downloadForSession(sessionId) }),
        ...(share?.available() ? { sharePresented: (path: string) => {
          const runtimeTarget = ctx.sessions.runtimeTargetFor?.(sessionId)
          share.open({ kind: 'workspace-file', sessionId, path: relativeWorkspacePath(sessionId, path),
            ...(runtimeTarget === undefined ? {} : { runtimeTarget }) })
        } } : {}),
        ...(savePresentedToDocuments === undefined ? {} : { savePresentedToDocuments }),
      }
    },
  }, DeliverablesTail))
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'present', locale: NS }, PresentRow))
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.sidebarRightTabs.register(changesReviewDefinition(t)), 'ui-deliverables: review type')
  ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register(
    { name: 'sidebar.right.pane.tab.title', key: CHANGES_REVIEW_ID },
    ReviewTabTitle,
  ))
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: CHANGES_REVIEW_ID, locale: NS, store: createReviewStore(),
    inject: (sessionId): ReviewInjected => {
      const { summaries, diffs, opener } = forSession(sessionId)
      const saveChangedToDocuments = saveForSession(sessionId)
      return {
        hooks: {
          changesSummary: summaries.state, changesDiff: diffs.state,
          presentedOpen: opener.state, presentedHost: opener.host, presentedApps: opener.apps,
        },
        loadChangesSummary: (id, seq) => summaries.load(id, seq),
        loadChangesDiff: (id, seq, index) => diffs.load(id, seq, index),
        reloadPresentedHost: () => opener.loadHost(),
        loadPresentedApps: (key, path) => { opener.loadApplications(key, path) },
        openChanged: (id, seq, index, action, path, application) => opener.openChanged(id, seq, index, action, path, application),
        ...(ctx.get('deploymentContext')?.getSnapshot().context?.allowDownloads === false ? {} : { downloadChanged: downloadForSession(sessionId) }),
        ...(saveChangedToDocuments === undefined ? {} : { saveChangedToDocuments }),
      }
    },
  }, ReviewTab))
  const mentions: ChatFileMentions = {
    forClosing(owner) {
      // Same claim test the turn-tail chain entry runs: no produced files,
      // no vocabulary — the two surfaces agree by construction.
      const paths = selectProducedFiles(owner)
      const presented = presentedForClosing(owner)
      if (paths === null && presented.length === 0) return undefined
      return producedFileMentions([...new Set([...paths ?? [], ...presented.map(file => file.path)])], owner.openFile, path => t('produced.open', { name: path }))
    },
  }
  ctx.provide('chatFileMentions', mentions)
}
