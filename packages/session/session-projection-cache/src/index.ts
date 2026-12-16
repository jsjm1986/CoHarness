/**
 * Persisted projection cache (`ctx.sessionProjectionCache`): durable
 * checkpoints of every projection unit's state, one record per session on
 * the `session_projcache` domain (`per-record` layout — the shipped json
 * backend stores one document per session under its root). Reads and writes
 * share ONE coherent state: the domain's in-memory tables serve every read
 * synchronously, and each write lands on the domain's write chain (durability
 * first, then memory), so a read can never observe a disk write the memory
 * has not applied, or a memory value the disk does not hold. The cache is a
 * fold shortcut, never an authority: a row
 * is possibly stale (its `seq` says how stale) but never wrong, so every
 * write path is fail-soft (a lost write costs a longer tail replay on the
 * next cold read) and a `ver` mismatch discards the row instead of migrating
 * it. Design authority: the session-projection RFC
 * (.agents/notes/proposed/architecture/2026-07-27-session-projection-and-command-log.md).
 * @module @deepseek-ai/dsh-session-projection-cache
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import { isJsonValue, SessionId, SessionLogOffset, snapshotJsonValue } from '@deepseek-ai/dsh-session'
import type {
  Session,
  SessionEvent,
  SessionHeader,
} from '@deepseek-ai/dsh-session'
import type {
  ProjectionCheckpoint,
  ProjectionSnapshot,
  SessionProjectionMap,
} from '@deepseek-ai/dsh-session-projection'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { projectionCacheDomainSpec } from './spec.ts'
import type { CheckpointIdentity, CheckpointRecord } from './spec.ts'

/** Complete identity written by the current cache generation. */
type CurrentCheckpointIdentity = CheckpointIdentity & {
  formatVersion: number
  isSeeded: boolean
  inheritedEventCount: SessionLogOffset
}

const PREDECESSOR_TITLE_KEY = 'title' as Extract<keyof SessionProjectionMap, string>

export { checkpointIdentity, checkpointRecord, checkpointRow, projectionCacheDomainSpec } from './spec.ts'
export type { CheckpointIdentity, CheckpointRecord } from './spec.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionProjectionCache: SessionProjectionCache
  }
}

/**
 * Plugin config. Both throttle triggers are deployment choices with no
 * universally correct value, so the composition states them explicitly
 * (cordis.yml); the three mandatory write points (session creation,
 * `turn/end`, and session disposal) are policy, not tunables, and always
 * fire.
 */
export interface Config {
  /** Committed events per session that force a durable checkpoint write between mandatory points. */
  writeEveryEvents: number
  /** Longest time (milliseconds) a dirty checkpoint may stay unwritten between mandatory points. */
  writeIntervalMs: number
}

export const Config: z<Config> = z.object({
  writeEveryEvents: z.natural().min(1).required(),
  writeIntervalMs: z.natural().min(1).required(),
})

/** Per-session write-behind bookkeeping (live sessions only; dropped at retire). */
interface DirtyState {
  /** Committed events since the last durable write. */
  pending: number
  /** Interval trigger armed at the first dirty event after a clean write. */
  timer: ReturnType<typeof setTimeout> | undefined
}

/**
 * The persisted projection cache service. Opens the `session_projcache`
 * domain at init, checkpoints live sessions on a throttled write-behind
 * (count/interval triggers from {@link Config}) plus three mandatory points —
 * session creation, `turn/end`, and session disposal (the live-to-cold
 * moment) — and serves cached rows for a session header. Background checkpoint
 * failures log a warning and leave the cache stale until a later successful
 * write. Explicit `write(session)` calls reject on storage failure.
 */
export class SessionProjectionCache extends Service {
  static inject = ['storageDomain', 'sessionProjections', 'sessions']

  static Config: z<Config> = Config

  private readonly recordTokens = new WeakMap<CheckpointRecord, object>()
  private table?: KvTable<SessionId, CheckpointRecord>
  private encodedTable?: KvTable<SessionId, CheckpointRecord>
  private readonly dirty = new Map<Session, DirtyState>()
  private readonly pending = new Set<Promise<undefined>>()
  private closing = false
  // Writes suspend inside `sessions.flush`, so two writes for one session can
  // be in flight at once (creation's write overlapping a turn/end write, for
  // example). The write chain orders puts by arrival, not by trigger, so an
  // older cut could land last and erase fresher rows. The epoch counter lets
  // each write recognize that a newer write started while it awaited and skip
  // publishing its stale cut.
  private readonly writeEpochs = new WeakMap<Session, number>()

  constructor(ctx: Context, public config: Config) {
    super(ctx, 'sessionProjectionCache')
  }

  /** Open the domain and install the write-behind listeners. */
  protected async [Service.init](): Promise<void> {
    const domain = await this.ctx.storageDomain.open(projectionCacheDomainSpec, () => this.drain())
    this.ctx.effect(() => () => domain.close(), 'sessionProjectionCache.domainClose')
    this.table = domain.table('sessions')
    this.encodedTable = domain.table('encoded_sessions')
    this.installWritePath()
  }

  /**
   * Identify this session's current in-memory checkpoint without viewing or retaining any unit state.
   * A replacement or deletion invalidates the previous identity even when the log revision is unchanged.
   * @param id - the session whose checkpoint is being observed.
   * @returns an opaque identity scoped to this cache instance, or undefined for an absent checkpoint.
   */
  checkpointRevision(id: SessionId): object | undefined {
    const record = this.storedRecord(id)
    if (record === undefined) return undefined
    let token = this.recordTokens.get(record)
    if (token === undefined) {
      token = {}
      this.recordTokens.set(record, token)
    }
    return token
  }

  /**
   * The stored record for one session, accepted only when its bound log
   * identity matches `expected`. A session id names a slot, not a lifecycle:
   * a recreated id or a persistence store swapped under a surviving cache
   * must not let an old record seed state folded from an unrelated log.
   * Synchronous from the domain's in-memory state — the same state every
   * write mutated, so a read can never go around the write chain to the
   * medium.
   * @param id - the session whose record is read.
   * @param expected - the log identity the caller holds (live or stored header).
   * @returns the identity-matching record, or `undefined` (absent or unrelated).
   */
  private recordFor(id: SessionId, expected: CurrentCheckpointIdentity): CheckpointRecord | undefined {
    const record = this.storedRecord(id)
    if (record === undefined) return undefined
    return identityMatches(record.identity, expected) ? record : undefined
  }

  /**
   * The zero-I/O listing read: whole values viewed straight from the stored
   * rows (version-matching keys only), each cut carried with its watermark so
   * a client value store can seed under its higher-seq-wins rule — as stale
   * as the last durable checkpoint but never wrong, and never from an
   * unrelated log (the caller's header is the identity witness). Fresher
   * paths (the history tail baseline) supersede these values whenever a
   * session is actually opened.
   * @param meta - the listed session's header (identity witness; no log read).
   * @param inheritedEventCount - exact inherited prefix length that completes
   * the checkpoint identity.
   * @param keys - optional projection keys required by the caller's audience.
   * @param exactSeq - require every active wire unit in this selection at the specified committed cut.
   * @returns the cut (`asOfSeq` = lowest served-row watermark), or
   *   `undefined` when no usable row exists for this lifecycle.
   */
  cachedSnapshot(
    meta: SessionHeader,
    inheritedEventCount: SessionLogOffset,
    keys?: readonly Extract<keyof SessionProjectionMap, string>[],
    exactSeq?: number,
  ): ProjectionSnapshot | undefined {
    const record = this.recordFor(meta.id, identityOf(meta, inheritedEventCount))
    if (record === undefined) return undefined
    return this.viewRecord(record, keys, exactSeq)
  }

  /**
   * Read only a predecessor checkpoint's title as a zero-I/O listing hint.
   *
   * The authoritative Session header supplies the lifecycle identity. A cache
   * checkpoint can lag that log but cannot lead it because writes flush the
   * log first, so a matching predecessor title is a genuine (possibly stale)
   * fact from this Session. The registry still requires the current title
   * projection's row version and schema. No other predecessor projection is
   * exposed: format normalization can change their current meaning, and the
   * strict {@link cachedSnapshot} / hydration paths continue to reject them.
   * @param meta - authoritative listed Session header.
   * @param inheritedEventCount - exact inherited cut completing the lifecycle identity.
   * @returns a title-only checkpoint view with `asOfSeq: -1`, or `undefined`
   *   when the record is current, newer, unrelated, missing, or incompatible
   *   with the title unit. The sentinel avoids reusing a sequence that a
   *   cardinality-changing Session migration may have remapped.
   */
  cachedPredecessorTitle(
    meta: SessionHeader,
    inheritedEventCount: SessionLogOffset,
  ): ProjectionSnapshot | undefined {
    const expected = identityOf(meta, inheritedEventCount)
    const record = this.storedRecord(meta.id)
    if (record === undefined || !predecessorIdentityMatches(record.identity, expected)) return undefined
    const title = this.viewRecord(record, [PREDECESSOR_TITLE_KEY])
    if (title === undefined) return undefined
    const progress = title.meta[PREDECESSOR_TITLE_KEY]
    if (progress === undefined) return undefined
    return { ...title, asOfSeq: -1, meta: { [PREDECESSOR_TITLE_KEY]: { ...progress, seq: -1 } } }
  }

  /** View selected wire rows and bind them to their lowest served watermark. */
  private viewRecord(
    record: CheckpointRecord,
    keys?: readonly Extract<keyof SessionProjectionMap, string>[],
    exactSeq?: number,
  ): ProjectionSnapshot | undefined {
    const values = this.ctx.sessionProjections.viewCheckpoint(record.rows, keys, exactSeq)
    const servedKeys = Object.keys(values)
    if (servedKeys.length === 0) return undefined
    // The block carries ONE cut: the lowest served watermark is the seq every
    // value is at least current as of (under-claiming is safe under
    // higher-seq-wins; over-claiming would let a stale value outrank pushes).
    const firstKey = servedKeys[0] as string
    let asOfSeq = (record.rows[firstKey] as ProjectionCheckpoint[string]).seq
    const meta: ProjectionSnapshot['meta'] = {}
    for (const key of servedKeys) {
      const row = record.rows[key] as ProjectionCheckpoint[string]
      if (row.seq < asOfSeq) asOfSeq = row.seq
      meta[key] = { seq: row.seq, stateVersion: row.ver, registered: true, error: false }
    }
    return { asOfSeq, values, meta }
  }

  /**
   * Hydrate projection cells for an already-prepared Session without another
   * persistence read. The cache seeds matching rows; the supplied exact log
   * advances every unit to the observation cut. No checkpoint is written
   * because the logical observation may contain recovery events not yet durable.
   * @param session - exact unpublished Session retained by persistence.
   * @param events - exact logical event prefix represented by the observation.
   * @returns all projection values at the event cut.
   */
  hydratePrepared(
    session: Session,
    events: readonly SessionEvent[],
  ): ProjectionSnapshot {
    const record = this.recordFor(
      session.id,
      identityOf(session.header, session.inheritedEventCount),
    )
    if (record === undefined) {
      return this.ctx.sessionProjections.hydrate(session, {}, events, SessionLogOffset(0))
    }
    try {
      return this.ctx.sessionProjections.hydrate(
        session,
        record.rows,
        events,
        SessionLogOffset(0),
      )
    } catch {
      // Cached rows are disposable derived data. Retry from the exact log so a
      // stale schema cannot make a valid Session unreadable.
      return this.ctx.sessionProjections.hydrate(session, {}, events, SessionLogOffset(0))
    }
  }

  /**
   * Durably checkpoint a live Session using a detached registry cut. Replaces
   * the Session's stored record only after the log reaches that cut. Storage
   * failures reject the call.
   * @param session - the live session to checkpoint.
   * @returns resolution after durability and event emission.
   */
  write(session: Session): Promise<void> {
    return this.trackWrite(() => this.writeCheckpoint(session))
  }

  private async writeCheckpoint(session: Session): Promise<void> {
    const epoch = (this.writeEpochs.get(session) ?? 0) + 1
    this.writeEpochs.set(session, epoch)
    const rows = this.ctx.sessionProjections.checkpoint(session)
    this.markClean(session)
    // Durability barrier: the checkpoint cut was taken above, so flushing
    // AFTER it guarantees every event inside the cut is durably logged
    // before the cache row lands — a crash can leave the cache behind the
    // log (longer tail replay) but never ahead of it (phantom values folded
    // from events no stored log contains). At detach the store entry is
    // already gone; persistence's own retirement drain covers that path and
    // any residual overreach is caught by the cold read's anchored floor.
    if (this.ctx.sessions.get(session.id) === session) await this.ctx.sessions.flush(session)
    // A newer write started while this one awaited its flush; publishing this
    // cut now would overwrite fresher rows with stale ones.
    if (this.writeEpochs.get(session) !== epoch) return
    await this.put(
      session.id,
      identityOf(session.header, session.inheritedEventCount),
      rows,
      'detached',
    )
  }

  /**
   * Cold-read one session's projections from its complete log. Each unit is
   * seeded from the identity-checked cached rows — the registry skips `apply`
   * for the already-folded prefix (events at or below the row's `seq`) — and
   * the refreshed checkpoint is written back (fail-soft, fire-and-forget), so
   * the first cold read creates the cache row and later ones seed from it.
   * The caller supplies the complete log in seq order: this service never
   * consults the persistence layer.
   * @param meta - the stored session header (identity witness).
   * @param inheritedEventCount - exact inherited prefix length for projection initialization and identity.
   * @param events - the session's complete log, in seq order.
   * @returns the projection cut at the log end.
   */
  coldSnapshot(
    meta: SessionHeader,
    inheritedEventCount: SessionLogOffset,
    events: readonly SessionEvent[],
  ): ProjectionSnapshot {
    const identity = identityOf(meta, inheritedEventCount)
    const record = this.recordFor(meta.id, identity)
    const restore = (rows: ProjectionCheckpoint) =>
      this.ctx.sessionProjections.restore(rows, events, SessionLogOffset(0), meta, inheritedEventCount)
    let restored: ReturnType<typeof restore>
    try { restored = restore(record?.rows ?? {}) }
    catch (error: unknown) {
      if (record === undefined) throw error
      restored = restore({})
    }
    // Refresh the row so the next cold read seeds from it; fail-soft and
    // fire-and-forget — a failed write-back only costs a longer tail replay.
    void this.trackWrite(() => this.put(meta.id, identity, restored.checkpoint, 'borrowed')).catch((error: unknown) => {
      this.ctx.logger.warn(`session projection cache: cold-read write-back for "${meta.id}" failed (cache stays stale): ${String(error)}`)
    })
    return restored.snapshot
  }


  // --- write-behind (throttle + mandatory points) ---

  private installWritePath(): void {
    // Every committed event advances the dirty counter; turn/end is a
    // mandatory point (the durable value most reads want is the turn-final
    // one), count/interval throttle the in-turn stream.
    this.ctx.on('session/event', (session: Session, event: SessionEvent) => {
      if (this.closing) return
      if (event.type === 'turn/end') {
        void this.flushSoft(session, 'turn/end')
        return
      }
      const state = this.dirty.get(session) ?? { pending: 0, timer: undefined }
      this.dirty.set(session, state)
      state.pending += 1
      if (state.pending >= this.config.writeEveryEvents) {
        void this.flushSoft(session, 'count threshold')
        return
      }
      if (state.timer === undefined) {
        state.timer = this.armIntervalTimer(session)
      }
    })

    // Creation is the FIRST mandatory point: a session that never talks (a
    // forked child seeded with its ancestor's title, say) would otherwise
    // get its first row only at detach — so a crash, or a fork held live in
    // the store, would leave the seed-derived values (the title) unreadable
    // on the cold list. The creation write captures the seed-derived cut.
    this.ctx.on('session/created', (session: Session) => {
      void this.flushSoft(session, 'create')
    })

    // Detach (the live-to-cold moment): the final mandatory point. After
    // this write the cold-read ladder serves the session from the cache.
    // flushSoft's synchronous prefix reads and resets the dirty state, so
    // dropping it (timer already cleared by markClean) right after is safe.
    this.ctx.on('session/disposed', (session: Session) => {
      void this.flushSoft(session, 'detach')
      this.markClean(session)
      this.dirty.delete(session)
    })

  }

  private async drain(): Promise<void> {
    this.closing = true
    for (const state of this.dirty.values()) {
      if (state.timer !== undefined) clearTimeout(state.timer)
    }
    this.dirty.clear()
    await Promise.allSettled(this.pending)
  }

  private trackWrite(start: () => Promise<void>): Promise<void> {
    if (this.closing) return Promise.reject(new Error('session projection cache is closed'))
    const task = Promise.withResolvers<undefined>()
    this.pending.add(task.promise)
    void (async () => {
      try { await start(); task.resolve(undefined) }
      catch (error: unknown) { task.reject(error) }
      finally { this.pending.delete(task.promise) }
    })()
    return task.promise
  }

  /** Arm the interval write timer outside any active Agent initiator when the registry is open. */
  private armIntervalTimer(session: Session): ReturnType<typeof setTimeout> {
    const arm = () => setTimeout(() => {
      void this.flushSoft(session, 'interval')
    }, this.config.writeIntervalMs)
    const agents = this.ctx.get('agents')
    if (agents === undefined) return arm()
    try {
      return agents.withoutInitiator(arm)
    } catch {
      // AgentRegistry rejects new initiator scopes once unloading starts;
      // the cache still arms its own interval flush until the cache disposes.
      return arm()
    }
  }

  /**
   * One fail-soft durable checkpoint. Every caller has work by construction:
   * the throttle triggers only fire dirty (markClean clears the timer with
   * the counter) and the mandatory points write unconditionally.
   */
  private async flushSoft(session: Session, trigger: string): Promise<void> {
    try {
      await this.write(session)
    } catch (error) {
      this.ctx.logger.warn(`session projection cache: ${trigger} write for "${session.id}" failed (cache stays stale): ${String(error)}`)
    }
  }

  /** Reset one session's dirty bookkeeping (its checkpoint is being written). */
  private markClean(session: Session): void {
    const state = this.dirty.get(session)
    if (state === undefined) return
    state.pending = 0
    if (state.timer !== undefined) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
  }

  /** Transfer an owned checkpoint or detach a cold fold before queuing its durable write. */
  private async put(
    id: SessionId,
    identity: CheckpointIdentity,
    rows: ProjectionCheckpoint,
    ownership: 'detached' | 'borrowed',
  ): Promise<void> {
    let detached: ProjectionCheckpoint | undefined
    if (ownership === 'borrowed') detached = snapshotJsonValue(rows)
    else if (isJsonValue(rows)) detached = rows
    if (detached === undefined) {
      throw new TypeError('projection checkpoint is not losslessly JSON-serializable (a unit state violates the plain-JSON contract)')
    }
    const slot = this.checkpointSlot(id)
    await slot.table.put(slot.key, { identity, rows: detached as CheckpointRecord['rows'] })
  }

  private storedRecord(id: SessionId): CheckpointRecord | undefined {
    const slot = this.checkpointSlot(id)
    return slot.table.get(slot.key)
  }

  private checkpointSlot(id: SessionId): { table: KvTable<SessionId, CheckpointRecord>; key: SessionId } {
    /* v8 ignore next -- Service.init assigns both tables before publication. */
    if (this.table === undefined || this.encodedTable === undefined) throw new Error('session projection cache is not initialized')
    if (/^[a-zA-Z0-9_-]{1,240}$/u.test(id)) return { table: this.table, key: id }
    const key = SessionId(createHash('sha256').update(JSON.stringify(id)).digest('hex'))
    return { table: this.encodedTable, key }
  }
}

/** Project a header onto the identity fields a record is bound to. */
function identityOf(
  header: SessionHeader,
  inheritedEventCount: SessionLogOffset,
): CurrentCheckpointIdentity {
  const cut = SessionLogOffset(inheritedEventCount)
  if (!header.isSeeded && cut !== 0) {
    throw new Error('unseeded projection-cache identity inherited event count must be 0')
  }
  return {
    formatVersion: header.version,
    createdAt: header.createdAt,
    ...header.cwd === undefined ? {} : { cwd: header.cwd },
    isSeeded: header.isSeeded,
    inheritedEventCount: cut,
  }
}

/**
 * Whether a stored record's bound identity names the caller's lifecycle.
 * An absent format generation cannot prove the fold semantics and never
 * matches. Once the format matches, absent lineage fields (records admitted
 * via `compatibleVersions` predate them) read as the unseeded lineage: exact
 * for an unseeded caller, while a seeded caller fails the match.
 */
function identityMatches(stored: CheckpointIdentity, expected: CurrentCheckpointIdentity): boolean {
  return stored.formatVersion === expected.formatVersion
    && lifecycleIdentityMatches(stored, expected)
}

/** Match one predecessor cache record to the authoritative listed lifecycle. */
function predecessorIdentityMatches(
  stored: CheckpointIdentity,
  expected: CurrentCheckpointIdentity,
): boolean {
  const predecessor = stored.formatVersion === undefined
    || stored.formatVersion < expected.formatVersion
  return predecessor && lifecycleIdentityMatches(stored, expected)
}

/** Match the format-independent fields that distinguish one Session lifecycle. */
function lifecycleIdentityMatches(
  stored: CheckpointIdentity,
  expected: CurrentCheckpointIdentity,
): boolean {
  return stored.createdAt === expected.createdAt
    && stored.cwd === expected.cwd
    && (stored.isSeeded ?? false) === expected.isSeeded
    && (stored.inheritedEventCount ?? 0) === expected.inheritedEventCount
}

export default SessionProjectionCache
