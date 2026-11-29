/** Publish Workspace directories and personal conversation summaries without transporting Session bodies. @module */
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { GatewayRuntime } from './index.ts'
import type { PersonalSessionCatalogReader, SessionSummary } from '@deepseek-ai/dsh-host-apiproxy/api'
import { changedRows, conversationRow, PersonalCatalogIndex, workspaceRow, type CatalogRows, type RowChanges } from './personal-catalog-index.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Root-owned publication order retained across registry and transport-provider remounts. */
    gatewayWorkspaceCatalogRevision: { value: number }
  }
}

/** A root keeps one sequence while individual publication scopes stop and restart. */
function publicationRevision(ctx: Context): { value: number } {
  const existing = ctx.root.get('gatewayWorkspaceCatalogRevision')
  if (existing !== undefined) return existing
  const revision = { value: 0 }
  ctx.root.effect(() => ctx.root.provide('gatewayWorkspaceCatalogRevision', revision),
    'gateway-runtime: Workspace catalog revision')
  return revision
}

type CatalogTransport = Pick<GatewayRuntime, 'request'> & { identity: Pick<GatewayRuntime['identity'], 'generation'> }
type ConversationSource = (() => Promise<readonly SessionSummary[]>) | PersonalSessionCatalogReader
type Changes = { items?: RowChanges<CatalogRows['items'][number]>; conversations?: RowChanges<NonNullable<CatalogRows['conversations']>[number]> }
interface Prepared { index?: PersonalCatalogIndex; full?: CatalogRows; changes?: Changes }
interface Acknowledged { head: string; index: PersonalCatalogIndex }

function pendingChanges() {
  return { full: false, order: false, workspaces: new Set<WorkspaceId>(), sessions: new Set<SessionId>(), archived: new Set<SessionId>() }
}

/**
 * Keep the latest settled registry snapshot in the authenticated Runtime's central catalog.
 * @param ctx - effect-owning registry scope.
 * @param runtime - authenticated Runtime transport.
 * @param timeoutMs - configured publication deadline.
 * @param source - personal Host catalog reader or complete-list provider. Project Runtimes omit it.
 * @param sessionEventDebounceMs - maximum coalescing delay in milliseconds for Session event bursts. Zero publishes immediately.
 */
export function publishWorkspaceCatalog(ctx: Context, runtime: CatalogTransport, timeoutMs: number,
  source?: ConversationSource, sessionEventDebounceMs = 300): void {
  const lifetime = new AbortController()
  const revision = publicationRevision(ctx)
  const reader = typeof source === 'object' ? source : undefined
  let baseline: Acknowledged | undefined
  let queued = pendingChanges()
  let pending = false
  let work: Promise<void> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let debounceTimer: ReturnType<typeof setTimeout> | undefined

  function complete(summaries: readonly SessionSummary[] | undefined, order?: readonly SessionId[], previous?: Acknowledged): Prepared {
    const archive = new Set(ctx.workspaceRegistry.archivedSessionIds)
    const items = ctx.workspaceRegistry.list().map(workspaceRow)
    const conversations = summaries?.flatMap(summary => conversationRow(summary, archive) ?? [])
    const full = { items, ...(conversations === undefined ? {} : { conversations }) }
    if (conversations === undefined || new Set(items.map(row => row.workspaceId)).size !== items.length
      || new Set(conversations.map(row => row.sessionId)).size !== conversations.length) return { full }
    const index = new PersonalCatalogIndex(full, archive, order)
    if (previous === undefined) return { full, index }
    const old = previous.index.rows()
    const workspaceChange = changedRows(old.items, items, row => row.workspaceId)
    const conversationChange = changedRows(old.conversations, conversations, row => row.sessionId)
    index.inheritBytes(previous.index, workspaceChange, conversationChange)
    return { full, index, changes: { ...(workspaceChange === undefined ? {} : { items: workspaceChange }),
      ...(conversationChange === undefined ? {} : { conversations: conversationChange }) } }
  }

  async function observe(provider: PersonalSessionCatalogReader, ids: readonly SessionId[] | undefined) {
    const readingAt = revision.value
    try { return await provider.read(ids, lifetime.signal) }
    catch (error: unknown) {
      if (revision.value === readingAt && error instanceof Error && 'code' in error
        && (error.code === 'gateway-unavailable' || error.code === 'dependency')) retryFull()
      throw error
    }
  }

  function loadComplete(previous?: Acknowledged): Prepared | Promise<Prepared> {
    if (source === undefined) return complete(undefined)
    if (typeof source === 'function') return source().then((summaries) => {
      lifetime.signal.throwIfAborted()
      return complete(summaries, undefined, previous)
    })
    return observe(source, undefined).then((snapshot) => {
      lifetime.signal.throwIfAborted()
      return complete(snapshot.items, snapshot.order, previous)
    })
  }

  async function prepareChanges(provider: PersonalSessionCatalogReader, changes: ReturnType<typeof pendingChanges>,
    previous: Acknowledged): Promise<Prepared> {
    const index = previous.index
    const archive = changes.archived.size ? new Set(ctx.workspaceRegistry.archivedSessionIds) : undefined
    if (archive !== undefined) {
      for (const id of archive) if (!index.archive.has(id)) changes.archived.add(id)
      for (const id of index.archive) if (!archive.has(id)) changes.archived.add(id)
      for (const id of changes.archived) changes.sessions.add(id)
    }
    const selected = await observe(provider, [...changes.sessions])
    lifetime.signal.throwIfAborted()
    if (selected.kind === 'full') return complete(selected.items, selected.order, previous)
    if (archive !== undefined) {
      for (const id of changes.archived) {
        if (archive.has(id)) index.archive.add(id)
        else index.archive.delete(id)
      }
    }
    const roots = new Map<SessionId, ReturnType<typeof conversationRow>>()
    for (const id of selected.removed) roots.set(id, undefined)
    for (const row of selected.items) roots.set(row.sessionId, conversationRow(row, index.archive))
    for (const id of changes.archived) if (index.archive.has(id)) roots.set(id, undefined)
    const conversationChange = index.updateConversations(roots, selected.order)
    if (conversationChange === false) return loadComplete()
    let workspaceChange: Changes['items']
    if (changes.order) {
      const items = ctx.workspaceRegistry.list().map(workspaceRow)
      if (new Set(items.map(row => row.workspaceId)).size !== items.length) return loadComplete()
      workspaceChange = index.replaceWorkspaces(items)
    } else if (changes.workspaces.size) {
      const rows = []
      for (const id of changes.workspaces) {
        const item = ctx.workspaceRegistry.get(id)
        if (item === undefined) return loadComplete()
        rows.push(workspaceRow(item))
      }
      const update = index.updateWorkspaces(rows)
      if (update === false) return loadComplete()
      workspaceChange = update
    }
    return { index, changes: { ...(workspaceChange === undefined ? {} : { items: workspaceChange }),
      ...(conversationChange === undefined ? {} : { conversations: conversationChange }) } }
  }

  const clearDebounce = (): void => {
    if (debounceTimer === undefined) return
    clearTimeout(debounceTimer)
    debounceTimer = undefined
  }
  const retryFull = (): void => {
    if (source === undefined || lifetime.signal.aborted || pending || retryTimer !== undefined) return
    retryTimer = setTimeout(() => { retryTimer = undefined; publish() }, timeoutMs)
    retryTimer.unref()
  }

  const publish = (): void => {
    clearTimeout(retryTimer)
    retryTimer = undefined
    clearDebounce()
    pending = true
    if (work !== undefined || lifetime.signal.aborted) return
    const settled = Promise.withResolvers<undefined>()
    work = settled.promise
    void (async () => {
      while (pending && !lifetime.signal.aborted) {
        pending = false
        const changes = queued, previous = baseline
        queued = pendingChanges()
        baseline = undefined
        const readingAt = revision.value
        const observation = reader === undefined || previous === undefined || changes.full
          ? loadComplete(previous) : prepareChanges(reader, changes, previous)
        let prepared = 'then' in observation ? await observation : observation
        if (revision.value !== readingAt) continue
        while (true) {
          lifetime.signal.throwIfAborted()
          if (revision.value >= Number.MAX_SAFE_INTEGER) throw new RangeError('Workspace catalog publication revision exhausted its safe-integer range')
          const number = ++revision.value
          let body: string
          let delta = false
          if (prepared.changes !== undefined && previous !== undefined && prepared.index !== undefined) {
            body = JSON.stringify({ revision: number, kind: 'delta-v1', base: previous.head, ...prepared.changes })
            delta = Buffer.byteLength(body) < prepared.index.fullBytes(number)
            if (!delta) body = JSON.stringify({ revision: number, ...(prepared.full ?? prepared.index.rows()) })
          } else body = JSON.stringify({ revision: number, ...prepared.full })
          if (!delta) prepared.index?.recordFullBytes(number, Buffer.byteLength(body))
          let response: Response
          try {
            response = await runtime.request('/internal/runtime/workspace/catalog', { method: 'POST',
              headers: { 'content-type': 'application/json' }, body,
              signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeoutMs)]) })
          } catch (error: unknown) {
            lifetime.signal.throwIfAborted()
            if (revision.value !== number) throw error
            if (!delta) { retryFull(); throw error }
            prepared = await loadComplete()
            if (revision.value !== number) break
            continue
          }
          await response.body?.cancel()
          lifetime.signal.throwIfAborted()
          if (revision.value !== number) break
          const head = response.headers.get('x-dsh-workspace-catalog-base')
          if (response.ok && prepared.index !== undefined && head !== null
            && head.startsWith(`v1:${runtime.identity.generation}:${number}:`)
            && /^v1:\d+:\d+:(?:node:[0-9a-f]{64}|control:[0-9]{1,10}):[0-9a-f]{64}$/u.test(head)) {
            baseline = { head, index: prepared.index }
            break
          }
          const rebuild = response.ok || [400, 404, 405, 409, 413, 415].includes(response.status) || response.status >= 500
          if (delta && rebuild) {
            prepared = await loadComplete()
            if (revision.value !== number) break
            continue
          }
          if (!response.ok) {
            if (response.status === 408 || response.status === 429 || response.status >= 500) retryFull()
            throw new Error(`Workspace catalog publication returned HTTP ${response.status}`)
          }
          break
        }
      }
    })().catch((error: unknown) => {
      baseline = undefined
      if (!lifetime.signal.aborted) console.error('[gateway-runtime] Workspace metadata is not synchronized:', error)
    }).finally(() => { work = undefined; settled.resolve(undefined); if (pending && !lifetime.signal.aborted) publish() })
  }
  const sessionChanged = (id: SessionId, debounce: boolean): void => {
    if (lifetime.signal.aborted) return
    queued.sessions.add(id)
    if (!debounce || sessionEventDebounceMs <= 0) { publish(); return }
    if (debounceTimer !== undefined) return
    debounceTimer = setTimeout(() => { debounceTimer = undefined; publish() }, sessionEventDebounceMs)
  }
  ctx.on('workspace/catalog-changed', (change) => {
    if (change === undefined) queued.full = true
    else if (change.kind === 'workspace') queued.workspaces.add(change.workspaceId)
    else queued.order ||= (change.kind satisfies 'order' | 'unchanged') === 'order'
    publish()
  })
  if (source !== undefined) {
    ctx.on('workspace/archive-changed', (_snapshot, id) => {
      if (id === undefined) queued.full = true
      else { queued.archived.add(id); queued.sessions.add(id) }
      publish()
    })
    ctx.on('session/created', (session) => { sessionChanged(session.id, false) })
    ctx.on('session/disposed', (session) => { sessionChanged(session.id, false) })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'user/message' || event.type === 'assistant/message'
        || event.type === 'session/title' || event.type === 'turn/end') sessionChanged(session.id, true)
    })
  }
  ctx.effect(() => async () => {
    clearDebounce()
    clearTimeout(retryTimer)
    baseline = undefined
    lifetime.abort()
    try { reader?.dispose() } finally { await work }
  }, 'gateway-runtime: Workspace catalog publication')
  publish()
}
