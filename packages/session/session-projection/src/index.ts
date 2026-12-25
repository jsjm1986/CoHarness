/**
 * Session projections pair a registered host state with an optional client view.
 * The Session data owner folds committed events. This registry publishes validated
 * views and restores versioned checkpoints for both private and visible states.
 * A host that loads projections alone uses an isolated state registry.
 *
 * Whole-value event rule (load-bearing): a state-carrying log event MUST
 * carry the complete post-change state, never a bare delta — it keeps every
 * unit's transition trivially cheap and every served value self-describing.
 *
 * @module @deepseek-ai/dsh-session-projection
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { ZodType } from 'zod'
import { SessionLogOffset, SessionSeq, SessionStateRegistry } from '@deepseek-ai/dsh-session'
import type {
  ReadonlySessionData,
  Session,
  SessionStateEntry,
  SessionStateMeta,
  SessionEvent,
  SessionHeader,
  SessionSeqCursor,
} from '@deepseek-ai/dsh-session'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionProjections: SessionProjectionRegistry
  }
}

import type { SessionProjectionMap, SessionProjectionStateMap } from './types.ts'

export type { SessionProjectionMap, SessionProjectionStateMap } from './types.ts'

/**
 * One domain's state-driven computation unit: a pure synchronous fold plus
 * declarations and an optional client view — never an opaque getter. The framework drives
 * `apply` on every committed session event; the domain holds no
 * subscriptions and owns only the computation. All functions MUST be
 * synchronous (an async unit would tear the carriers' consistency cut), and
 * `state` MUST be plain JSON (the persisted-cache precondition).
 */
export interface ProjectionDefinition<
  K extends keyof SessionProjectionStateMap,
  S extends SessionProjectionStateMap[K] = SessionProjectionStateMap[K],
> {
  /** The projection key this unit owns (its `SessionProjectionStateMap` entry). */
  key: K
  /** Validates persisted state before it seeds a fold. */
  stateSchema: ZodType<S>
  /**
   * Initialize state from the Session header and its inherited event count.
   * Both arguments are required, including for a log with no inherited events.
   * @param header - immutable metadata for the Session being projected.
   * @param inheritedEventCount - exact fork-inherited prefix length.
   * @returns the initial state.
   */
  init(header: SessionHeader, inheritedEventCount: SessionLogOffset): NoInfer<S>
  /**
   * Return the same reference for unrelated events. After first publication an
   * unchanged state reference lets the registry skip computing the view.
   * @param state - the state covering all prior events.
   * @param event - the next committed session event.
   * @returns the next state (same reference when the event is not the unit's).
   */
  apply(state: NoInfer<S>, event: SessionEvent): NoInfer<S>
  /** Client view. Omit for host-only units. */
  wire?: K extends keyof SessionProjectionMap ? {
    /** Validates the wire payload before it leaves the host. */
    viewSchema: ZodType<SessionProjectionMap[K]>
    /**
     * State → wire payload (the read-side projection). During the live drive,
     * raw results are compared by `Object.is`; object-valued views should
     * reuse their reference when an internal-only state change is not visible.
     * @param state - the current state.
     * @returns the whole current value for this unit's key.
     */
    view(state: NoInfer<S>): SessionProjectionMap[K]
  } : never
  /**
   * Persisted-cache invalidation version: bump whenever the serialized state fields or the
   * fold semantics change, so persisted `(sessionId, key, ver, seq, val)`
   * rows from an older unit are discarded instead of being forward-applied
   * into garbage. Non-negative integer.
   */
  stateVersion: number
}

/**
 * A unit publishes its first observed value and subsequent changes to the raw
 * view reference. The listener receives the validated value and the inclusive
 * last sequence number of the committed event or atomic batch.
 */
export type ProjectionChangeListener = (
  session: Session,
  key: Extract<keyof SessionProjectionMap, string>,
  value: unknown,
  seq: SessionSeq,
) => void

/**
 * Change feed for a committed event or atomic batch. Each visible unit
 * publishes its first observed value and subsequent raw view changes.
 * `changes` holds one entry per such unit in registration order, each with the
 * unit's `key` and its schema-validated view as `val`. The final included event supplies `seq`.
 */
export type ProjectionEventChangeListener = (
  session: Session,
  changes: readonly { readonly key: Extract<keyof SessionProjectionMap, string>; readonly val: unknown }[],
  seq: SessionSeq,
) => void

/**
 * Registration-set change listener invoked when a client-visible projection
 * enters (`0 -> 1` references) or leaves (`1 -> 0` references) the active set.
 * @param key - the projection key that entered or left the active set.
 * @param caller - the Cordis context whose registration or withdrawal caused the transition.
 */
export type ProjectionRegistrationChangeListener = (
  key: Extract<keyof SessionProjectionMap, string>,
  caller: Context,
) => void

/**
 * One read cut over every registered client-visible unit. A failed unit
 * retains its accepted prefix at the sequence recorded in its metadata.
 */
export interface ProjectionSnapshot {
  /** Last event in the selected log cut, or -1 for an empty log. */
  asOfSeq: SessionSeqCursor
  /** Whole client value at each unit's accepted prefix. */
  values: Partial<SessionProjectionMap>
  /** Host-only progress, including units without a wire view. */
  meta: Record<string, SessionStateMeta>
  /** First failed visible fold. Inspect property presence because the thrown value may be undefined. */
  error?: unknown
}

/**
 * One unit's checkpoint: its internal state (plain JSON by the unit
 * contract), the seq of the last event folded into it, and the unit
 * `stateVersion` that produced it — the persisted projection-cache row
 * `(sessionId, key, ver, seq, val)` minus the two outer keys. A row is
 * never authoritative, only a fold shortcut: `restore` discards it on a
 * version mismatch or when it claims events past the stored log end.
 */
export interface ProjectionCheckpointRow {
  /** The registering unit's `stateVersion` at fold time. */
  ver: number
  /** Seq of the last event folded into `val`; -1 for the empty log. */
  seq: SessionSeqCursor
  /** The unit's internal state — plain JSON per the unit contract. */
  val: unknown
}

/** Checkpoint rows keyed by projection key (one session's persisted cache value). */
export type ProjectionCheckpoint = Record<string, ProjectionCheckpointRow>

/** Type-erased unit view the drive machinery works with (the registration contract already proved the typed form). */
interface ErasedDefinition {
  key: string
  stateSchema: { parse(value: unknown): unknown }
  init(header: SessionHeader, inheritedEventCount: SessionLogOffset): unknown
  apply(state: unknown, event: SessionEvent): unknown
  wire: { viewSchema: { parse(value: unknown): unknown }; view(state: unknown): unknown } | undefined
  stateVersion: number
}

/** Client comparisons never advance on a host read or checkpoint. */
interface PublishedView {
  readonly state: unknown
  readonly raw: unknown
}

/**
 * One live registration: the unit plus its per-session cells (dropped whole
 * once the last registrant releases it).
 *
 * `refs` exists because one unit definition already serves every session — the
 * cells are keyed by `Session` — while the registrants are now per-session:
 * an agent preset mounts the same tool package once per agent, so N sessions
 * on one preset register the same key N times. Without a count the first
 * registrant would own the disposer, and its session ending would strip the
 * projection from every other live session.
 */
interface Registration {
  readonly def: ErasedDefinition
  readonly cells: WeakMap<Session, PublishedView>
  /**
   * Live registrants sharing this unit. `0` marks a released predecessor: the
   * entry leaves live drives, restores, and client snapshots while
   * `checkpoint()` keeps serving each Session's last cell until the key
   * registers again; a released cell stays at its last accepted prefix.
   */
  refs: number
}

/** Convert a log offset to the inclusive cursor immediately before it. */
function cursorBefore(offset: SessionLogOffset): SessionSeqCursor {
  return offset === 0 ? -1 : SessionSeq(offset - 1)
}

/**
 * The projection registry shares host state with the Session data owner.
 * Reads catch up each requested unit independently, leaving the last published
 * view intact for comparison. An event or atomic batch publishes at most one
 * change per visible key. Each registering fiber owns one reference to a unit.
 * Its last withdrawal removes the key from future client snapshots.
 */
export class SessionProjectionRegistry extends Service {
  private readonly states: SessionStateRegistry
  private readonly registrations = new Map<string, Registration>()
  private readonly listeners = new Set<ProjectionChangeListener>()
  private readonly eventListeners = new Set<ProjectionEventChangeListener>()
  private readonly registrationListeners = new Set<ProjectionRegistrationChangeListener>()
  /** Bumps when the set of registered projection keys changes. */
  private registrationRevision = 0

  /**
   * Create and install the registry as `ctx.sessionProjections`.
   * @param ctx - Cordis context that owns the service.
   */
  constructor(ctx: Context) {
    super(ctx, 'sessionProjections')
    // The SSH helper hosts projections without a Session Store. Keep those folds local.
    const data = ctx.get('sessionData')
    this.states = data?.states ?? new SessionStateRegistry()
    ctx.on('session/created', (session) => {
      if (session.seq === 0) this.states.advance(session.readonlyView(), ctx)
    })
    ctx.on('session/event', (session, event) => {
      if (data === undefined) this.states.advance(session.readonlyView(), ctx)
      if (event.seq === session.seq - 1) this.publishView(session, event)
    })
  }

  /**
   * Registration-set revision used by read-model caches that retain snapshots.
   * Value changes remain keyed by the session event sequence; this revision
   * only changes when a client-visible or host-only key is added or removed.
   * @returns the current registration-set revision.
   */
  get revision(): number {
    return this.registrationRevision
  }

  /**
   * Register one domain's unit on the calling fiber. Registrations with the
   * same key and `stateVersion` share the unit and its cached cells. Each lasts
   * until its disposer runs or its fiber unloads. Subsequent drives and
   * snapshots omit the key only after the last registration ends.
   * @param definition - key, state schema, pure unit functions, and stateVersion.
   * @returns a disposer that releases this registration.
   */
  register<
    K extends keyof SessionProjectionMap,
    S extends SessionProjectionStateMap[K],
  >(
    definition: Omit<ProjectionDefinition<K, S>, 'wire'> & {
      wire: NonNullable<ProjectionDefinition<K, S>['wire']>
    },
  ): () => void
  /**
   * Register one host-only unit. Its state is omitted from client snapshots
   * and always checkpointed like every other unit.
   * @param definition - key, state schema, pure unit functions, and stateVersion.
   * @returns the exact disposer that unregisters this unit.
   */
  register<
    K extends Exclude<keyof SessionProjectionStateMap, keyof SessionProjectionMap>,
    S extends SessionProjectionStateMap[K],
  >(
    definition: Omit<ProjectionDefinition<K, S>, 'wire'>,
  ): () => void
  register<K extends keyof SessionProjectionStateMap, S extends SessionProjectionStateMap[K]>(
    definition: ProjectionDefinition<K, S>,
  ): () => void {
    const wire = definition.wire as {
      viewSchema: ZodType
      view(state: S): unknown
    } | undefined
    const erased: ErasedDefinition = {
      key: definition.key,
      stateSchema: definition.stateSchema,
      init: (header, inheritedEventCount) => definition.init(header, inheritedEventCount),
      apply: (state, event) => definition.apply(state as S, event),
      wire: wire === undefined
        ? undefined
        : { viewSchema: wire.viewSchema, view: state => wire.view(state as S) },
      stateVersion: definition.stateVersion,
    }
    if (!Number.isSafeInteger(definition.stateVersion) || definition.stateVersion < 0) {
      throw new Error(`session projection ${JSON.stringify(definition.key)} stateVersion must be a non-negative integer, got ${String(definition.stateVersion)}`)
    }
    const caller = this.ctx
    const dispose = caller.effect(function* (this: SessionProjectionRegistry) {
      const key = erased.key
      yield this.states.register(caller, erased)
      const existing = this.registrations.get(key)
      if (existing === undefined || existing.refs === 0) {
        this.registrations.set(key, { def: erased, cells: new WeakMap(), refs: 1 })
        this.registrationRevision += 1
        if (erased.wire !== undefined) {
          this.notifyRegistrationChanged(key as Extract<keyof SessionProjectionMap, string>, caller)
        }
      } else {
        existing.refs += 1
      }
      yield () => {
        const live = this.registrations.get(key)
        /* v8 ignore next -- the disposer runs once per successful registration, so the entry it counted is still here */
        if (live === undefined) return
        live.refs -= 1
        if (live.refs === 0) {
          this.registrationRevision += 1
          if (live.def.wire !== undefined) {
            this.notifyRegistrationChanged(key as Extract<keyof SessionProjectionMap, string>, caller)
          }
        }
      }
    }.bind(this), 'sessionProjections.register()')
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous cleanup; keep the Cordis disposer so effects can adopt it.
    return dispose
  }

  /**
   * Subscribe to each visible unit's first observed value and subsequent raw
   * view changes. The calling fiber owns this subscription.
   * @param listener - receives each changed key once at the final sequence of a committed event or atomic batch.
   * @returns the exact disposer that unsubscribes.
   */
  onChanged(listener: ProjectionChangeListener): () => void {
    const dispose = this.ctx.effect(() => {
      this.listeners.add(listener)
      return () => {
        this.listeners.delete(listener)
      }
    }, 'sessionProjections.onChanged()')
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous cleanup; keep the Cordis disposer so effects can adopt it.
    return dispose
  }

  /**
   * Subscribe to grouped changes after per-key listeners. An atomic append batch
   * produces a single notification at its final sequence number. If a view or
   * per-key listener throws, the group still includes changes recorded so far.
   * @param listener - receives each nonempty group of first values and later raw view changes in registration order.
   * @returns the exact disposer that unsubscribes.
   */
  onEventChanged(listener: ProjectionEventChangeListener): () => void {
    const dispose = this.ctx.effect(() => {
      this.eventListeners.add(listener)
      return () => {
        this.eventListeners.delete(listener)
      }
    }, 'sessionProjections.onEventChanged()')
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous cleanup; keep the Cordis disposer so effects can adopt it.
    return dispose
  }

  /**
   * Subscribe to client-visible projection registration changes (first registration or last withdrawal).
   * @param listener - invoked with the changed key and registering context after the active wire-visible key set changes.
   * @returns the exact disposer that unsubscribes.
   */
  onRegistrationChanged(listener: ProjectionRegistrationChangeListener): () => void {
    const dispose = this.ctx.effect(() => {
      this.registrationListeners.add(listener)
      return () => {
        this.registrationListeners.delete(listener)
      }
    }, 'sessionProjections.onRegistrationChanged()')
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous cleanup; keep the Cordis disposer so effects can adopt it.
    return dispose
  }

  private notifyRegistrationChanged(key: Extract<keyof SessionProjectionMap, string>, caller: Context): void {
    for (const listener of this.registrationListeners) listener(key, caller)
  }

  /**
   * Read one unit's current host state without computing unrelated views.
   * The returned value is live; callers must not mutate it.
   * @param session - the session whose state is read.
   * @param key - the registered unit key.
   * @returns current state, or `undefined` when the key is not registered.
   * @throws the failed transition's original error when the unit has stopped.
   */
  stateOf<K extends keyof SessionProjectionStateMap>(
    session: Session,
    key: K,
  ): SessionProjectionStateMap[K] | undefined {
    const registration = this.registrations.get(key)
    if (registration === undefined || registration.refs === 0) return undefined
    const entry = this.states.getState(session.readonlyView(), key)
    if (entry?.meta.error) throw entry.error
    return entry?.value as SessionProjectionStateMap[K] | undefined
  }

  /**
   * Read visible values and host-only progress at one log cut. A stopped
   * fold contributes its last accepted value and never suppresses another unit.
   * @param subject - live Session or its read-only log.
   * @param keys - selected registered keys, omitted to read all active keys.
   * @returns host diagnostics and the schema-checked client values.
   */
  getProjections(subject: Session | ReadonlySessionData, keys?: readonly string[] | ReadonlySet<string>): ProjectionSnapshot {
    const data = 'readonlyView' in subject ? subject.readonlyView() : subject
    const selected = keys === undefined ? undefined : new Set(keys)
    const snapshot: ProjectionSnapshot = { asOfSeq: cursorBefore(data.seq), values: {}, meta: {} }
    for (const [key, registration] of this.registrations) {
      if (registration.refs === 0 || (selected !== undefined && !selected.has(key))) continue
      const entry = this.states.getState(data, key)
      if (entry !== undefined) this.addView(snapshot, registration.def, entry)
    }
    return snapshot
  }

  /**
   * Read all registered projections and their progress at the current log end.
   * @param session - Session whose current projections are requested.
   * @returns the same host snapshot as getProjections(session).
   */
  snapshot(session: Session): ProjectionSnapshot {
    return this.getProjections(session)
  }

  private addView(snapshot: ProjectionSnapshot, def: ErasedDefinition, entry: SessionStateEntry): void {
    snapshot.meta[def.key] = entry.meta
    if (def.wire === undefined) return
    const values: Record<string, unknown> = snapshot.values
    values[def.key] = def.wire.viewSchema.parse(def.wire.view(entry.value))
    if (entry.meta.error && !Object.hasOwn(snapshot, 'error')) snapshot.error = entry.error
  }

  /**
   * Clone the last accepted state of every versioned unit, including private
   * units registered directly with Session data. Released units keep their
   * last known sequence number until a new registration replaces the unit.
   * @param session - the session whose unit states are checkpointed.
   * @returns one row per live key, plus one per released key with a cell for this Session.
   */
  checkpoint(session: Session): ProjectionCheckpoint {
    const rows: ProjectionCheckpoint = {}
    const { states, meta } = this.states.getStates(session.readonlyView())
    for (const [key, progress] of Object.entries(meta)) {
      if (progress.stateVersion === undefined) continue
      rows[key] = { ver: progress.stateVersion, seq: progress.seq, val: structuredClone(states[key]) }
    }
    return rows
  }

  /**
   * The stored seq a {@link restore} tail read over `checkpoint` must start
   * at: one event BELOW the lowest usable watermark (a row is usable when
   * its `ver` matches the live unit's `stateVersion`; an absent or mismatched row
   * pulls the floor to `0` — that key must refold the full log). The
   * one-below anchor is load-bearing: the tail then proves how far the
   * stored log still extends, so {@link restore} can detect a log that
   * shrank below a row's watermark (crash-repair truncation) instead of
   * serving the stale row as current — an empty tail read from the anchor
   * yields an end below every watermark and the restore rejects for a full
   * re-read.
   * @param checkpoint - persisted rows for one session (possibly stale or empty).
   * @returns the seq to hand the persistence `readFrom`, or `undefined`
   *   when no unit is registered (no read needed — {@link restore} would
   *   serve empty values regardless).
   */
  restoreFloor(checkpoint: ProjectionCheckpoint): SessionLogOffset | undefined {
    let floor: number | undefined
    for (const [key, version] of this.states.persistedVersions()) {
      const row = checkpoint[key]
      const need = row !== undefined && row.ver === version
        ? Math.max(row.seq + 1, 0)
        : 0
      floor = floor === undefined ? need : Math.min(floor, need)
    }
    return floor === undefined ? undefined : SessionLogOffset(Math.max(floor - 1, 0))
  }

  /**
   * View a checkpoint's rows without any log read: for every registered
   * client-visible unit whose row's `ver` matches, serve the schema-validated
   * `view` of the schema-validated stored state; mismatched, malformed, or absent rows leave their key
   * absent (a cold or listing consumer treats it as not-yet-available and a
   * fuller read path refolds it). The zero-I/O rung of the read ladder —
   * values are as stale as their rows, never wrong.
   * @param checkpoint - persisted rows for one session (possibly stale or empty).
   * @param keys - optional wire keys to view.
   * @param exactSeq - when supplied, every selected active wire unit must have a valid row at this sequence.
   * @returns the usable wire values, or an empty object when an exact cut is unavailable.
   */
  viewCheckpoint(
    checkpoint: ProjectionCheckpoint,
    keys?: readonly Extract<keyof SessionProjectionMap, string>[],
    exactSeq?: number,
  ): Partial<SessionProjectionMap> {
    const values: Record<string, unknown> = {}
    const selected = keys === undefined ? undefined : new Set<string>(keys)
    for (const registration of this.registrations.values()) {
      if (registration.refs === 0) continue
      const def = registration.def
      if (def.wire === undefined) continue
      if (selected !== undefined && !selected.has(def.key)) continue
      const row = checkpoint[def.key]
      if (row === undefined || row.ver !== def.stateVersion || (exactSeq !== undefined && row.seq !== exactSeq)) {
        if (exactSeq !== undefined) return {}
        continue
      }
      let state: unknown
      try {
        state = def.stateSchema.parse(row.val)
      } catch {
        if (exactSeq !== undefined) return {}
        continue
      }
      values[def.key] = def.wire.viewSchema.parse(def.wire.view(state))
    }
    return values
  }

  /**
   * Cold read: fold every persisted unit over a stored log suffix, seeding
   * each from its checkpoint row when usable — the one read recipe (cached
   * state + forward tail replay + `view`) applied without a live `Session`.
   * Call with the events returned by a persistence
   * `readFrom(id, restoreFloor(checkpoint))` and that same floor as
   * `baseSeq`; the floor's one-below anchor makes the supplied end honest,
   * so a shrunk log is detected here. A row is usable iff its
   * `ver` matches the live unit's `stateVersion`, it does not predate `baseSeq`
   * (`seq >= baseSeq - 1`), and it does not claim events past the
   * supplied end (`seq <= endSeq`); an unusable row is discarded
   * and its key refolds from `init` — which is only sound over the full
   * log, so a discarded row with `baseSeq > 0` throws (the caller re-reads
   * from seq 0, e.g. after a crash-repair truncation shrank the log below
   * a row's watermark).
   * @param checkpoint - persisted rows for one session (possibly stale or empty).
   * @param events - the stored events with `seq >= baseSeq`, in seq order.
   * @param baseSeq - the seq `events` starts at (its first event's seq when non-empty).
   * @param header - immutable metadata for the Session being restored.
   * @param inheritedEventCount - exact fork-inherited prefix length supplied to unit initialization.
   * @returns the snapshot cut at the supplied log end (`asOfSeq` is the last
   *   supplied event's seq, `baseSeq - 1` for an empty tail) plus the
   *   refreshed checkpoint rows at that cut, ready for a durable write-back.
   */
  restore(
    checkpoint: ProjectionCheckpoint,
    events: readonly SessionEvent[],
    baseSeq: SessionLogOffset,
    header: SessionHeader,
    inheritedEventCount: SessionLogOffset,
  ):
  { snapshot: ProjectionSnapshot; checkpoint: ProjectionCheckpoint } {
    return this.restoreAt(checkpoint, events, baseSeq, header, inheritedEventCount)
  }

  private restoreAt(
    checkpoint: ProjectionCheckpoint,
    events: readonly SessionEvent[],
    baseSeq: SessionLogOffset,
    header: SessionHeader,
    inheritedEventCount: SessionLogOffset,
    data?: ReadonlySessionData,
  ): { snapshot: ProjectionSnapshot; checkpoint: ProjectionCheckpoint } {
    const endSeq = events.at(-1)?.seq ?? cursorBefore(baseSeq)
    const snapshot: ProjectionSnapshot = { asOfSeq: endSeq, values: {}, meta: {} }
    const refreshed: ProjectionCheckpoint = {}
    this.states.restoreBatch(checkpoint, header, inheritedEventCount, events, baseSeq, data, (key, version, entry) => {
      const registration = this.registrations.get(key)
      if (registration !== undefined && registration.refs > 0) this.addView(snapshot, registration.def, entry)
      refreshed[key] = { ver: version, seq: entry.meta.seq, val: entry.value }
    })
    return { snapshot, checkpoint: refreshed }
  }

  /**
   * Restore an exact cut and install its states on the supplied prepared Session.
   * A later publication reuses these cells; ordinary live reads and event drive
   * advance any constructor-owned suffix exactly once.
   * @param session - exact prepared Session that owns the restored log prefix.
   * @param checkpoint - persisted rows for this Session lifecycle.
   * @param events - exact events at the observation cut.
   * @param baseSeq - first supplied event sequence.
   * @returns all projection values at the supplied cut.
   */
  hydrate(
    session: Session,
    checkpoint: ProjectionCheckpoint,
    events: readonly SessionEvent[],
    baseSeq: SessionLogOffset,
  ): ProjectionSnapshot {
    return this.restoreAt(
      checkpoint, events, baseSeq, session.header, session.inheritedEventCount, session.readonlyView(),
    ).snapshot
  }

  /**
   * Publish at the committed log watermark. An early read may already have
   * advanced every fold, so only this pass updates the comparison baseline.
   */
  private publishView(session: Session, event: SessionEvent): void {
    const observed = this.listeners.size > 0 || this.eventListeners.size > 0
    const changes: { key: Extract<keyof SessionProjectionMap, string>; val: unknown }[] = []
    const data = session.readonlyView()
    try {
      for (const registration of this.registrations.values()) {
        const { def, cells } = registration
        if (registration.refs === 0 || def.wire === undefined) continue
        if (!observed) {
          cells.delete(session)
          continue
        }
        const entry = this.states.getState(data, def.key)
        if (entry === undefined || entry.meta.error) continue
        const previous = cells.get(session)
        if (previous !== undefined && Object.is(previous.state, entry.value)) continue
        const raw = def.wire.view(entry.value)
        if (previous !== undefined && Object.is(previous.raw, raw)) {
          cells.set(session, { state: entry.value, raw })
          continue
        }
        const value = def.wire.viewSchema.parse(raw)
        cells.set(session, { state: entry.value, raw })
        const key = def.key as Extract<keyof SessionProjectionMap, string>
        changes.push({ key, val: value })
        for (const listener of this.listeners) listener(session, key, value, event.seq)
      }
    } finally {
      if (changes.length > 0) {
        for (const listener of this.eventListeners) listener(session, changes, event.seq)
      }
    }
  }
}

export default SessionProjectionRegistry
