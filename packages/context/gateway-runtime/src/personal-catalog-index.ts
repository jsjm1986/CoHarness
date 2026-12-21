/** Ordered, keyed snapshots for a personal Runtime's acknowledged Workspace directory. @module */
import { isDeepStrictEqual } from 'node:util'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionSummary } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { Workspace } from '@deepseek-ai/dsh-workspace'

type WorkspaceRow = Pick<Workspace, 'path' | 'title' | 'createdAt' | 'updatedAt'> & { workspaceId: Workspace['id']; sessionIds: SessionId[] }
type Conversation = Pick<SessionSummary, 'sessionId' | 'updatedAt' | 'blank' | 'cwd' | 'sshTarget' | 'visibleContentSeq'> & {
  title?: string
  lastPromptAt?: number
}

/**
 * Snapshot one Workspace and its current ordered membership.
 * @param item - current registry entity.
 * @returns published fields detached from mutable registry collections.
 */
export function workspaceRow(item: Workspace): WorkspaceRow {
  return { workspaceId: item.id, path: item.path, title: item.title, sessionIds: [...item.sessionIds],
    createdAt: item.createdAt, updatedAt: item.updatedAt }
}

/**
 * Select fields exposed by the personal conversation directory.
 * @param summary - current Host list projection for one readable Session.
 * @param archived - settled Workspace archive membership.
 * @returns the published personal root, or undefined for a filtered Session.
 */
export function conversationRow(summary: SessionSummary, archived: ReadonlySet<SessionId>): Conversation | undefined {
  if (summary.parentSessionId !== undefined || summary.origin === 'subagent' || archived.has(summary.sessionId)) return undefined
  return { sessionId: summary.sessionId, updatedAt: summary.updatedAt, blank: summary.blank,
    ...(summary.sshTarget === undefined ? {} : { sshTarget: summary.sshTarget }),
    ...(summary.cwd === undefined ? {} : { cwd: summary.cwd }),
    ...(typeof summary.projections?.values.title === 'string' ? { title: summary.projections.values.title } : {}),
    ...(summary.visibleContentSeq === undefined ? {} : { visibleContentSeq: summary.visibleContentSeq }),
    ...(summary.projections?.values.sessionListMetadata?.lastPromptAt == null ? {}
      : { lastPromptAt: summary.projections.values.sessionListMetadata.lastPromptAt }) }
}

/** A complete publication in the order observed by the owning Runtime. */
export interface CatalogRows { items: WorkspaceRow[]; conversations?: Conversation[] }

/** Ordered keyed puts, drops, and keys to place at the front before the remaining keys. */
export interface RowChanges<Row> { put?: Row[]; drop?: string[]; first?: string[] }

function orderedPrefix<T extends string>(natural: readonly T[], ordered: readonly T[]): T[] {
  let prefix = ordered.length
  for (let i = natural.length - 1; i >= 0 && prefix > 0; i--) {
    if (natural[i] === ordered[prefix - 1]) prefix--
  }
  return ordered.slice(0, prefix)
}

/**
 * Compare complete observations when a source cannot identify individual changes.
 * @param before - acknowledged rows.
 * @param after - newly enumerated rows.
 * @param id - identity of one row.
 * @returns changed values, removals and ordering, or undefined for matching observations.
 */
export function changedRows<T>(before: readonly T[], after: readonly T[], id: (row: T) => string): RowChanges<T> | undefined {
  const previous = new Map(before.map(row => [id(row), row]))
  const next = new Set(after.map(id))
  const put = after.filter(row => !isDeepStrictEqual(previous.get(id(row)), row))
  const drop = [...previous.keys()].filter(key => !next.has(key))
  const ordered = after.map(id)
  const natural = [...previous.keys()].filter(key => next.has(key)).concat(ordered.filter(key => !previous.has(key)))
  const first = orderedPrefix(natural, ordered)
  return put.length || drop.length || first.length ? {
    ...(put.length ? { put } : {}), ...(drop.length ? { drop } : {}), ...(first.length ? { first } : {}),
  } : undefined
}

function changedBytes<T>(previous: ReadonlyMap<string, T>, changes: RowChanges<T> | undefined, key: (row: T) => string): number {
  let bytes = 0
  for (const row of changes?.put ?? []) {
    const old = previous.get(key(row))
    bytes += Buffer.byteLength(JSON.stringify(row)) - (old === undefined ? 0 : Buffer.byteLength(JSON.stringify(old)))
  }
  for (const id of changes?.drop ?? []) {
    const old = previous.get(id)
    if (old !== undefined) bytes -= Buffer.byteLength(JSON.stringify(old))
  }
  return bytes
}

/** The acknowledged projection stores each keyed row once. Host order may include archived and non-root Sessions. */
export class PersonalCatalogIndex {
  private readonly conversations = new Map<string, Conversation>()
  private readonly workspaces = new Map<string, WorkspaceRow>()
  private visibleOrder: SessionId[] = []
  private rowBytes = 0

  constructor(rows: CatalogRows, readonly archive: Set<SessionId>, private sourceOrder: readonly SessionId[] | undefined) {
    for (const row of rows.items) {
      this.workspaces.set(row.workspaceId, row)
    }
    for (const row of rows.conversations ?? []) {
      this.conversations.set(row.sessionId, row)
      this.visibleOrder.push(row.sessionId)
    }
  }

  /**
   * Materialize the directory for a complete publication or source reconciliation.
   * @returns a complete snapshot in the Host's authoritative order.
   */
  rows(): CatalogRows & { conversations: Conversation[] } {
    const conversations = this.visibleOrder.map((id) => {
      const row = this.conversations.get(id)
      if (row === undefined) throw new Error(`Personal directory order refers to absent Session ${id}`)
      return row
    })
    return { items: [...this.workspaces.values()], conversations }
  }

  private framingBytes(revision: number): number {
    const commas = Math.max(0, this.workspaces.size - 1) + Math.max(0, this.conversations.size - 1)
    return Buffer.byteLength(JSON.stringify({ revision, items: [], conversations: [] })) + commas
  }

  /**
   * Retain the complete request size recorded by the transport.
   * @param revision - wire revision.
   * @param bytes - actual UTF-8 size of the complete request body.
   */
  recordFullBytes(revision: number, bytes: number): void {
    this.rowBytes = bytes - this.framingBytes(revision)
  }

  /**
   * Carry the encoded size through a complete source observation using only its differences.
   * @param previous - last acknowledged directory.
   * @param items - workspace rows changed by a complete observation.
   * @param conversations - conversation rows changed by that observation.
   */
  inheritBytes(previous: PersonalCatalogIndex, items: RowChanges<WorkspaceRow> | undefined,
    conversations: RowChanges<Conversation> | undefined): void {
    this.rowBytes = previous.rowBytes + changedBytes(previous.workspaces, items, row => row.workspaceId)
      + changedBytes(previous.conversations, conversations, row => row.sessionId)
  }

  /**
   * Compare full and delta wire sizes without encoding unchanged rows.
   * @param revision - proposed wire revision.
   * @returns exact complete UTF-8 JSON body size.
   */
  fullBytes(revision: number): number {
    return this.framingBytes(revision) + this.rowBytes
  }

  /**
   * Replace registry membership and order after a catalog-wide notification.
   * @param items - complete current registry order.
   * @returns changed Workspace rows, removed keys and order.
   */
  replaceWorkspaces(items: WorkspaceRow[]): RowChanges<WorkspaceRow> | undefined {
    const previous = [...this.workspaces.values()]
    const change = changedRows(previous, items, row => row.workspaceId)
    if (change !== undefined) {
      this.rowBytes += changedBytes(this.workspaces, change, row => row.workspaceId)
      this.workspaces.clear()
      for (const row of items) this.workspaces.set(row.workspaceId, row)
    }
    return change
  }

  /**
   * Apply individual registry changes in their existing positions.
   * @param rows - selected existing Workspace rows, each known to retain its durable order.
   * @returns the changed Workspace values, or false if registry membership needs a complete reading.
   */
  updateWorkspaces(rows: WorkspaceRow[]): RowChanges<WorkspaceRow> | undefined | false {
    const put: WorkspaceRow[] = []
    for (const row of rows) {
      const previous = this.workspaces.get(row.workspaceId)
      if (previous === undefined) return false
      if (isDeepStrictEqual(previous, row)) continue
      this.rowBytes += Buffer.byteLength(JSON.stringify(row)) - Buffer.byteLength(JSON.stringify(previous))
      this.workspaces.set(row.workspaceId, row)
      put.push(row)
    }
    return put.length ? { put } : undefined
  }

  /**
   * Apply observed Session changes and the Host's order.
   * @param selected - all changed or removed personal rows. An absent value removes that Session.
   * @param order - the complete source's ordered Session IDs, reused by identity while unchanged.
   * @returns changed rows and the required ordered prefix, or false if duplicate or missing keys require a full observation.
   */
  updateConversations(selected: ReadonlyMap<SessionId, Conversation | undefined>,
    order: readonly SessionId[]): RowChanges<Conversation> | false | undefined {
    const put: Conversation[] = [], drop: SessionId[] = [], added: SessionId[] = []
    for (const [id, row] of selected) {
      const previous = this.conversations.get(id)
      if (row === undefined) {
        if (previous !== undefined) {
          this.conversations.delete(id)
          this.rowBytes -= Buffer.byteLength(JSON.stringify(previous))
          drop.push(id)
        }
      } else if (!isDeepStrictEqual(previous, row)) {
        if (previous === undefined) added.push(id)
        this.rowBytes += Buffer.byteLength(JSON.stringify(row)) - (previous === undefined ? 0 : Buffer.byteLength(JSON.stringify(previous)))
        this.conversations.set(id, row)
        put.push(row)
      }
    }
    let first: SessionId[] = []
    if (order !== this.sourceOrder || added.length || drop.length) {
      const ordered = order.filter(id => this.conversations.has(id))
      if (ordered.length !== this.conversations.size || new Set(ordered).size !== ordered.length) return false
      const natural = this.visibleOrder.filter(id => this.conversations.has(id)).concat(added)
      first = orderedPrefix(natural, ordered)
      this.visibleOrder = ordered
      this.sourceOrder = order
    }
    return put.length || drop.length || first.length ? {
      ...(put.length ? { put } : {}), ...(drop.length ? { drop } : {}), ...(first.length ? { first } : {}),
    } : undefined
  }
}
