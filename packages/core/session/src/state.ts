/**
 * Session-owned host state. The registry folds committed events independently
 * of whether a client consumes a view or a checkpoint is written.
 * @module @deepseek-ai/dsh-session/state
 */

import type { Context } from '@deepseek-ai/cordis'
import { formatThrownValue } from '@deepseek-ai/dsh-util-values'
import { SessionSeq } from './types.ts'
import type { SessionEvent, SessionHeader, SessionLogOffset, SessionSeqCursor } from './types.ts'
import type { ReadonlySessionData } from './index.ts'

/** One pure synchronous fold, optionally persisted as a versioned checkpoint. */
export interface SessionStateDefinition<S> {
  readonly key: string
  readonly init: (header: SessionHeader, inheritedEventCount: SessionLogOffset) => S
  readonly apply: (state: S, event: SessionEvent) => S
  readonly stateVersion?: number
  readonly stateSchema?: { parse(value: unknown): S }
}

/** Progress of one fold. A stopped unit keeps its last accepted value and cursor. */
export interface SessionStateMeta {
  readonly seq: SessionSeqCursor
  readonly stateVersion: number | undefined
  readonly registered: boolean
  readonly error: boolean
}

/** One host-only state read, preserving even an explicitly thrown undefined. */
export interface SessionStateEntry {
  readonly value: unknown
  readonly meta: SessionStateMeta
  readonly error?: unknown
}

/** Host state at a log cut, with the first failed fold's thrown value when present. */
export interface SessionStateSnapshot {
  readonly asOfSeq: SessionSeqCursor
  readonly states: Record<string, unknown>
  readonly meta: Record<string, SessionStateMeta>
  readonly error?: unknown
}

/** A checkpoint stores only the successfully folded prefix. */
export interface SessionStateRow {
  readonly ver: number
  readonly seq: SessionSeqCursor
  readonly val: unknown
}

interface StateCell {
  value: unknown
  seq: SessionSeqCursor
  failure?: { readonly error: unknown }
}

interface Registration {
  readonly definition: SessionStateDefinition<unknown>
  readonly cells: WeakMap<ReadonlySessionData, StateCell>
  refs: number
}

function applyEvent(def: SessionStateDefinition<unknown>, cell: StateCell, event: SessionEvent): void {
  try {
    cell.value = def.apply(cell.value, event)
  } catch (error: unknown) {
    cell.failure = { error }
    return
  }
  cell.seq = event.seq
}

function readCell(registration: Registration, cell: StateCell): SessionStateEntry {
  return {
    value: cell.value,
    meta: {
      seq: cell.seq,
      stateVersion: registration.definition.stateVersion,
      registered: registration.refs > 0,
      error: cell.failure !== undefined,
    },
    ...cell.failure,
  }
}

/** One registry per Session data owner. Detached projection-only hosts use an isolated registry. */
export class SessionStateRegistry {
  private readonly registrations = new Map<string, Registration>()

  /**
   * Share a key at one state version until the final owner withdraws it.
   * @param ctx - context owning this registration.
   * @param definition - state initializer, transition and optional checkpoint schema and version.
   * @returns the owning effect's disposer.
   */
  register<S>(ctx: Context, definition: SessionStateDefinition<S>): () => Promise<void> {
    const { key, stateVersion, stateSchema } = definition
    if ((stateVersion === undefined) !== (stateSchema === undefined)) {
      throw new Error(`session state "${key}" needs both stateVersion and stateSchema for persistence`)
    }
    if (stateVersion !== undefined && (!Number.isSafeInteger(stateVersion) || stateVersion < 0)) {
      throw new Error(`session state "${key}" stateVersion must be a non-negative integer, got ${String(stateVersion)}`)
    }
    const existing = this.registrations.get(key)
    if (existing !== undefined && existing.refs > 0 && existing.definition.stateVersion !== stateVersion) {
      throw new Error(`session state key "${key}" is already registered at stateVersion ${String(existing.definition.stateVersion)}; refusing to share it with stateVersion ${String(stateVersion)}`)
    }
    return ctx.effect(() => {
      const current = existing === undefined || existing.refs === 0
        ? {
          definition: {
            key,
            ...stateVersion === undefined ? {} : { stateVersion },
            ...stateSchema === undefined ? {} : { stateSchema },
            init: definition.init.bind(definition),
            apply: (state: unknown, event: SessionEvent) => definition.apply(state as S, event),
          },
          cells: new WeakMap<ReadonlySessionData, StateCell>(),
          refs: 0,
        }
        : existing
      this.registrations.set(key, current)
      current.refs += 1
      return () => { current.refs -= 1 }
    }, 'sessionData.register()')
  }

  /**
   * Advance all active units. Each failing unit reports once, even when a read first sees the failure.
   * @param data - immutable read access to the committed log.
   * @param ctx - context receiving stopped-unit diagnostics.
   */
  advance(data: ReadonlySessionData, ctx: Context): void {
    for (const [key, registration] of this.registrations) {
      if (registration.refs === 0) continue
      const cell = this.cellFor(registration, data)
      if (cell.failure !== undefined && !this.warned.has(cell)) {
        this.warned.add(cell)
        ctx.logger.warn(`session "${data.header.id}" state "${key}" stopped at seq ${cell.seq}: ${formatThrownValue(cell.failure.error)}`)
      }
    }
  }

  private readonly warned = new WeakSet<StateCell>()

  /**
   * Read one fold without evaluating unrelated units or client views.
   * @param data - current Session log.
   * @param key - requested state key.
   * @returns the last accepted prefix, or undefined for a missing key.
   */
  getState(data: ReadonlySessionData, key: string): SessionStateEntry | undefined {
    const registration = this.registrations.get(key)
    if (registration === undefined) return undefined
    const cell = registration.refs > 0 ? this.cellFor(registration, data) : registration.cells.get(data)
    return cell === undefined ? undefined : readCell(registration, cell)
  }

  /**
   * Read active states and any retained cells whose last owner withdrew.
   * @param data - current Session log.
   * @param keys - selected state keys, omitted to read every key.
   * @returns current log cursor, per-unit watermarks and the first stopped-unit failure.
   */
  getStates(data: ReadonlySessionData, keys?: readonly string[] | ReadonlySet<string>): SessionStateSnapshot {
    const states = Object.create(null) as Record<string, unknown>
    const meta = Object.create(null) as Record<string, SessionStateMeta>
    let failure: StateCell['failure']
    for (const key of keys ?? this.registrations.keys()) {
      const entry = this.getState(data, key)
      if (entry === undefined) continue
      states[key] = entry.value
      meta[key] = entry.meta
      if (entry.meta.error) failure ??= { error: entry.error }
    }
    return { asOfSeq: data.seq === 0 ? -1 : SessionSeq(data.seq - 1), states, meta, ...failure }
  }

  /**
   * List every active persistent unit, including those registered without a projection.
   * @returns the state versions that a checkpoint must satisfy to skip earlier events.
   */
  persistedVersions(): ReadonlyMap<string, number> {
    const versions = new Map<string, number>()
    for (const [key, { refs, definition }] of this.registrations) {
      if (refs > 0 && definition.stateVersion !== undefined) versions.set(key, definition.stateVersion)
    }
    return versions
  }

  /**
   * Restore one fold over a contiguous log suffix. A full log allows a bad cache row
   * to be discarded and retried from init independently of all other units.
   * @param key - registered state key.
   * @param row - candidate checkpoint, omitted for a cold fold.
   * @param header - exact Session lifecycle.
   * @param inheritedEventCount - number of inherited events.
   * @param events - ordered events from baseSeq.
   * @param baseSeq - start of the supplied suffix.
   * @param data - when supplied, attach the folded cell to this prepared Session.
   * @returns the restored prefix and progress of this key.
   */
  restore(
    key: string, row: SessionStateRow | undefined, header: SessionHeader, inheritedEventCount: SessionLogOffset,
    events: readonly SessionEvent[], baseSeq: SessionLogOffset, data?: ReadonlySessionData,
  ): SessionStateEntry {
    const candidate = this.stageRestore(key, row, header, inheritedEventCount, events, baseSeq, data)
    candidate.publish?.()
    return candidate.entry
  }

  /**
   * Restore all active versioned units at one cut. A rejected view discards every
   * candidate from this attempt so a retry can fold the authoritative log.
   * @param checkpoint - candidate state rows by unit key.
   * @param header - exact Session lifecycle.
   * @param inheritedEventCount - number of inherited events.
   * @param events - ordered events from baseSeq.
   * @param baseSeq - start of the supplied suffix.
   * @param data - prepared Session whose cells advance only after every view succeeds, or undefined for a detached read.
   * @param visit - synchronously consume one entry, throwing to reject the batch.
   */
  restoreBatch(
    checkpoint: Readonly<Record<string, SessionStateRow>>, header: SessionHeader, inheritedEventCount: SessionLogOffset,
    events: readonly SessionEvent[], baseSeq: SessionLogOffset, data: ReadonlySessionData | undefined,
    visit: (key: string, version: number, entry: SessionStateEntry) => undefined,
  ): void {
    const pending: (() => void)[] = []
    for (const [key, version] of this.persistedVersions()) {
      const candidate = this.stageRestore(key, checkpoint[key], header, inheritedEventCount, events, baseSeq, data)
      visit(key, version, candidate.entry)
      if (candidate.publish !== undefined) pending.push(candidate.publish)
    }
    for (const publish of pending) publish()
  }

  private stageRestore(
    key: string, row: SessionStateRow | undefined, header: SessionHeader, inheritedEventCount: SessionLogOffset,
    events: readonly SessionEvent[], baseSeq: SessionLogOffset, data: ReadonlySessionData | undefined,
  ): { entry: SessionStateEntry; publish?: () => void } {
    const registration = this.registrations.get(key)
    if (registration === undefined || registration.refs === 0) throw new Error(`unregistered session state "${key}"`)
    const def = registration.definition
    const end = events.at(-1)?.seq ?? baseSeq - 1
    const current = data === undefined ? undefined : registration.cells.get(data)
    if (current !== undefined && current.seq === end && current.failure === undefined) return { entry: readCell(registration, current) }
    let cell: StateCell | undefined
    if (row !== undefined && row.ver === def.stateVersion && row.seq >= baseSeq - 1 && row.seq <= end
      && def.stateSchema !== undefined) {
      try {
        cell = { value: def.stateSchema.parse(row.val), seq: row.seq }
      } catch (error: unknown) {
        if (baseSeq > 0) throw error
      }
    }
    const fold = (candidate: StateCell): StateCell => {
      for (let index = candidate.seq + 1 - baseSeq; index < events.length; index += 1) {
        const event = events[index]
        if (event === undefined || event.seq !== baseSeq + index) {
          throw new Error(`session projection "${key}" cannot restore across missing seq ${baseSeq + index}`)
        }
        applyEvent(def, candidate, event)
        if (candidate.failure !== undefined) break
      }
      return candidate
    }
    if (cell !== undefined) {
      fold(cell)
      if (cell.failure !== undefined && baseSeq === 0) cell = undefined
    }
    if (cell === undefined) {
      if (baseSeq > 0) {
        throw new Error(`session projection "${key}" cannot restore from seq ${baseSeq}: its checkpoint row is missing, version-mismatched, or beyond the supplied log end; re-read from seq 0`)
      }
      cell = fold({ value: def.init(header, inheritedEventCount), seq: -1 })
    }
    const entry = readCell(registration, cell)
    if (data === undefined) return { entry }
    const restored = cell
    return {
      entry,
      publish: () => {
        // A synchronous view can read the live state while validating the batch.
        const latest = registration.cells.get(data)
        if (latest === undefined || latest.seq < restored.seq) registration.cells.set(data, restored)
      },
    }
  }

  private cellFor(registration: Registration, data: ReadonlySessionData): StateCell {
    const def = registration.definition
    let cell = registration.cells.get(data)
    if (cell === undefined) {
      cell = { value: def.init(data.header, data.inheritedEventCount), seq: -1 }
      registration.cells.set(data, cell)
    }
    const through = data.seq
    while (cell.failure === undefined && cell.seq + 1 < through) {
      const seq = SessionSeq(cell.seq + 1)
      const event = data.eventAt(seq)
      if (event === undefined || event.seq !== seq) {
        throw new Error(`session state "${def.key}" cannot advance across missing seq ${seq}`)
      }
      applyEvent(def, cell, event)
    }
    return cell
  }
}
