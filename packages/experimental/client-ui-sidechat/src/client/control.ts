import { canShareSession, createSnapshotStore, type ClientContext, type ObservableSnapshot, type SessionSummary, type SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionPanelActivityItem } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '../types.ts'
import type { zh } from './locales.ts'

interface Feedback {
  source: SessionId
  busy?: boolean
  notice?: keyof typeof zh
  archived?: SessionId
}

interface SidechatControls {
  hooks: {
    feedback: SnapshotStore<Feedback | undefined>
    listing: ClientContext['sessions']['list']
  }
  eligible: (source: SessionId) => boolean
  children: (source: SessionId) => SessionSummary[]
  focus: (source: SessionId, child: SessionId) => void
  fork: (source: SessionId) => Promise<void>
  manage: (source: SessionId, child: SessionId, action: 'rename' | 'copy' | 'archive', title?: string) => Promise<void>
  undo: (source: SessionId, child: SessionId) => void
  canQuote: (source: SessionId, child: SessionId) => boolean
  quote: (source: SessionId, child: SessionId, text: string) => boolean
  observe: (source: SessionId) => ObservableSnapshot<readonly SessionPanelActivityItem[]>
}

/**
 * Bind controls to the active conversation. Recheck access after each await so
 * a delayed fork cannot open in a different project or a newly selected pane.
 * @param ctx - client plugin lifetime.
 * @returns operations for the header, command, shortcut and activity section.
 */
export function createSidechat(ctx: ClientContext): SidechatControls {
  const { sessions, uiWorkspace } = ctx
  const list = sessions.list
  const feedback = createSnapshotStore<Feedback | undefined>(undefined, { flush: 'sync' })
  const busy = new Set<SessionId>()
  const eligible = (source: SessionId) => {
    const { current, byId } = list.getSnapshot()
    const row = byId[source]
    return ctx.fiber.uid !== null && current === source && row !== undefined && !row.blank && row.origin !== 'subagent'
      && !row.projectionValues?.sideConversation && row.executionRestriction === undefined
  }
  const belongs = (source: SessionId, row: SessionSummary) =>
    row.parentId === source && row.projectionValues?.sideConversation && canShareSession(sessions, row.id, source)
  const children = (source: SessionId) => eligible(source) ? Object.values(list.getSnapshot().byId)
    .filter(row => belongs(source, row))
    .sort((a, b) => b.updatedAt - a.updatedAt) : []
  // Every visible reply observes access. Only the menu and activity list need a sorted list of siblings.
  const editableChild = (source: SessionId, child: SessionId) => {
    const row = list.getSnapshot().byId[child]
    return row && row.executionRestriction === undefined && eligible(source) && belongs(source, row) ? row : undefined
  }
  const canQuote = (source: SessionId, child: SessionId) => editableChild(source, child) !== undefined
  const open = (source: SessionId, child: SessionId) => {
    if (!children(source).some(row => row.id === child)) return false
    return ctx.bail('workspace/open-session-aside', child) === true
  }
  const run = async (source: SessionId, action: () => Promise<Omit<Feedback, 'source'> | undefined>) => {
    if (busy.has(source) || !eligible(source)) return
    const owner = list.getSnapshot().byId[source]
    busy.add(source)
    feedback.set({ source, busy: true })
    let result: Omit<Feedback, 'source'> | undefined
    try {
      result = await action()
    } catch (error) {
      // Transport failures and permission revocations share one local, redacted notice;
      // fork-unavailable identifies a runtime without sidechat or an incomplete first turn.
      const unavailable = error instanceof Error && error.name === 'SessionForkError'
        && 'rpcError' in error && (error.rpcError as { code?: unknown } | undefined)?.code === 'fork-unavailable'
      result = { notice: unavailable ? 'unavailable' : 'failed' }
    } finally {
      busy.delete(source)
      if (feedback.getSnapshot()?.source === source) {
        feedback.set(eligible(source) && result && owner?.projectId === list.getSnapshot().byId[source]?.projectId
          ? { source, ...result } : undefined)
      }
    }
  }
  const focus = (source: SessionId, child: SessionId) => {
    if (!open(source, child) && eligible(source)) feedback.set({ source, notice: 'openFailed' })
  }
  const fork = (source: SessionId) => run(source, async () => {
    const child = await sessions.fork({ sessionId: source, forkPurpose: 'sidechat' })
    return open(source, child) ? undefined : { notice: 'openFailed' }
  })
  const manage = (source: SessionId, child: SessionId, action: 'rename' | 'copy' | 'archive', title?: string) =>
    run(source, async () => {
      const row = editableChild(source, child)
      if (!row) return { notice: 'failed' }
      if (action === 'copy') return { notice: await writeClipboard(child) ? 'copied' : 'failed' }
      if (action === 'archive') {
        if (row.running || row.pendingInteraction) return { notice: 'failed' }
        await uiWorkspace.archiveSession(child)
        return { archived: child }
      }
      const name = title?.trim()
      if (!name) return { notice: 'failed' }
      return sessions.using(child, { source: 'controllerOperation' }, async (reference) => {
        if (!editableChild(source, child)) return { notice: 'failed' }
        const result = await reference.binding.session.rename(name)
        return result.ok ? undefined : { notice: 'failed' }
      })
    })
  const undo = (source: SessionId, child: SessionId) => {
    if (feedback.getSnapshot()?.archived !== child || feedback.getSnapshot()?.source !== source) return
    void run(source, async () => {
      await uiWorkspace.unarchiveSession(child)
      return undefined
    })
  }
  const quote = (source: SessionId, child: SessionId, text: string) => {
    if (!text.trim() || !canQuote(source, child)) return false
    const add = ctx.conversation.captureDraftAppender(source)
    return add(text.split(/\r?\n/u).map(line => '> ' + line).join('\n'))
  }
  const status = (row: SessionSummary): SessionPanelActivityItem['status'] => row.pendingInteraction ? 'attention'
    : row.running ? 'running' : row.completionFailed ? 'failed' : row.completed ? 'done' : 'inactive'
  const observe = (source: SessionId) => {
    let last: ReturnType<typeof list.getSnapshot> | undefined
    let items: readonly SessionPanelActivityItem[] = []
    return {
      getSnapshot: () => {
        const snapshot = list.getSnapshot()
        if (snapshot !== last) {
          last = snapshot
          items = children(source).map(row => ({
            id: row.id, status: status(row), text: row.displayTitle, time: row.updatedAt,
            action: { kind: 'goto', onClick: () => { focus(source, row.id) } },
          }))
        }
        return items
      },
      subscribe: (listener: () => void) => list.subscribe(listener),
    }
  }
  return { hooks: { feedback, listing: list }, eligible, children, focus, fork, manage, undo, canQuote, quote, observe }
}
