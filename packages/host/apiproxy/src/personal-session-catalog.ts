/** Reconcile a personal session.list observation against live and persisted Session metadata. @module */

import { isDeepStrictEqual } from 'node:util'
import { symbols, type Context } from '@deepseek-ai/cordis'
import { CollaborationError, collaborationOf, type CollaborationAuthority } from '@deepseek-ai/dsh-collaboration'
import type { Session, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import SessionPersistence, { SessionPersistenceReadError, type SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import type { PersonalSessionCatalogReader, SessionListMetadata, SessionSummary } from './api/index.ts'

/** One materialized header. Header-only persistence implementations cannot certify incremental reads. */
interface CatalogSnapshot {
  readonly header: SessionHeader
  readonly revision?: SessionPersistenceRevision
  readonly content?: SessionListMetadata
}

/** Inputs and read outcomes shared with the session.list selector. */
export interface SessionCatalogSelection {
  readonly persistence: SessionPersistence | undefined
  readonly live: readonly Session[]
  readonly snapshots: readonly CatalogSnapshot[]
  readonly verifiedBodies: Set<SessionId>
  readonly attachedVisible: Set<SessionId>
  readonly retry: Set<SessionId>
  readonly retainVerifiedSummaries: boolean
}

/**
 * Read the provider's ordered directory, including compatible header-only providers.
 * @param persistence - the currently composed provider.
 * @param signal - caller's cancellation.
 * @returns the ordered materialized headers and any available source revisions.
 */
export async function readCatalogSnapshots(persistence: SessionPersistence, signal?: AbortSignal): Promise<CatalogSnapshot[]> {
  return typeof persistence.listSnapshots === 'function'
    ? persistence.listSnapshots(signal)
    : (await persistence.listHeaders(signal)).map(header => ({ header }))
}

interface RowSource {
  live?: symbol
  seq?: number
  running?: boolean
  snapshot?: CatalogSnapshot
  checkpoint?: object | undefined
  restriction?: string | undefined
  sourcePosition?: number
  updatedAt?: number | undefined
  attachedVisible?: boolean | undefined
  retry?: boolean | undefined
}

interface Observation {
  sources: readonly unknown[]
  rows: Map<SessionId, RowSource>
  order: readonly SessionId[]
}

function original<T extends object>(value: T): T
function original<T extends object>(value: T | undefined): T | undefined
function original<T extends object>(value: T | undefined): T | undefined {
  return (value as { [symbols.original]?: T } | undefined)?.[symbols.original] ?? value
}

function sameSources(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.every((value, index) => value === right[index])
}

function sameRow(previous: RowSource, next: RowSource): boolean {
  return previous.retry !== true && previous.live === next.live && previous.seq === next.seq
    && previous.running === next.running && previous.restriction === next.restriction
    && previous.checkpoint === next.checkpoint && previous.snapshot?.revision === next.snapshot?.revision
    && isDeepStrictEqual(previous.snapshot?.header, next.snapshot?.header)
    && isDeepStrictEqual(previous.snapshot?.content, next.snapshot?.content)
}

/** Restore the stable attached-then-persisted source order within equal timestamps. */
function orderedIds(live: readonly Session[], snapshots: readonly CatalogSnapshot[], rows: Map<SessionId, RowSource>,
  baseline: Observation | undefined, selected: readonly SessionSummary[]): readonly SessionId[] {
  const natural: Array<{ id: SessionId; updatedAt: number }> = []
  let unchanged = baseline !== undefined
  function place(id: SessionId, attached: boolean): void {
    const row = rows.get(id)
    if (row?.updatedAt === undefined || row.attachedVisible !== attached) return
    row.sourcePosition = natural.length
    natural.push({ id, updatedAt: row.updatedAt })
    if (unchanged) {
      const before = baseline?.rows.get(id)
      if (before?.sourcePosition !== row.sourcePosition || before.updatedAt !== row.updatedAt) unchanged = false
    }
  }
  for (const session of live) place(session.id, true)
  for (const { header } of snapshots) place(header.id, false)
  if (baseline === undefined) return Object.freeze(selected.map(item => item.sessionId))
  if (unchanged && natural.length === baseline.order.length) return baseline.order
  natural.sort((a, b) => b.updatedAt - a.updatedAt)
  return natural.length === baseline.order.length && natural.every(({ id }, index) => id === baseline.order[index])
    ? baseline.order : Object.freeze(natural.map(({ id }) => id))
}

/** A probed body is reusable only if its source still matches after the read. */
async function confirmBodies(
  selection: SessionCatalogSelection, rows: Map<SessionId, RowSource>, persistence: SessionPersistence,
  readDirectory: (signal: AbortSignal) => Promise<readonly CatalogSnapshot[]>, signal: AbortSignal,
): Promise<void> {
  const ids = selection.verifiedBodies
  if (ids.size === 0) return
  const raw = original(persistence)
  const checkOne = typeof raw.readRevision === 'function'
    && (raw.readRevision !== SessionPersistence.prototype.readRevision || raw.revision !== SessionPersistence.prototype.revision)
  try {
    if (ids.size === 1 && checkOne) {
      const [id] = ids
      if (id !== undefined && await persistence.readRevision(id, signal) !== rows.get(id)?.snapshot?.revision) selection.retry.add(id)
    } else {
      const current = new Map((await readDirectory(signal)).map(row => [row.header.id, row]))
      for (const id of ids) {
        const snapshot = rows.get(id)?.snapshot
        const after = current.get(id)
        if (after?.revision !== snapshot?.revision || !isDeepStrictEqual(after?.header, snapshot?.header)) selection.retry.add(id)
      }
    }
  } catch {
    signal.throwIfAborted()
    // A completed body still serves this listing. A failed source check cannot certify a later one.
    for (const id of ids) selection.retry.add(id)
  }
}

type SelectRows = (signal: AbortSignal, authority: CollaborationAuthority | undefined,
  selection?: SessionCatalogSelection) => Promise<SessionSummary[]>

/**
 * Own one publisher's scalar facts between serial observations. Source ordering breaks timestamp ties.
 * @param ctx - Host scope owning the session, persistence, projection and authority services.
 * @param owner - ApiProxy lifetime shared by its local readers.
 * @param select - the same row selector and final authorization check as session.list.
 * @returns the publisher-owned reader, released at scope disposal.
 */
export function openPersonalSessionCatalog(ctx: Context, owner: AbortSignal, select: SelectRows): PersonalSessionCatalogReader {
  const lifetime = new AbortController()
  const incarnations = new WeakMap<Session, symbol>()
  let previous: Observation | undefined
  let listing: { provider: object; read: (signal?: AbortSignal) => Promise<CatalogSnapshot[]> } | undefined
  let busy = false
  function dispose(): void {
    lifetime.abort()
    previous = undefined
    listing = undefined
    owner.removeEventListener('abort', dispose)
  }
  owner.throwIfAborted()
  owner.addEventListener('abort', dispose, { once: true })
  return {
    async read(dirtyIds, cancellation) {
      if (busy) throw new Error('personal Session catalogue read is already in progress')
      busy = true
      try {
        lifetime.signal.throwIfAborted()
        const collaboration = collaborationOf(ctx)
        const authority = collaboration?.capture()
        const signals = [lifetime.signal]
        if (cancellation !== undefined) signals.push(cancellation)
        if (authority !== undefined) signals.push(authority.signal)
        const signal = AbortSignal.any(signals)
        signal.throwIfAborted()
        const audience = original(collaboration)
        const assertAudience = (): void => {
          signal.throwIfAborted()
          if (original(collaborationOf(ctx)) !== audience) throw new CollaborationError('gateway-unavailable')
        }
        if (authority !== undefined) {
          previous = undefined
          listing = undefined
          const items = await select(signal, authority)
          assertAudience()
          return { kind: 'full', items, removed: [], order: Object.freeze(items.map(row => row.sessionId)) }
        }
        const persistence = ctx.get('sessionPersistence')
        const projections = ctx.get('sessionProjections')
        const cache = ctx.get('sessionProjectionCache')
        const admission = ctx.get('agentExecutionAdmission')
        const sources = [original(persistence), original(projections), projections?.revision, original(cache)]
        const live = ctx.sessions.list()
        const rows = new Map<SessionId, RowSource>()
        for (const session of live) {
          let incarnation = incarnations.get(session)
          if (incarnation === undefined) {
            incarnation = Symbol()
            incarnations.set(session, incarnation)
          }
          rows.set(session.id, { live: incarnation, seq: session.seq, running: ctx.agents.get(session.id)?.status === 'running' })
        }
        const provider = original(persistence)
        if (provider !== listing?.provider) {
          previous = undefined
          listing = persistence === undefined || provider === undefined ? undefined : {
            provider,
            read: typeof persistence.openSnapshotListing === 'function' ? persistence.openSnapshotListing()
              : signal => readCatalogSnapshots(persistence, signal),
          }
        }
        const snapshots = await listing?.read(signal) ?? []
        signal.throwIfAborted()
        let certified = (persistence === undefined || typeof persistence.listSnapshots === 'function')
          && (projections === undefined || Number.isSafeInteger(projections.revision))
          && (cache === undefined || typeof cache.checkpointRevision === 'function')
        for (const snapshot of snapshots) {
          const id = snapshot.header.id
          const row = rows.get(id) ?? {}
          if (snapshot.revision === undefined || row.snapshot !== undefined) certified = false
          row.snapshot = snapshot
          if (certified && cache !== undefined && !snapshot.header.isSeeded) {
            try { row.checkpoint = cache.checkpointRevision(id) }
            catch { certified = false } // A closed checkpoint store has no reusable read witness.
          }
          rows.set(id, row)
        }
        const baseline = certified && dirtyIds !== undefined && previous !== undefined && sameSources(previous.sources, sources)
          ? previous : undefined
        const changed = new Set(dirtyIds)
        for (const [id, row] of rows) {
          const before = baseline?.rows.get(id)
          if (before?.updatedAt !== undefined && !changed.has(id)) row.restriction = admission?.restriction(id)?.code
          if (before === undefined || !sameRow(before, row)) changed.add(id)
          else {
            row.updatedAt = before.updatedAt
            row.attachedVisible = before.attachedVisible
          }
        }
        const selection: SessionCatalogSelection = {
          persistence,
          live: baseline === undefined ? live : live.filter(session => changed.has(session.id)),
          snapshots: baseline === undefined ? snapshots : snapshots.filter(snapshot => changed.has(snapshot.header.id)),
          verifiedBodies: new Set(),
          attachedVisible: new Set(),
          retry: new Set(),
          retainVerifiedSummaries: !certified,
        }
        const items = await select(signal, authority, selection)
        if (certified && persistence !== undefined && listing !== undefined) {
          await confirmBodies(selection, rows, persistence, listing.read, signal)
        }
        assertAudience()
        const selected = new Map(items.map(item => [item.sessionId, item]))
        for (const id of changed) {
          const row = rows.get(id)
          if (row === undefined) continue
          const item = selected.get(id)
          row.updatedAt = item?.updatedAt
          row.restriction = item?.executionRestriction
          row.attachedVisible = selection.attachedVisible.has(id)
          row.retry = selection.retry.has(id)
        }
        const order = orderedIds(live, snapshots, rows, baseline, items)
        const removed = baseline?.order.filter(id => rows.get(id)?.updatedAt === undefined) ?? []
        const active = [
          original(ctx.get('sessionPersistence')), original(ctx.get('sessionProjections')),
          ctx.get('sessionProjections')?.revision, original(ctx.get('sessionProjectionCache')),
        ]
        if (!sameSources(sources, active)) {
          throw new SessionPersistenceReadError('dependency', 'Session catalogue sources changed during the read')
        }
        previous = certified ? { rows, order, sources } : undefined
        return { kind: baseline === undefined ? 'full' : 'changes', items, removed, order }
      } finally { busy = false }
    },
    dispose,
  }
}
