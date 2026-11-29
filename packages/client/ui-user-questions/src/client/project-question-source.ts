/** Open a project handoff's root Session only after the running workbench confirms its address and access. */
import type { ClientContext, ConversationViewport, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-api-remotes/client'

/**
 * Consume a source link once the authenticated computer has listed its root. Opening the conversation is passive.
 * @param ctx - running workbench with the authenticated catalog, connection and viewport.
 * @param hint - root Session and account/project/computer selectors carried by the handoff link.
 * @param consumed - clear the document's source fragment after a successful selection.
 * @returns disposer for pending catalog and identity observations.
 */
export function bindProjectQuestionSource(ctx: ClientContext, hint: URLSearchParams, consumed: () => void): () => void {
  const root = hint.get('projectDecisionRoot') as SessionId
  const catalog = ctx.sessions.list
  const host = (ctx.get('connection') as ConnectionHandle).hostDescription
  const viewport = ctx.get('conversationViewport') as ConversationViewport
  let selected = false
  const stops: Array<() => void> = []
  const dispose = (): void => { selected = true; for (const stop of stops.splice(0)) stop() }
  const sync = (): void => {
    if (selected) return
    const account = ctx.projectUiPolicy.getSnapshot().verifiedAccountId
    const target = host.getSnapshot()?.runtimeTarget
    if (account === undefined || String(account) !== hint.get('dshPrincipal') || target?.kind !== 'project'
      || target.runtimeId !== hint.get('dshRuntime') || target.nodeId !== hint.get('dshNode')
      || 'project:' + String(target.projectId) !== hint.get('dshTarget')) return
    const listed = catalog.getSnapshot()
    const id = ctx.sessions.keyFor?.(root, target) ?? root
    const row = listed.byId[id]
    if (listed.phase !== 'ready' || row === undefined || row.origin === 'subagent' || listed.archivedById[id] !== undefined) return
    if (viewport.snapshot.getSnapshot().pendingIdentity === true) return
    selected = true
    if (viewport.snapshot.getSnapshot().mode === 'workbench') {
      if (!viewport.replaceActive(id).ok) { selected = false; return }
    } else ctx.sessions.open(id, { activate: false })
    dispose()
    consumed()
  }
  stops.push(host.subscribe(sync), ctx.projectUiPolicy.subscribe(sync), catalog.subscribe(sync), viewport.snapshot.subscribe(sync))
  sync()
  return dispose
}
