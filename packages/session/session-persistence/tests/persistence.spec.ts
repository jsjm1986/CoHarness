import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import { isJsonValue, SessionDraftId } from '@deepseek-ai/dsh-session'
import { SessionFormatUnsupportedMigrationError } from '@deepseek-ai/dsh-session-format'
import { createUserMessage, freezeMessage, MessageId } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type {
  SessionEvent,
  SessionHeader,
  SessionLogOffset as SessionLogOffsetType,
} from '@deepseek-ai/dsh-session'
import {
  DEFAULT_PREPARED_SESSION_CACHE_SIZE, DEFAULT_WRITE_BATCH_MAX_DELAY_MS, MAX_WRITE_BATCH_DELAY_MS,
  SessionPersistence, SessionPersistenceRevision, PersistenceCoordinator,
  type PersistenceBackend, type SessionEventSuffix, type SessionInspection, type SessionPersistenceSnapshot,
  type SessionStorageMetadata, type StoredPrefix, type StoredSuffix,
  sessionContentMetadata,
} from '../src/index.ts'
import { runPersistenceContract, meta, oneTurnLog } from './legacy-contract.ts'
import { runCoordinatorContract, type CoordinatorFixture } from './coordinator-contract.ts'

/** The durable store shape: materialized sessions only (no lazy entries). */
type MemoryStore = Map<string, {
  meta: SessionHeader
  inheritedEventCount?: SessionLogOffsetType
  events: SessionEvent[]
}>

/** Test-store revision that changes for any metadata or event mutation. */
function memoryRevision(entry: {
  meta: SessionHeader
  inheritedEventCount?: SessionLogOffsetType
  events: SessionEvent[]
}): SessionPersistenceRevision {
  return SessionPersistenceRevision(JSON.stringify(entry))
}

/** An obsolete event fixture that emulates an untyped pre-change producer. */
function legacyHeaderDelta(seq = 0): SessionEvent {
  return {
    type: 'request/header-delta',
    seq,
    time: 1,
    data: { config: { model: 'legacy' } },
  } as unknown as SessionEvent
}

/** An unsupported named-mode fixture emulating an untyped producer. */
function legacyModeSet(seq = 0): SessionEvent {
  return {
    type: 'mode/set',
    seq,
    time: 1,
    data: { mode: 'plan' },
  } as unknown as SessionEvent
}

/** An obsolete full-header reason fixture from the removed delta codec. */
function legacyFallbackHeader(seq = 0): SessionEvent {
  return {
    type: 'request/header',
    seq,
    time: 1,
    data: { header: { config: { model: 'legacy' } }, reason: 'fallback' },
  } as unknown as SessionEvent
}

/** Optional plugin config: an EXTERNAL store shared across backend instances. */
interface MemoryConfig { store?: MemoryStore }

/** Test-only view of the coordinator containers whose retirement is the contract under test. */
interface CoordinatorInternals {
  states: Map<unknown, unknown>
  live: Map<unknown, {
    writes: { pending: unknown[]; active: Promise<void> | undefined; hasWork: boolean }
  }>
  chains: Map<unknown, unknown>
  retirements: Map<unknown, Promise<void>>
}

/**
 * Reference {@link PersistenceCoordinator} vehicle and abstract-service coverage, backed by a
 * dependency-free map with atomic writes and no torn-tail marker. Supplying the map lets multiple
 * instances share materialized sessions, the in-memory analogue of reload over one file/database;
 * durable behavior is covered by the JSONL and SQLite backends.
 */
class MemoryPersistence extends SessionPersistence implements PersistenceBackend<never> {
  override readonly supportsRawArtifacts = false

  override async materializeDetached(_id: SessionId): Promise<void> {}
  override async discardDetached(_id: SessionId): Promise<void> {}
  override listPending(): readonly SessionStorageMetadata[] { return [] }

  static inject = ['sessions']

  override readonly name = 'session-persistence-memory'

  /** The whole durable store: materialized sessions only (no lazy entries). */
  private store: MemoryStore
  private coordinator: PersistenceCoordinator<never>

  constructor(ctx: Context, config?: MemoryConfig) {
    super(ctx)
    // Assign the store BEFORE constructing the coordinator: the coordinator's
    // constructor installs the write path and synchronously seeds existing live
    // sessions through loadStored(), so store must exist first.
    this.store = config?.store ?? new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
    this.coordinator = new PersistenceCoordinator<never>(this.ctx, this)
  }

  // --- Service API (delegated to the coordinator) ---

  override locate(_meta: SessionHeader): undefined {
    return undefined
  }

  override createStored(m: SessionHeader, inheritedEventCount?: SessionLogOffsetType): Promise<void> {
    return this.coordinator.create(m, inheritedEventCount)
  }

  override append(id: SessionId, events: readonly SessionEvent[]): Promise<void> {
    return this.coordinator.append(id, events)
  }

  override prepare(id: SessionId, signal?: AbortSignal): ReturnType<PersistenceCoordinator['prepare']> {
    return this.coordinator.prepare(id, signal)
  }

  override load(id: SessionId): Promise<SessionInspection> {
    return this.coordinator.load(id).then(loaded => ({
      meta: loaded.meta,
      inheritedEventCount: loaded.inheritedEventCount,
      events: [...loaded.events],
    }))
  }

  override inspect(id: SessionId, signal?: AbortSignal): Promise<SessionInspection> {
    return this.coordinator.inspect(id, signal)
      .then(loaded => ({
        meta: loaded.meta,
        inheritedEventCount: loaded.inheritedEventCount,
        events: [...loaded.events],
      }))
  }


  override readFrom(id: SessionId, fromSeq: SessionLogOffsetType, signal?: AbortSignal): Promise<SessionEventSuffix> {
    return this.coordinator.readFrom(id, fromSeq, signal)
  }

  // --- PersistenceBackend hooks (the Map storage primitives) ---

  // A Map-backed store has no torn tails, so `tornMarker` is never set.
  async loadStored(id: SessionId): Promise<StoredPrefix<never> | undefined> {
    const entry = this.store.get(id)
    if (!entry) return undefined
    return {
      meta: structuredClone(entry.meta),
      inheritedEventCount: SessionLogOffset(entry.inheritedEventCount ?? 0),
      events: structuredClone(entry.events),
      revision: memoryRevision(entry),
    }
  }

  async readStoredRevision(id: SessionId): Promise<SessionPersistenceRevision | undefined> {
    const entry = this.store.get(id)
    return entry === undefined ? undefined : memoryRevision(entry)
  }

  async appendBatch(
    storage: SessionStorageMetadata,
    events: readonly SessionEvent[],
    _isMaterialized: boolean,
  ): Promise<void> {
    // Defense-in-depth: the coordinator already validates serializability, but a
    // durable store must reject non-JSON data at its own boundary too.
    for (const e of events) {
      if (!isJsonValue(e.data)) throw new Error(`event "${e.type}" carries non-JSON-serializable data`)
    }
    const { meta: m, inheritedEventCount } = storage
    const existing = this.store.get(m.id)
    if (!existing) {
      // The coordinator sends the first batch for materialization; later batches append.
      this.store.set(m.id, {
        meta: structuredClone(m),
        inheritedEventCount,
        events: structuredClone(events) as SessionEvent[],
      })
    } else {
      existing.events.push(...structuredClone(events) as SessionEvent[])
    }
  }

  materializeHeader(storage: SessionStorageMetadata): Promise<void> {
    const { meta: m, inheritedEventCount } = storage
    this.store.set(m.id, { meta: structuredClone(m), inheritedEventCount, events: [] })
    return Promise.resolve()
  }

  async commitRepair(
    storage: SessionStorageMetadata,
    _tornMarker: undefined,
    closers: readonly SessionEvent[],
  ): Promise<void> {
    // No torn tails in a Map store, so `_tornMarker` is always undefined; only the
    // synthetic closers are appended (the same DELETE+INSERT a DB backend does,
    // minus the truncate).
    const entry = this.store.get(storage.meta.id)
    /* v8 ignore next -- commitRepair only runs for a materialized (stored) session */
    if (!entry) return
    if (closers.length > 0) entry.events.push(...structuredClone(closers) as SessionEvent[])
  }

  override async listStored(signal?: AbortSignal): Promise<SessionHeader[]> {
    signal?.throwIfAborted()
    return [...this.store.values()].map(e => structuredClone(e.meta))
  }

  override async listSnapshots(signal?: AbortSignal): Promise<SessionPersistenceSnapshot[]> {
    signal?.throwIfAborted()
    return [...this.store.values()].map(entry => ({
      header: structuredClone(entry.meta),
      revision: memoryRevision(entry),
    }))
  }
}

/** Controllable storage primitive for serialization and retirement failure tests. */
class ControlledBackend implements PersistenceBackend<never> {
  readonly name = 'session-persistence-controlled'
  readonly store: MemoryStore = new Map()
  readonly lifecycle: string[] = []
  lastAppendedBatch: readonly SessionEvent[] | undefined
  appendAttempts = 0
  loadAttempts = 0
  repairAttempts = 0
  beforeAppend?: (attempt: number) => Promise<void>
  beforeLoadStored?: (attempt: number, signal?: AbortSignal) => Promise<void>
  /** When set, the declared seek hook delegates here so readFrom exercises it; unset throws (tests set it first). */
  seekHook?: (
    id: SessionId,
    fromSeq: SessionLogOffsetType,
    signal?: AbortSignal,
  ) => Promise<StoredSuffix | undefined>

  loadStoredFrom(
    id: SessionId,
    fromSeq: SessionLogOffsetType,
    signal?: AbortSignal,
  ): Promise<StoredSuffix | undefined> {
    if (this.seekHook === undefined) throw new Error('seekHook not configured for this test')
    return this.seekHook(id, fromSeq, signal)
  }

  async loadStored(id: SessionId, signal?: AbortSignal): Promise<StoredPrefix<never> | undefined> {
    const attempt = ++this.loadAttempts
    await this.beforeLoadStored?.(attempt, signal)
    const entry = this.store.get(id)
    if (entry === undefined) return undefined
    return {
      meta: structuredClone(entry.meta),
      inheritedEventCount: SessionLogOffset(entry.inheritedEventCount ?? 0),
      events: structuredClone(entry.events),
      revision: memoryRevision(entry),
    }
  }

  async readStoredRevision(id: SessionId, signal?: AbortSignal): Promise<SessionPersistenceRevision | undefined> {
    signal?.throwIfAborted()
    const entry = this.store.get(id)
    return entry === undefined ? undefined : memoryRevision(entry)
  }

  async appendBatch(
    storage: SessionStorageMetadata,
    events: readonly SessionEvent[],
    _isMaterialized: boolean,
  ): Promise<void> {
    const { meta: m, inheritedEventCount } = storage
    this.lastAppendedBatch = events
    const attempt = ++this.appendAttempts
    await this.beforeAppend?.(attempt)
    const entry = this.store.get(m.id)
    if (entry === undefined) {
      this.store.set(m.id, {
        meta: structuredClone(m),
        inheritedEventCount,
        events: structuredClone(events) as SessionEvent[],
      })
    } else {
      entry.events.push(...structuredClone(events) as SessionEvent[])
    }
  }

  async commitRepair(
    storage: SessionStorageMetadata,
    _tornMarker: undefined,
    closers: readonly SessionEvent[],
  ): Promise<void> {
    this.repairAttempts += 1
    const entry = this.store.get(storage.meta.id)
    if (entry !== undefined) entry.events.push(...structuredClone(closers) as SessionEvent[])
  }

  async listStored(): Promise<SessionHeader[]> {
    return [...this.store.values()].map(entry => structuredClone(entry.meta))
  }

  async close(): Promise<void> {
    this.lifecycle.push('close')
  }
}

// Run the shared contract against the in-memory backend.
runPersistenceContract('memory', async () => {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const fiber = await ctx.plugin(MemoryPersistence)
  return {
    persistence: ctx.sessionPersistence,
    dispose: async () => { await fiber.dispose() },
  }
})

describe('the inherited readRaw default', () => {
  it('rejects unsupported reads distinctly from absence and honors an aborted signal', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemoryPersistence)
    expect(ctx.sessionPersistence.supportsRawArtifacts).toBe(false)
    await expect(
      ctx.sessionPersistence.readRaw(SessionId('any-session')),
    ).rejects.toThrow('does not expose raw artifacts')
    await expect(
      ctx.sessionPersistence.readRaw(SessionId('any-session'), AbortSignal.abort()),
    ).rejects.toThrow()
    // A non-Error abort reason falls back to a wrapped Error rejection.
    const controller = new AbortController()
    controller.abort('boom')
    await expect(
      ctx.sessionPersistence.readRaw(SessionId('any-session'), controller.signal),
    ).rejects.toThrow('aborted')
  })

  it('provides no-op draft lease methods for local providers', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemoryPersistence)
    const request = { draftId: SessionDraftId('draft'), sessionId: SessionId('draft'), cwd: '/work' }
    await expect(ctx.sessionPersistence.reserveDraft(request)).resolves.toBeUndefined()
    await expect(ctx.sessionPersistence.heartbeatDraft(request)).resolves.toBeUndefined()
    await expect(ctx.sessionPersistence.releaseDraft(request)).resolves.toBeUndefined()
  })
})

describe('session content metadata', () => {
  it('folds visible sequences and human prompt times independently', () => {
    expect(sessionContentMetadata([
      { type: 'turn/start', seq: SessionSeq(0), time: 20, data: { turn: 1 } },
      {
        type: 'user/message', seq: 1, time: 10,
        data: { content: [], source: { kind: 'user' } }, surfaceOp: 'append',
      } as unknown as SessionEvent,
      {
        type: 'user/message', seq: 2, time: 30,
        data: { content: [{ type: 'text', text: 'visible' }], source: { kind: 'user' } }, surfaceOp: 'append',
      } as unknown as SessionEvent,
    ])).toEqual({ blank: false, visibleContentSeq: 2, lastPromptAt: 30 })
  })
})

// Each fixture shares one map across mounts. No `corruptTail` is supplied because map writes are
// atomic; the suite asserts that skip while JSONL and SQLite cover the repair branch.
runCoordinatorContract('memory', async (): Promise<CoordinatorFixture> => {
  const store: MemoryStore = new Map()
  return {
    mount: async ctx => ctx.plugin(MemoryPersistence, { store }),
    cleanup: async () => { store.clear() },
  }
})

describe('PersistenceCoordinator seed ownership', () => {
  it('retains the immutable session seed without cloning it', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))

    try {
      const session = ctx.sessions.create(SessionId('shared-seed'), { seed: oneTurnLog() })
      const seed = session.snapshotEvents()
      await ctx.sessions.flush(session)

      expect(backend.lastAppendedBatch).toBe(seed)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('keeps draft-only events in memory and materializes the complete prefix on first content', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const session = ctx.sessions.create(SessionId('deferred-draft'), {
        meta: { draft: true },
      })
      session.append('turn/start', { turn: 1 })
      await ctx.sessions.flush(session)
      expect(backend.store.has(session.id)).toBe(false)

      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'hello' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      await ctx.sessions.flush(session)
      expect(backend.store.get(session.id)?.events.map(event => event.type)).toEqual(['turn/start', 'user/message'])
      expect(backend.store.get(session.id)?.meta.draft).toBe(false)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('commits an admitted inbox insertion before a draft has visible content', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const session = ctx.sessions.create(SessionId('draft-with-receipt'), { meta: { draft: true } })
      const seed = session.append('turn/start', { turn: 1 })
      const ordinary = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'ordinary input' }] })
      const deferred = session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [ordinary] })
      await ctx.sessions.flush(session)
      expect(backend.store.has(session.id)).toBe(false)

      const source = { kind: 'user' as const, admission: { key: '1'.repeat(64), digest: '2'.repeat(64) } }
      const message = createUserMessage({ source, content: [{ type: 'text', text: 'queued input' }] })
      const receipt = session.append('agent/inbox/spliced', { target: 'next-turn', start: 1, inserted: [message] })
      await ctx.sessions.flush(session)
      const stored = backend.store.get(session.id)
      expect(stored?.events).toEqual([seed, deferred, receipt])
      expect(backend.lastAppendedBatch?.[0]).toBe(seed)
      expect(backend.lastAppendedBatch?.[1]).toBe(deferred)
      expect(backend.lastAppendedBatch?.[2]).toBe(receipt)
      expect(stored?.meta.draft).toBe(true)

      session.append('user/message', message, { surfaceOp: 'append' })
      await ctx.sessions.flush(session)
      expect(backend.store.get(session.id)?.events.map(event => event.type))
        .toEqual(['turn/start', 'agent/inbox/spliced', 'agent/inbox/spliced', 'user/message'])
      expect(sessionContentMetadata(backend.store.get(session.id)!.events).blank).toBe(false)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })
})

describe('PersistenceCoordinator bounded writes', () => {
  it('cancels the batching deadline when live initialization rejects', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const failure = new Error('initialization failed')
    backend.beforeLoadStored = () => Promise.reject(failure)
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      new PersistenceCoordinator(inner, backend, {
        preparedSessionCacheSize: DEFAULT_PREPARED_SESSION_CACHE_SIZE,
        writeBatchMaxDelayMs: MAX_WRITE_BATCH_DELAY_MS,
      })
    }, { inject: ['sessions'] }))

    try {
      const session = ctx.sessions.create(SessionId('bounded-init-failure'))
      session.append('turn/start', { turn: 1 })

      await expect(ctx.sessions.flush(session)).rejects.toBe(failure)
      expect(vi.getTimerCount()).toBe(0)
      try {
        await fiber.dispose()
      } catch {
        // The initialization failure was already asserted at the flush boundary.
      }
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      try {
        await fiber.dispose()
      } catch {
        // The expected initialization failure was asserted above; cleanup only
        // needs to release any remaining parent effects.
      }
      try {
        await ctx.fiber.dispose()
      } catch {
        // The child failure was already asserted through the backend fiber.
      }
      vi.useRealTimers()
    }
  })

  it('starts a follow-up batch for events admitted during an in-flight write', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const appendGate = Promise.withResolvers<boolean>()
    backend.beforeAppend = async (attempt) => {
      if (attempt === 1) await appendGate.promise
    }
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      new PersistenceCoordinator(inner, backend, {
        preparedSessionCacheSize: DEFAULT_PREPARED_SESSION_CACHE_SIZE,
        writeBatchMaxDelayMs: 1,
      })
    }, { inject: ['sessions'] }))

    try {
      const session = ctx.sessions.create(SessionId('bounded-follow-up'))
      await ctx.sessions.flush(session)
      session.append('turn/start', { turn: 1 })
      await vi.waitFor(() => { expect(backend.appendAttempts).toBe(1) })

      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      appendGate.resolve(true)

      await vi.waitFor(() => {
        expect(backend.appendAttempts).toBe(2)
        expect(backend.store.get(session.id)?.events.map(event => event.seq)).toEqual([0, 1])
      })
    } finally {
      appendGate.resolve(true)
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('retries a failed overlapping background write at the explicit flush barrier', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const appendGate = Promise.withResolvers<boolean>()
    backend.beforeAppend = async (attempt) => {
      if (attempt === 1) {
        await appendGate.promise
        throw new Error('transient background failure')
      }
    }
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      new PersistenceCoordinator(inner, backend, {
        preparedSessionCacheSize: DEFAULT_PREPARED_SESSION_CACHE_SIZE,
        writeBatchMaxDelayMs: 1,
      })
    }, { inject: ['sessions'] }))

    try {
      const session = ctx.sessions.create(SessionId('bounded-flush-retry'))
      await ctx.sessions.flush(session)
      session.append('turn/start', { turn: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await vi.waitFor(() => { expect(backend.appendAttempts).toBe(1) })

      const barriers = [ctx.sessions.flush(session), ctx.sessions.flush(session)]
      appendGate.resolve(true)

      await expect(Promise.all(barriers)).resolves.toEqual([true, true])
      expect(backend.appendAttempts).toBe(2)
      expect(backend.store.get(session.id)?.events.map(event => event.seq)).toEqual([0, 1])
    } finally {
      appendGate.resolve(true)
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })
})

describe('PersistenceCoordinator stored identity', () => {
  it('rejects a mismatched backend header before repair or state publication', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const requested = SessionId('requested')
    backend.store.set(requested, {
      meta: meta('different'),
      events: [{
        type: 'turn/start',
        seq: SessionSeq(0),
        time: 1,
        data: { turn: 1 },
      }],
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      await expect(coordinator.load(requested)).rejects.toThrow(/stored session identity mismatch/)
      expect(backend.repairAttempts).toBe(0)
      expect((coordinator as unknown as CoordinatorInternals).states.size).toBe(0)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('rejects an inherited cut beyond the stored prefix before repair', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('invalid-inherited-cut')
    backend.store.set(id, {
      meta: { ...meta(id), isSeeded: true },
      inheritedEventCount: SessionLogOffset(2),
      events: [{
        type: 'turn/start',
        seq: SessionSeq(0),
        time: 1,
        data: { turn: 1 },
      }],
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      await expect(coordinator.load(id)).rejects.toThrow(/inherited event count exceeds its stored event count/)
      expect(backend.repairAttempts).toBe(0)
      expect((coordinator as unknown as CoordinatorInternals).states.size).toBe(0)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('lets a live publish win over an in-flight cold load', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('cold-load-reservation')
    const header = meta(id)
    const start: SessionEvent = {
      type: 'turn/start',
      seq: SessionSeq(0),
      time: 1,
      data: { turn: 1 },
    }
    backend.store.set(id, { meta: header, events: [start] })
    const loadGate = Promise.withResolvers<boolean>()
    backend.beforeLoadStored = async () => { await loadGate.promise }
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))

    try {
      const loading = coordinator.load(id)
      await vi.waitFor(() => { expect(backend.loadAttempts).toBe(1) })

      let live!: Session
      await ctx.plugin(Object.assign((inner: Context) => {
        live = inner.sessions.create(id, { seed: [start], meta: header })
      }, { inject: ['sessions'] }))
      expect(ctx.sessions.get(id)).toBe(live)

      // The abandoned cold read converges on the live session path; its open
      // turn applies the ordinary live-load refusal rather than vetoing the
      // publication that already won.
      loadGate.resolve(true)
      await expect(loading).rejects.toThrow(/live turn is open/)
      await expect(ctx.sessions.flush(live)).resolves.toBe(true)
    } finally {
      loadGate.resolve(true)
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('publishes a new Session over an inspection-cached ready entry', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('inspection-then-publish')
    const header = meta(id)
    backend.store.set(id, { meta: header, events: oneTurnLog() })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))

    try {
      // A read-only inspection leaves a cached ready entry; it is a shared
      // view, not an identity owner, so publication must not be vetoed.
      await coordinator.inspect(id)
      const inspection = await coordinator.inspect(id)
      const published = ctx.sessions.create(id, { seed: inspection.events, meta: inspection.meta })
      await expect(ctx.sessions.flush(published)).resolves.toBe(true)
      expect(ctx.sessions.get(id)).toBe(published)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })
})

describe('PersistenceCoordinator session preparations', () => {
  it('refuses preparation of an already published Session before reading storage', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const live = ctx.sessions.create(SessionId('already-published'))
      await ctx.sessions.flush(live)
      const reads = backend.loadAttempts
      await expect(coordinator.prepare(live.id)).rejects.toThrow(/while it is live/)
      expect(backend.loadAttempts).toBe(reads)
      expect(ctx.sessions.get(live.id)).toBe(live)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('upgrades an aborted turn ending that has no legacy cause', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('legacy-aborted-turn')
    backend.store.set(id, {
      meta: meta(id),
      events: [
        { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
        { type: 'turn/end', seq: SessionSeq(1), time: 2, data: { turn: 1, reason: { kind: 'aborted' } } } as unknown as SessionEvent,
        { type: 'turn/start', seq: SessionSeq(2), time: 3, data: { turn: 2 } },
        { type: 'turn/end', seq: SessionSeq(3), time: 4, data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } } as unknown as SessionEvent,
      ],
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const loaded = await coordinator.load(id)
      expect(loaded.events.at(1)?.data).toEqual({ turn: 1, reason: { kind: 'aborted', reason: { kind: 'legacy' } } })
      expect(loaded.events.at(-1)?.data).toEqual({ turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it.each([2, 3, SESSION_FORMAT_VERSION])('resolves the code preset on inspection and load of v%i', async (version) => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('stored-preset')
    backend.store.set(id, {
      meta: { ...meta(id), version: version as SessionHeader['version'], agentPreset: 'code' },
      events: [
        { type: 'agent-preset/selected', seq: SessionSeq(0), time: 1, data: { agentPreset: 'code' } },
      ],
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const agentPreset = version === 2 ? 'ptc' : 'code'
      for (const result of [await coordinator.inspect(id), await coordinator.load(id)]) {
        expect(result.meta.agentPreset).toBe(agentPreset)
        expect(result.events[0]?.data).toEqual({ agentPreset })
      }
      expect(backend.store.get(id)?.meta.agentPreset).toBe('code')
      expect(backend.store.get(id)?.events[0]?.data).toEqual({ agentPreset: 'code' })
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('normalizes old dispatch and plugin names independently of the current preset id', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('legacy-ptc-read')
    // The stored fixture carries the retired plugin attribution verbatim; the
    // coordinator normalizes the legacy producer name on read.
    const legacyMessage = {
      id: MessageId('legacy-ptc-message'),
      role: 'user',
      content: [{ type: 'text', text: 'hi' }],
      source: { kind: 'plugin', plugin: 'tools-code-mode' },
    } as unknown as UserMessage
    backend.store.set(id, {
      meta: { ...meta(id), agentPreset: 'code' },
      events: [
        { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
        { type: 'agent-preset/selected', seq: SessionSeq(1), time: 2, data: { agentPreset: 'code' } } as unknown as SessionEvent,
        {
          type: 'tool/code-dispatch-start', seq: SessionSeq(2), time: 3,
          data: { rootCallId: 'call-1', parentCallId: 'call-1', subCallId: 'call-1:code:1', name: 'bash', arguments: { command: 'ls' } },
        } as unknown as SessionEvent,
        {
          type: 'tool/code-dispatch', seq: SessionSeq(3), time: 4,
          data: { rootCallId: 'call-1', parentCallId: 'call-1', subCallId: 'call-1:code:1', name: 'bash', arguments: { command: 'ls' }, isError: false, content: [{ type: 'text', text: 'ok' }] },
        } as unknown as SessionEvent,
        { type: 'user/message', seq: SessionSeq(4), time: 5, data: freezeMessage(legacyMessage), surfaceOp: 'append' },
        {
          type: 'agent/inbox/spliced', seq: SessionSeq(5), time: 6,
          data: { target: 'next-step', start: 0, inserted: [structuredClone(legacyMessage)] },
        } as unknown as SessionEvent,
        {
          type: 'session/title-llm-request', seq: SessionSeq(6), time: 7,
          data: { titleProvider: 'test', messageSeqs: [4], route: { provider: 'p', model: 'm' }, system: 's', messages: [structuredClone(legacyMessage)], maxTokens: 8 },
        } as unknown as SessionEvent,
      ],
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const loaded = await coordinator.load(id)
      expect(loaded.meta.agentPreset).toBe('code')
      expect(loaded.events.map(event => event.type)).toEqual([
        'turn/start',
        'agent-preset/selected',
        'tool/ptc-dispatch-start',
        'tool/ptc-dispatch',
        'user/message',
        'agent/inbox/spliced',
        'session/title-llm-request',
        // The open turn is torn-tail repaired during preparation.
        'turn/end',
      ])
      expect(loaded.events.at(1)?.data).toEqual({ agentPreset: 'code' })
      // Opaque call ids keep their recorded segment; only the vocabulary moves.
      expect((loaded.events.at(2)?.data as { subCallId: string }).subCallId).toBe('call-1:code:1')
      const pluginOf = (message: unknown) => (message as { source: { plugin?: string } }).source.plugin
      expect(pluginOf(loaded.events.at(4)?.data)).toBe('tools-ptc')
      const spliced = loaded.events.at(5)?.data as { inserted: unknown[] }
      expect(pluginOf(spliced.inserted[0])).toBe('tools-ptc')
      const titleRequest = loaded.events.at(6)?.data as { messages: unknown[] }
      expect(pluginOf(titleRequest.messages[0])).toBe('tools-ptc')
      // Reads adopt; they never rewrite the committed bytes.
      const stored = backend.store.get(id)!
      expect(stored.meta.agentPreset).toBe('code')
      expect(stored.events.map(event => event.type)).toContain('tool/code-dispatch')
      expect((stored.events.at(1)?.data as { agentPreset: string }).agentPreset).toBe('code')
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('passes non-legacy and malformed normalization candidates through unchanged', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('legacy-ptc-passthrough')
    backend.store.set(id, {
      meta: meta(id),
      events: [
        { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
        { type: 'agent-preset/selected', seq: SessionSeq(1), time: 2, data: { agentPreset: 'standard' } } as unknown as SessionEvent,
        {
          type: 'agent/inbox/spliced', seq: SessionSeq(2), time: 3,
          data: { target: 'next-step', start: 0, inserted: 'opaque' },
        } as unknown as SessionEvent,
        {
          type: 'agent/inbox/spliced', seq: SessionSeq(3), time: 4,
          data: { target: 'next-step', start: 0, inserted: [null] },
        } as unknown as SessionEvent,
        {
          type: 'session/title-llm-request', seq: SessionSeq(4), time: 5,
          data: { messages: 'opaque' },
        } as unknown as SessionEvent,
        {
          type: 'session/title-llm-request', seq: SessionSeq(5), time: 6,
          data: { messages: [null] },
        } as unknown as SessionEvent,
      ],
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const loaded = await coordinator.load(id)
      expect(loaded.events.at(1)?.data).toEqual({ agentPreset: 'standard' })
      expect((loaded.events.at(2)?.data as { inserted: unknown }).inserted).toBe('opaque')
      expect((loaded.events.at(3)?.data as { inserted: unknown[] }).inserted).toEqual([null])
      expect((loaded.events.at(4)?.data as { messages: unknown }).messages).toBe('opaque')
      expect((loaded.events.at(5)?.data as { messages: unknown[] }).messages).toEqual([null])
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('adopts legacy start-keyed replace surfaceOps during whole-prefix reads', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('legacy-replace-read')
    backend.store.set(id, {
      meta: meta(id),
      events: [
        { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
        {
          type: 'tool/result', seq: SessionSeq(1), time: 2,
          data: { turn: 1, step: 1, callId: 'call-0', content: [{ type: 'text', text: 'ok' }], isError: false },
          surfaceOp: 'append',
        } as unknown as SessionEvent,
        {
          type: 'tool/result', seq: SessionSeq(2), time: 3,
          data: { turn: 1, step: 1, callId: 'call-0', content: [{ type: 'text', text: 'replaced' }], isError: false },
          surfaceOp: { op: 'replace', start: 1, end: 1 },
          sourceEventSeqs: [1],
        } as unknown as SessionEvent,
      ],
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const loaded = await coordinator.load(id)
      const messageIdOf = (event: SessionEvent | undefined) =>
        ((event?.data as { message?: { id?: unknown } }).message?.id)
      // A `start`-keyed replace op inherits the migrated message at that seq.
      expect(messageIdOf(loaded.events.at(2))).toBe(`legacy-message:${id}:1`)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('leaves malformed replace surfaceOps to the session validator', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('legacy-replace-malformed')
    backend.store.set(id, {
      meta: meta(id),
      events: [
        { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
        {
          type: 'user/message', seq: SessionSeq(1), time: 2,
          data: {
            id: MessageId('replace-target-message'), role: 'user',
            content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' },
          },
          surfaceOp: 'append',
        },
        {
          type: 'tool/result', seq: SessionSeq(2), time: 3,
          data: { turn: 1, step: 1, callId: 'call-1', content: [{ type: 'text', text: 'ok' }], isError: false },
          surfaceOp: { op: 'replace' },
        } as unknown as SessionEvent,
        {
          type: 'tool/result', seq: SessionSeq(3), time: 4,
          data: { turn: 1, step: 1, callId: 'call-2', content: [{ type: 'text', text: 'ok' }], isError: false },
          surfaceOp: { op: 'replace', start: -1 },
        } as unknown as SessionEvent,
      ],
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      await expect(coordinator.load(id)).rejects.toThrow(/invalid replace surfaceOp/)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it.each([true, false])('reads an old whole prefix with migration hook enabled=%s', async (withMigration) => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const medium = new ControlledBackend()
    const id = SessionId('legacy-prefix-read')
    const stored = { meta: { ...meta(id), version: 2 } as unknown as SessionHeader, events: oneTurnLog() }
    medium.store.set(id, stored)
    const migrateStored = vi.fn(async (
      _source: StoredPrefix<never>, target: SessionStorageMetadata, _events: readonly SessionEvent[],
      _revision: SessionPersistenceRevision,
    ): Promise<void> => { medium.store.set(id, { ...stored, meta: target.meta }) })
    const backend: PersistenceBackend<never> = {
      name: medium.name,
      loadStored: medium.loadStored.bind(medium),
      readStoredRevision: medium.readStoredRevision.bind(medium),
      appendBatch: medium.appendBatch.bind(medium),
      commitRepair: medium.commitRepair.bind(medium),
      listStored: medium.listStored.bind(medium),
      close: medium.close.bind(medium),
      ...withMigration ? { migrateStored } : {},
    }
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const suffix = await coordinator.readFrom(id, SessionLogOffset(1))
      expect(suffix.meta.version).toBe(SESSION_FORMAT_VERSION)
      expect(suffix.events.map(event => event.type)).toEqual([
        'step/start', 'system/message', 'user/message', 'assistant/message', 'step/end', 'turn/end',
      ])
      expect(stored.meta.version).toBe(2)
      // V2→V3 inserts a durable system node, so a metadata-only backend hook
      // cannot publish the successor without rewriting its body.
      expect(medium.store.get(id)?.meta.version).toBe(2)
      expect(migrateStored).toHaveBeenCalledTimes(0)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('publishes a metadata-only successor when legacy migration leaves the body unchanged', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const medium = new ControlledBackend()
    // v4→current changes only the header version for an already-current body,
    // so the coordinator can publish a current-version successor in place with
    // an identical body.
    const storedFor = (id: string): { meta: SessionHeader; events: SessionEvent[] } => ({
      meta: { ...meta(id), version: 4 } as unknown as SessionHeader,
      events: [
        { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
        { type: 'user/message', seq: SessionSeq(1), time: 2, data: freezeMessage({
          id: MessageId('metadata-only'),
          role: 'user',
          content: [{ type: 'text', text: 'hi' }],
          source: { kind: 'user' },
        }), surfaceOp: 'append' },
        { type: 'turn/end', seq: SessionSeq(2), time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
      ],
    })
    const readId = SessionId('legacy-metadata-read')
    const loadId = SessionId('legacy-metadata-load')
    medium.store.set(readId, storedFor(readId))
    medium.store.set(loadId, storedFor(loadId))
    const migrateStored = vi.fn(async (
      _source: StoredPrefix<never>, target: SessionStorageMetadata, events: readonly SessionEvent[],
      _revision: SessionPersistenceRevision,
    ): Promise<void> => {
      const id = target.meta.id
      medium.store.set(id, { meta: structuredClone(target.meta), events: [...events] })
    })
    const backend: PersistenceBackend<never> = {
      name: medium.name,
      loadStored: medium.loadStored.bind(medium),
      readStoredRevision: medium.readStoredRevision.bind(medium),
      appendBatch: medium.appendBatch.bind(medium),
      commitRepair: medium.commitRepair.bind(medium),
      listStored: medium.listStored.bind(medium),
      close: medium.close.bind(medium),
      migrateStored,
    }
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      // The sequential readFrom path publishes the successor through its prefix read.
      const suffix = await coordinator.readFrom(readId, SessionLogOffset(0))
      expect(suffix.meta.version).toBe(SESSION_FORMAT_VERSION)
      expect(suffix.events.map(event => event.type)).toEqual(['turn/start', 'user/message', 'turn/end'])
      expect(medium.store.get(readId)?.meta.version).toBe(SESSION_FORMAT_VERSION)
      // The cold load path publishes through its preparation pass.
      const loaded = await coordinator.load(loadId)
      expect(loaded.meta.version).toBe(SESSION_FORMAT_VERSION)
      expect(medium.store.get(loadId)?.meta.version).toBe(SESSION_FORMAT_VERSION)
      expect(migrateStored).toHaveBeenCalledTimes(2)
      // Re-running a load over the already-published log is a no-op.
      await coordinator.load(readId)
      expect(migrateStored).toHaveBeenCalledTimes(2)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('claims an ownerless legacy load through the migrated prefix view', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('legacy-claim')
    // Without a migrateStored hook the committed v0 body stays in place and the
    // coordinator migrates only its in-memory view — including the ownerless
    // claim's seed-vs-stored comparison.
    backend.store.set(id, {
      meta: { ...meta(id), version: 2 } as unknown as SessionHeader,
      events: oneTurnLog(),
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const loaded = await coordinator.load(id)
      expect(loaded.meta.version).toBe(SESSION_FORMAT_VERSION)
      expect(backend.store.get(id)?.meta.version).toBe(2)

      const resumed = ctx.sessions.create(id, { seed: loaded.events, meta: loaded.meta })
      await expect(ctx.sessions.flush(resumed)).resolves.toBe(true)
      expect(backend.store.get(id)?.meta.version).toBe(2)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('preserves a current-format error turn ending through legacy normalization', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('current-error-turn')
    backend.store.set(id, {
      meta: meta(id),
      events: [
        { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
        { type: 'turn/end', seq: SessionSeq(1), time: 2, data: { turn: 1, reason: { kind: 'error', error: { message: 'boom', code: 'E_BOOM' } } } } as unknown as SessionEvent,
      ],
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const loaded = await coordinator.load(id)
      expect(loaded.events.at(-1)?.data).toEqual({
        turn: 1,
        reason: { kind: 'error', error: { message: 'boom', code: 'E_BOOM' } },
      })
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it.each([0, 1.5])('rejects invalid preparation cache capacity %s', (capacity) => {
    const ctx = new Context()
    const backend = new ControlledBackend()

    expect(() => new PersistenceCoordinator(ctx, backend, {
      preparedSessionCacheSize: capacity,
      writeBatchMaxDelayMs: DEFAULT_WRITE_BATCH_MAX_DELAY_MS,
    })).toThrow(/positive safe integer/)
  })

  it.each([0, 1.5, MAX_WRITE_BATCH_DELAY_MS + 1])('rejects invalid write batch delay %s', (delay) => {
    const ctx = new Context()
    const backend = new ControlledBackend()

    expect(() => new PersistenceCoordinator(ctx, backend, {
      preparedSessionCacheSize: DEFAULT_PREPARED_SESSION_CACHE_SIZE,
      writeBatchMaxDelayMs: delay,
    })).toThrow(/writeBatchMaxDelayMs must be an integer between/)
  })

  it.each([
    ['maxPendingEvents', { maxPendingEvents: 0 }],
    ['maxPendingBytes', { maxPendingBytes: 1.5 }],
  ])('rejects a non-positive %s admission bound', (_name, override) => {
    const ctx = new Context()
    const backend = new ControlledBackend()

    expect(() => new PersistenceCoordinator(ctx, backend, {
      preparedSessionCacheSize: DEFAULT_PREPARED_SESSION_CACHE_SIZE,
      writeBatchMaxDelayMs: DEFAULT_WRITE_BATCH_MAX_DELAY_MS,
      ...override,
    })).toThrow(/must be a positive safe integer/)
  })

  it('refuses to materialize a header-only session on a backend without materializeHeader', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    let coordinator: PersistenceCoordinator | undefined
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      if (coordinator === undefined) throw new Error('coordinator did not initialize')
      const draft = ctx.sessions.create(SessionId('header-only'), { meta: { draft: true } })
      await expect(coordinator.ensureMaterialized(draft)).rejects.toThrow(/cannot materialize an empty session/)
      // A detached pending create has the same empty-session requirement.
      const detached = SessionId('detached-headerless')
      await coordinator.create(meta(detached))
      await expect(coordinator.materializeDetached(detached)).rejects.toThrow(/cannot materialize an empty session/)
      // A session whose content already reached the backend needs no header-only artifact.
      const materialized = ctx.sessions.create(SessionId('already-materialized'), { seed: oneTurnLog() })
      await ctx.sessions.flush(materialized)
      await expect(coordinator.ensureMaterialized(materialized)).resolves.toBeUndefined()
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('materializes a live empty session through the backend header hook', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    Object.assign(backend, {
      materializeHeader: async (storage: SessionStorageMetadata) => {
        backend.store.set(storage.meta.id, {
          meta: structuredClone(storage.meta),
          inheritedEventCount: storage.inheritedEventCount,
          events: [],
        })
      },
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const session = ctx.sessions.create(SessionId('empty-live'), { meta: { cwd: '/work', draft: true } })
      await ctx.sessions.flush(session)
      await coordinator.ensureMaterialized(session)
      expect(backend.store.get(session.id)?.events).toEqual([])
      // A second call observes the materialized flag and writes nothing.
      await expect(coordinator.ensureMaterialized(session)).resolves.toBeUndefined()
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('materializes and discards detached pending creates', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    Object.assign(backend, {
      materializeHeader: async (storage: SessionStorageMetadata) => {
        backend.store.set(storage.meta.id, {
          meta: structuredClone(storage.meta),
          inheritedEventCount: storage.inheritedEventCount,
          events: [],
        })
      },
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      // Untracked, live-owned, and materialized ids are not detached pendings.
      expect(coordinator.isMaterialized(SessionId('ghost'))).toBe(false)
      await expect(coordinator.materializeDetached(SessionId('ghost')))
        .rejects.toThrow(/no detached pending state/)

      const pending = SessionId('detached-pending')
      await coordinator.create(meta(pending))
      expect(coordinator.isPending(pending)).toBe(true)
      expect(coordinator.isMaterialized(pending)).toBe(false)
      expect(coordinator.listPending().map(storage => storage.meta.id)).toEqual([pending])
      await coordinator.materializeDetached(pending)
      expect(backend.store.get(pending)?.events).toEqual([])
      // Materialized ownerless state is no longer pending.
      expect(coordinator.isPending(pending)).toBe(false)
      expect(coordinator.isMaterialized(pending)).toBe(true)
      expect(coordinator.listPending()).toEqual([])
      await expect(coordinator.materializeDetached(pending))
        .rejects.toThrow(/no detached pending state/)

      // Discarding returns the reservation to availability.
      const discarded = SessionId('detached-discard')
      await coordinator.create(meta(discarded))
      await coordinator.discardDetached(discarded)
      expect(coordinator.isPending(discarded)).toBe(false)
      await expect(coordinator.discardDetached(discarded)).resolves.toBeUndefined()
      await expect(coordinator.create(meta(discarded))).resolves.toBeUndefined()

      // A live-owned state is never the discard target.
      const live = ctx.sessions.create(SessionId('live-owned'), { seed: oneTurnLog() })
      await ctx.sessions.flush(live)
      expect(coordinator.isPending(live.id)).toBe(false)
      await expect(coordinator.discardDetached(live.id)).resolves.toBeUndefined()
      expect(backend.store.has(live.id)).toBe(true)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('reports an unsupported stored event without a raw-artifact location', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const id = SessionId('unsupported-event')
      backend.store.set(id, {
        meta: meta(id),
        events: [{ type: 'future/unknown', seq: SessionSeq(0), time: 1, data: {} } as unknown as SessionEvent],
      })
      await expect(coordinator.load(id)).rejects.toThrow(/unknown to this harness/)
      await expect(coordinator.load(id)).rejects.not.toThrow(/raw log:/)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('points an unsupported stored event at the backend artifact location', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    Object.assign(backend, {
      locate: (m: SessionHeader) => ({ kind: 'jsonl', path: `/artifacts/${m.id}.jsonl` }),
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const id = SessionId('located-unsupported')
      backend.store.set(id, {
        meta: meta(id),
        events: [{ type: 'future/unknown', seq: SessionSeq(0), time: 1, data: {} } as unknown as SessionEvent],
      })
      await expect(coordinator.load(id))
        .rejects.toThrow(/unknown to this harness.*raw log: \/artifacts\/located-unsupported\.jsonl/)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('reports live storage only for a session this coordinator owns', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    try {
      const session = ctx.sessions.create(SessionId('live-storage'), { meta: { cwd: '/work' } })
      await ctx.sessions.flush(session)
      await expect(coordinator.liveStorage(session.id))
        .resolves.toMatchObject({ meta: { id: session.id } })
      await expect(coordinator.liveStorage(SessionId('untracked'))).resolves.toBeUndefined()
      // A detached pending has no live owner, so it reports as untracked here.
      const pending = SessionId('detached-storage')
      await coordinator.create(meta(pending))
      await expect(coordinator.liveStorage(pending)).resolves.toBeUndefined()
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('retries invalidated prepare and load reservations', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const prepareId = SessionId('prepare-reservation-retry')
    const loadId = SessionId('load-reservation-retry')
    backend.store.set(prepareId, { meta: meta(prepareId), events: oneTurnLog() })
    backend.store.set(loadId, { meta: meta(loadId), events: oneTurnLog() })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const preparations = (coordinator as unknown as {
      preparations: { reserve: (...args: unknown[]) => Promise<unknown> }
    }).preparations
    const reserve = vi.spyOn(preparations, 'reserve')

    try {
      reserve.mockResolvedValueOnce(undefined)
      const preparation = await coordinator.prepare(prepareId)
      preparation[Symbol.dispose]()

      reserve.mockResolvedValueOnce(undefined)
      await expect(coordinator.load(loadId)).resolves.toMatchObject({ meta: { id: loadId } })
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('prefers a session that becomes live across preparation reads', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const prepareId = SessionId('prepare-became-live')
    const loadId = SessionId('load-became-live')
    const inspectId = SessionId('inspect-became-live')
    const validatedInspectId = SessionId('validated-inspect-became-live')
    const failedInspectId = SessionId('failed-inspect-became-live')
    for (const id of [prepareId, loadId, inspectId, validatedInspectId]) {
      backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    }
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))

    try {
      const prepareLive = Session.create(prepareId, oneTurnLog(), meta(prepareId))
      const prepareGet = vi.spyOn(ctx.sessions, 'get')
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(prepareLive)
      await expect(coordinator.prepare(prepareId)).rejects.toThrow(/while it is live/)
      prepareGet.mockRestore()

      const loadLive = Session.create(loadId, oneTurnLog(), meta(loadId))
      const loadGet = vi.spyOn(ctx.sessions, 'get')
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(loadLive)
      await expect(coordinator.load(loadId)).resolves.toMatchObject({ meta: { id: loadId } })
      loadGet.mockRestore()

      const inspectLive = Session.create(inspectId, oneTurnLog(), meta(inspectId))
      const inspectGet = vi.spyOn(ctx.sessions, 'get')
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(inspectLive)
      await expect(coordinator.inspect(inspectId)).resolves.toMatchObject({ meta: { id: inspectId } })
      inspectGet.mockRestore()

      const validatedInspectLive = Session.create(validatedInspectId, oneTurnLog(), meta(validatedInspectId))
      const validatedInspectGet = vi.spyOn(ctx.sessions, 'get')
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(validatedInspectLive)
      await expect(coordinator.inspect(validatedInspectId))
        .resolves.toMatchObject({ meta: { id: validatedInspectId } })
      validatedInspectGet.mockRestore()

      const failedInspectLive = Session.create(failedInspectId, oneTurnLog(), meta(failedInspectId))
      backend.beforeLoadStored = () => Promise.reject(new Error('load failed'))
      const failedInspectGet = vi.spyOn(ctx.sessions, 'get')
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(failedInspectLive)
      await expect(coordinator.inspect(failedInspectId))
        .resolves.toMatchObject({ meta: { id: failedInspectId } })
      failedInspectGet.mockRestore()
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('adopts a session that goes live after the cold read is reserved', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const prepareId = SessionId('prepare-live-after-reserve')
    const loadId = SessionId('load-live-after-reserve')
    const inspectId = SessionId('inspect-live-after-reserve')
    for (const id of [prepareId, loadId, inspectId]) {
      backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    }
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))

    try {
      const prepareLive = Session.create(prepareId, oneTurnLog(), meta(prepareId))
      const prepareGet = vi.spyOn(ctx.sessions, 'get')
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(prepareLive)
      await expect(coordinator.prepare(prepareId)).rejects.toThrow(/while it is live/)
      prepareGet.mockRestore()

      const loadLive = Session.create(loadId, oneTurnLog(), meta(loadId))
      const loadGet = vi.spyOn(ctx.sessions, 'get')
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(loadLive)
      await expect(coordinator.load(loadId)).resolves.toMatchObject({ meta: { id: loadId } })
      loadGet.mockRestore()

      const inspectLive = Session.create(inspectId, oneTurnLog(), meta(inspectId))
      const inspectGet = vi.spyOn(ctx.sessions, 'get')
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce(inspectLive)
      await expect(coordinator.inspect(inspectId)).resolves.toMatchObject({ meta: { id: inspectId } })
      inspectGet.mockRestore()
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('rejects a prepared commit when durable state already has a live owner', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('prepared-commit-live-owner')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const owner = Session.create(id, oneTurnLog(), meta(id))
    const states = (coordinator as unknown as {
      states: Map<SessionId, {
        meta: SessionHeader
        cursor: SessionLogOffsetType
        materialized: boolean
        owner?: Session
      }>
    }).states
    states.set(id, {
      meta: owner.header,
      cursor: SessionLogOffset(oneTurnLog().length),
      materialized: true,
      owner,
    })

    try {
      await expect(coordinator.prepare(id)).rejects.toThrow(/live persistence owner/)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('rejects publication after a preparation state no longer matches', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('prepared-publication-mismatch')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const preparation = await coordinator.prepare(id)
    const preparations = (coordinator as unknown as {
      preparations: {
        reservationFor: (session: Session) => { state: { cursor: SessionLogOffsetType } } | undefined
      }
    }).preparations
    const reservation = preparations.reservationFor(preparation.session)
    if (reservation === undefined) throw new Error('test preparation must stay reserved')
    reservation.state.cursor = SessionLogOffset(reservation.state.cursor + 1)
    const detach = ctx.sessions.enter(preparation.session)

    try {
      expect(() => { ctx.sessions.announce(preparation.session) }).toThrow(/no longer matches/)
    } finally {
      await detach()
      preparation[Symbol.dispose]()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('observes a restored suffix initialization failure', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('prepared-suffix-init-failure')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const preparation = await coordinator.prepare(id)
    const internals = coordinator as unknown as {
      preparations: { reservationFor: (session: Session) => object | undefined }
      attachPrepared: (session: Session, reservation: object) => { init: Promise<void> }
    }
    const reservation = internals.preparations.reservationFor(preparation.session)
    if (reservation === undefined) throw new Error('test preparation must stay reserved')
    const failure = new Error('restored suffix append failed')
    backend.beforeAppend = () => Promise.reject(failure)
    preparation.session.append('turn/start', { turn: 2 })

    try {
      const live = internals.attachPrepared(preparation.session, reservation)
      await expect(live.init).rejects.toBe(failure)
    } finally {
      preparation[Symbol.dispose]()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('writes new events after publishing a preparation with no unpublished suffix', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('prepared-live-write')
    const stored = [
      ...oneTurnLog(),
      { type: 'session/end-seed', seq: 6, time: 7, data: {} } as SessionEvent,
    ]
    backend.store.set(id, { meta: meta(id), events: stored })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const preparation = await coordinator.prepare(id)
    const detach = ctx.sessions.enter(preparation.session)

    try {
      ctx.sessions.announce(preparation.session)
      preparation.session.append('turn/start', { turn: 2 })
      preparation.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

      await expect(ctx.sessions.flush(preparation.session)).resolves.toBe(true)
      expect(backend.store.get(id)?.events.map(event => event.seq))
        .toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    } finally {
      await detach()
      preparation[Symbol.dispose]()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('reuses the exact Session from inspect through repeated unpublished prepare calls', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('inspect-prepare-reuse')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    let first: Awaited<ReturnType<typeof coordinator.prepare>> | undefined
    let second: Awaited<ReturnType<typeof coordinator.prepare>> | undefined

    try {
      const inspected = await coordinator.inspect(id)
      first = await coordinator.prepare(id)

      expect(backend.loadAttempts).toBe(1)
      expect(first.session.snapshotEvents()[0]).toBe(inspected.events[0])

      first[Symbol.dispose]()
      second = await coordinator.prepare(id)
      expect(second.session).toBe(first.session)
      expect(backend.loadAttempts).toBe(1)
    } finally {
      second?.[Symbol.dispose]()
      first?.[Symbol.dispose]()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('reloads a cached inspection after the durable revision changes', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('inspect-revision-refresh')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))

    try {
      const first = await coordinator.inspect(id)
      backend.store.get(id)!.events.push(
        { type: 'turn/start', seq: SessionSeq(6), time: 7, data: { turn: 2 } },
        { type: 'turn/end', seq: SessionSeq(7), time: 8, data: { turn: 2, reason: { kind: 'completed' } } },
      )

      const refreshed = await coordinator.inspect(id)
      expect(refreshed.events).toHaveLength(8)
      expect(refreshed.events[0]).not.toBe(first.events[0])
      expect(backend.loadAttempts).toBe(2)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('does not restore from a cached inspection after the durable revision changes', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('prepare-revision-refresh')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    let preparation: Awaited<ReturnType<typeof coordinator.prepare>> | undefined

    try {
      const inspected = await coordinator.inspect(id)
      backend.store.get(id)!.events.push(
        { type: 'turn/start', seq: SessionSeq(6), time: 7, data: { turn: 2 } },
        { type: 'turn/end', seq: SessionSeq(7), time: 8, data: { turn: 2, reason: { kind: 'completed' } } },
      )

      preparation = await coordinator.prepare(id)
      expect(preparation.session.snapshotEvents()).toHaveLength(9)
      expect(preparation.session.snapshotEvents()[0]).not.toBe(inspected.events[0])
      expect(backend.loadAttempts).toBe(2)
    } finally {
      preparation?.[Symbol.dispose]()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('retains a reserved preparation when inspection observes a newer external revision', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('reserved-inspect-revision-race')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    let preparation: Awaited<ReturnType<typeof coordinator.prepare>> | undefined
    let detach: ReturnType<Context['sessions']['enter']> | undefined

    try {
      const cached = await coordinator.inspect(id)
      preparation = await coordinator.prepare(id)
      backend.store.get(id)!.events.push(
        { type: 'turn/start', seq: SessionSeq(6), time: 7, data: { turn: 2 } },
        { type: 'turn/end', seq: SessionSeq(7), time: 8, data: { turn: 2, reason: { kind: 'completed' } } },
      )

      await expect(coordinator.inspect(id)).resolves.toBe(cached)
      const preparations = (coordinator as unknown as {
        preparations: { reservationFor: (session: Session) => object | undefined }
      }).preparations
      expect(preparations.reservationFor(preparation.session)).toBeDefined()

      detach = ctx.sessions.enter(preparation.session)
      expect(() => { ctx.sessions.announce(preparation!.session) }).not.toThrow()
      expect(preparations.reservationFor(preparation.session)).toBeUndefined()
    } finally {
      await detach?.()
      preparation?.[Symbol.dispose]()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('queues a same-tick cold append behind preparation readiness', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('inspect-cold-append-race')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))

    try {
      const inspection = coordinator.inspect(id)
      const append = coordinator.append(id, [{
        type: 'turn/start',
        seq: SessionSeq(oneTurnLog().length),
        time: 7,
        data: { turn: 2 },
      }])

      await expect(inspection).resolves.toMatchObject({
        meta: { id },
        events: [...oneTurnLog(), { seq: 6 }, { seq: 7 }],
      })
      await expect(append).resolves.toBeUndefined()
      expect(backend.loadAttempts).toBe(2)
      expect(backend.store.get(id)?.events).toHaveLength(oneTurnLog().length + 1)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('allows a same-tick cold append to start before inspection', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('cold-append-inspect-race')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))

    try {
      const append = coordinator.append(id, [{
        type: 'turn/start',
        seq: SessionSeq(oneTurnLog().length),
        time: 7,
        data: { turn: 2 },
      }])
      const inspection = coordinator.inspect(id)

      await expect(append).resolves.toBeUndefined()
      await expect(inspection).resolves.toMatchObject({
        meta: { id },
        events: [...oneTurnLog(), { seq: 6 }, { seq: 7 }],
      })
      expect(backend.loadAttempts).toBe(2)
      expect(backend.store.get(id)?.events).toHaveLength(oneTurnLog().length + 1)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('retries cold append adoption when the prepared revision becomes stale', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('append-adoption-revision-refresh')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    const readStoredRevision = backend.readStoredRevision.bind(backend)
    vi.spyOn(backend, 'readStoredRevision')
      .mockResolvedValueOnce(SessionPersistenceRevision('stale-revision'))
      .mockImplementation(readStoredRevision)
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))

    try {
      await coordinator.append(id, [{
        type: 'turn/start',
        seq: SessionSeq(oneTurnLog().length),
        time: 7,
        data: { turn: 2 },
      }])

      expect(backend.loadAttempts).toBe(2)
      expect(backend.appendAttempts).toBe(1)
      expect(backend.store.get(id)?.events).toHaveLength(oneTurnLog().length + 1)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('inspects an open live turn without balancing it', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))

    try {
      const session = ctx.sessions.create(SessionId('inspect-live-open-turn'))
      session.append('turn/start', { turn: 1 })

      const inspected = await coordinator.inspect(session.id)
      expect(inspected.events).toBe(session.snapshotEvents())
      expect(inspected.events.map(event => event.type)).toEqual(['turn/start'])
      await expect(coordinator.load(session.id)).rejects.toThrow(/live turn is open/)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('keeps synthetic recovery in memory during inspect and commits it only once on prepare', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('inspect-repair-commit')
    backend.store.set(id, {
      meta: meta(id),
      events: [{
        type: 'turn/start',
        seq: SessionSeq(0),
        time: 1,
        data: { turn: 1 },
      }],
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    let first: Awaited<ReturnType<typeof coordinator.prepare>> | undefined
    let second: Awaited<ReturnType<typeof coordinator.prepare>> | undefined

    try {
      const inspected = await coordinator.inspect(id)
      expect(inspected.events.map(event => event.type)).toEqual(['turn/start', 'turn/end'])
      expect(backend.store.get(id)?.events.map(event => event.type)).toEqual(['turn/start'])
      expect(backend.repairAttempts).toBe(0)

      first = await coordinator.prepare(id)
      expect(backend.repairAttempts).toBe(1)
      expect(backend.store.get(id)?.events.map(event => event.type)).toEqual(['turn/start', 'turn/end'])
      first[Symbol.dispose]()

      second = await coordinator.prepare(id)
      expect(second.session).toBe(first.session)
      expect(backend.loadAttempts).toBe(2)
      expect(backend.repairAttempts).toBe(1)
    } finally {
      second?.[Symbol.dispose]()
      first?.[Symbol.dispose]()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('reloads the committed graph when another writer appends after repair', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('repair-external-append')
    backend.store.set(id, {
      meta: meta(id),
      events: [{ type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } }],
    })
    const commitRepair = backend.commitRepair.bind(backend)
    vi.spyOn(backend, 'commitRepair').mockImplementation(async (header, tornMarker, closers) => {
      await commitRepair(header, tornMarker, closers)
      const entry = backend.store.get(id)
      if (entry === undefined) throw new Error('test repair must keep storage materialized')
      const seq = entry.events.length
      entry.events.push(
        { type: 'turn/start', seq: SessionSeq(seq), time: 3, data: { turn: 2 } },
        { type: 'turn/end', seq: SessionSeq(seq + 1), time: 4, data: { turn: 2, reason: { kind: 'completed' } } },
      )
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    let preparation: Awaited<ReturnType<typeof coordinator.prepare>> | undefined

    try {
      preparation = await coordinator.prepare(id)

      expect(preparation.session.snapshotEvents().map(event => event.type)).toEqual([
        'turn/start',
        'turn/end',
        'turn/start',
        'turn/end',
        'session/end-seed',
      ])
      expect(backend.loadAttempts).toBe(2)
      expect(backend.repairAttempts).toBe(1)
    } finally {
      preparation?.[Symbol.dispose]()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('rejects preparation when storage disappears during the post-repair reload', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('repair-disappeared')
    backend.store.set(id, {
      meta: meta(id),
      events: [{ type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } }],
    })
    const commitRepair = backend.commitRepair.bind(backend)
    vi.spyOn(backend, 'commitRepair').mockImplementation(async (header, tornMarker, closers) => {
      await commitRepair(header, tornMarker, closers)
      backend.store.delete(id)
    })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))

    try {
      await expect(coordinator.prepare(id)).rejects.toThrow(/not found/)
      expect(backend.repairAttempts).toBe(1)
      expect(backend.loadAttempts).toBe(2)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('waits for an existing reservation and reuses it after release', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('prepare-reservation-wait')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    let first: Awaited<ReturnType<typeof coordinator.prepare>> | undefined
    let second: Awaited<ReturnType<typeof coordinator.prepare>> | undefined

    try {
      first = await coordinator.prepare(id)
      let secondResolved = false
      const waiting = coordinator.prepare(id).then((preparation) => {
        secondResolved = true
        return preparation
      })
      await Promise.resolve()
      expect(secondResolved).toBe(false)

      first[Symbol.dispose]()
      second = await waiting
      expect(second.session).toBe(first.session)
      expect(backend.loadAttempts).toBe(1)
    } finally {
      second?.[Symbol.dispose]()
      first?.[Symbol.dispose]()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('evicts only ready preparations by LRU capacity', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const firstId = SessionId('preparation-lru-first')
    const secondId = SessionId('preparation-lru-second')
    backend.store.set(firstId, { meta: meta(firstId), events: oneTurnLog() })
    backend.store.set(secondId, { meta: meta(secondId), events: oneTurnLog() })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend, {
        preparedSessionCacheSize: 1,
        writeBatchMaxDelayMs: DEFAULT_WRITE_BATCH_MAX_DELAY_MS,
      })
    }, { inject: ['sessions'] }))

    try {
      await coordinator.inspect(firstId)
      await coordinator.inspect(secondId)
      await coordinator.inspect(firstId)
      expect(backend.loadAttempts).toBe(3)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('rejects append while an unpublished preparation owns the persisted cursor', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('reserved-append')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    let preparation: Awaited<ReturnType<typeof coordinator.prepare>> | undefined

    try {
      preparation = await coordinator.prepare(id)
      await expect(coordinator.append(id, [{
        type: 'turn/start',
        seq: SessionSeq(oneTurnLog().length),
        time: 7,
        data: { turn: 2 },
      }])).rejects.toThrow(/persisted preparation is reserved/)
    } finally {
      preparation?.[Symbol.dispose]()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })
})

describe('PersistenceCoordinator observation cancellation', () => {
  it('promptly rejects a queued inspect without invoking it and keeps the same-id chain healthy', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('queued-inspect-cancellation')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    const loadGate = Promise.withResolvers<boolean>()
    backend.beforeLoadStored = async (attempt) => {
      if (attempt === 1) await loadGate.promise
    }
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))

    try {
      const prior = coordinator.inspect(id)
      await vi.waitFor(() => { expect(backend.loadAttempts).toBe(1) })
      const controller = new AbortController()
      const reason = new Error('queued inspect cancelled')
      const queued = coordinator.inspect(id, controller.signal)
      let observedReason: unknown
      const observedAbort = queued.catch((error: unknown) => {
        observedReason = error
      })

      controller.abort(reason)

      await vi.waitFor(() => { expect(observedReason).toBe(reason) })
      expect(backend.loadAttempts).toBe(1)
      const subsequent = coordinator.inspect(id)
      expect(backend.loadAttempts).toBe(1)

      loadGate.resolve(true)
      await expect(prior).resolves.toMatchObject({ meta: { id } })
      await observedAbort
      await expect(subsequent).resolves.toMatchObject({ meta: { id } })
      expect(backend.loadAttempts).toBe(1)
      await vi.waitFor(() => {
        expect((coordinator as unknown as CoordinatorInternals).chains.size).toBe(0)
      })
    } finally {
      loadGate.resolve(true)
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('keeps a shared cold read alive when its creating inspect is cancelled', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('creating-inspect-cancellation')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    const loadGate = Promise.withResolvers<boolean>()
    backend.beforeLoadStored = () => loadGate.promise.then(() => undefined)
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    let prepared: Awaited<ReturnType<typeof coordinator.prepare>> | undefined

    try {
      const controller = new AbortController()
      const reason = new Error('creating inspect cancelled')
      const inspection = coordinator.inspect(id, controller.signal)
      await vi.waitFor(() => { expect(backend.loadAttempts).toBe(1) })
      const reservation = coordinator.prepare(id)

      controller.abort(reason)
      await expect(inspection).rejects.toBe(reason)
      loadGate.resolve(true)
      prepared = await reservation
      expect(prepared.session.id).toBe(id)
      expect(backend.loadAttempts).toBe(1)
    } finally {
      loadGate.resolve(true)
      prepared?.[Symbol.dispose]()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('preserves inspect cancellation when the session concurrently becomes live', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('cancelled-inspect-became-live')
    backend.store.set(id, { meta: meta(id), events: oneTurnLog() })
    const controller = new AbortController()
    const reason = new Error('inspect cancelled while publishing')
    backend.beforeLoadStored = async () => {
      controller.abort(reason)
      throw new Error('load stopped after cancellation')
    }
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const live = Session.create(id, oneTurnLog(), meta(id))
    const get = vi.spyOn(ctx.sessions, 'get')
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce(live)

    try {
      await expect(coordinator.inspect(id, controller.signal)).rejects.toBe(reason)
    } finally {
      get.mockRestore()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('readFrom via the seek hook: serves the suffix, maps undefined to not-found, and relays hook failures by abort state', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const id = SessionId('seek-read-from')
    const log = oneTurnLog()
    backend.store.set(id, { meta: meta(id), events: log })
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))

    try {
      // Happy path through the hook: only the suffix comes back, detached.
      backend.seekHook = async (hookId, fromSeq) => {
        const entry = backend.store.get(hookId)
        if (entry === undefined) return undefined
        return {
          meta: structuredClone(entry.meta),
          inheritedEventCount: SessionLogOffset(entry.inheritedEventCount ?? 0),
          events: entry.events.filter(e => e.seq >= fromSeq),
        }
      }
      const suffix = await coordinator.readFrom(id, SessionLogOffset(3))
      expect(suffix.events).toEqual(log.slice(3))
      // The hook's `undefined` is the backend contract's not-found result.
      await expect(coordinator.readFrom(SessionId('missing-seek'), SessionLogOffset(0)))
        .rejects.toThrow('not found')

      // A hook failure with no cancellation in play propagates as-is.
      const hookFailure = new Error('seek backend exploded')
      backend.seekHook = () => Promise.reject(hookFailure)
      await expect(coordinator.readFrom(id, SessionLogOffset(0))).rejects.toBe(hookFailure)

      // A hook failure after cancellation surfaces the caller's abort reason,
      // not the backend's internal teardown error. The abort fires only once
      // the hook is provably entered, so the failure exercises the catch (not
      // the pre-invocation throwIfAborted).
      const controller = new AbortController()
      const reason = new Error('read-from cancelled mid-hook')
      let hookEntered = false
      backend.seekHook = async (_hookId, _fromSeq, signal) => {
        hookEntered = true
        await new Promise<void>((resolve) => { signal?.addEventListener('abort', () => { resolve() }, { once: true }) })
        throw new Error('backend teardown after abort')
      }
      const pending = coordinator.readFrom(id, SessionLogOffset(0), controller.signal)
      const observed = pending.catch((error: unknown) => error)
      await vi.waitFor(() => { expect(hookEntered).toBe(true) })
      controller.abort(reason)
      expect(await observed).toBe(reason)
    } finally {
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('rejects a cancelled inspect while an in-flight retirement drain is still pending', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    let coordinator!: PersistenceCoordinator<never>
    const backendFiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const internals = coordinator as unknown as CoordinatorInternals
    const appendGate = Promise.withResolvers<boolean>()
    backend.beforeAppend = async () => { await appendGate.promise }

    try {
      const id = SessionId('retiring-inspect')
      let session!: Session
      const sessionFiber = await ctx.plugin(Object.assign((inner: Context) => {
        session = inner.sessions.create(id)
      }, { inject: ['sessions'] }))
      session.append('turn/start', { turn: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      // Dispose the session so retirement starts; its append is gated, so the
      // retirement promise stays pending in the coordinator.
      await sessionFiber.dispose()
      await vi.waitFor(() => { expect(internals.retirements.has(id)).toBe(true) })
      const baselineLoads = backend.loadAttempts

      const controller = new AbortController()
      const reason = new Error('inspect cancelled during retirement')
      const pending = coordinator.inspect(id, controller.signal)
      let observedReason: unknown
      const observed = pending.catch((error: unknown) => { observedReason = error })

      // Cancel before the gated retirement can settle: the inspect must reject
      // promptly instead of waiting for the drain, and must never reach the
      // backend read.
      controller.abort(reason)
      await vi.waitFor(() => { expect(observedReason).toBe(reason) })
      expect(backend.loadAttempts).toBe(baselineLoads)

      appendGate.resolve(true)
      await observed
    } finally {
      appendGate.resolve(true)
      await backendFiber.dispose()
      await ctx.fiber.dispose()
    }
  })
})

describe('PersistenceCoordinator retirement', () => {
  it('a retiring unmaterialized owner without buffered events releases its id', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const backendFiber = await ctx.plugin(Object.assign((inner: Context) => {
      new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const loadGate = Promise.withResolvers<boolean>()
    backend.beforeLoadStored = async (attempt) => {
      if (attempt === 1) await loadGate.promise
    }

    try {
      const id = SessionId('retiring-lazy-owner')
      const firstFiber = await ctx.plugin(Object.assign((inner: Context) => {
        inner.sessions.create(id)
      }, { inject: ['sessions'] }))
      await vi.waitFor(() => { expect(backend.loadAttempts).toBe(1) })
      await firstFiber.dispose()

      let reuse!: Session
      await ctx.plugin(Object.assign((inner: Context) => {
        reuse = inner.sessions.create(id)
      }, { inject: ['sessions'] }))
      const reuseFlush = ctx.sessions.flush(reuse)

      loadGate.resolve(true)
      await expect(reuseFlush).resolves.toBe(true)
    } finally {
      loadGate.resolve(true)
      await backendFiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('a superseded retirement leaves the successor lifecycle\'s pending drain in place', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    let coordinator!: PersistenceCoordinator<never>
    const backendFiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const internals = coordinator as unknown as CoordinatorInternals
    const readGate = Promise.withResolvers<boolean>()

    try {
      const id = SessionId('superseded-retirement')
      // First lifecycle: unmaterialized (zero events), so a same-id successor
      // may legally reclaim the abandoned id later.
      let first!: Session
      const firstFiber = await ctx.plugin(Object.assign((inner: Context) => {
        first = inner.sessions.create(id)
      }, { inject: ['sessions'] }))
      await ctx.sessions.flush(first)

      // Occupy the per-id serialize chain with a gated physical read:
      // inspect() correctly borrows the still-live Session without entering
      // the backend chain, while both retirements must queue behind readFrom().
      const readEntered = Promise.withResolvers<undefined>()
      backend.seekHook = async () => {
        readEntered.resolve(undefined)
        await readGate.promise
        return undefined
      }
      const parked = coordinator.readFrom(id, SessionLogOffset(0)).catch((error: unknown) => error)
      await readEntered.promise

      // First retirement queues behind the gate and stays pending.
      await firstFiber.dispose()
      await vi.waitFor(() => { expect(internals.retirements.has(id)).toBe(true) })
      const firstRetirement = internals.retirements.get(id)

      // Successor lifecycle retires while the first drain is still in flight:
      // retire() replaces the map entry synchronously.
      const secondFiber = await ctx.plugin(Object.assign((inner: Context) => {
        inner.sessions.create(id)
      }, { inject: ['sessions'] }))
      await secondFiber.dispose()
      await vi.waitFor(() => {
        expect(internals.retirements.get(id)).not.toBe(firstRetirement)
      })

      // Release the chain: the first drain settles and its forget() must not
      // delete the successor's entry (exact-entry guard); the successor's own
      // forget() then clears the map.
      readGate.resolve(true)
      expect(await parked).toBeInstanceOf(Error) // the parked inspect (not found) is observed
      await firstRetirement
      await vi.waitFor(() => { expect(internals.retirements.has(id)).toBe(false) })
    } finally {
      readGate.resolve(true)
      await backendFiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('a replacement queued before retirement cleanup still collides with the live owner', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    const backendFiber = await ctx.plugin(Object.assign((inner: Context) => {
      new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const appendGate = Promise.withResolvers<boolean>()

    try {
      const id = SessionId('retiring-live-owner')
      let first!: Session
      const firstFiber = await ctx.plugin(Object.assign((inner: Context) => {
        first = inner.sessions.create(id)
      }, { inject: ['sessions'] }))
      await ctx.sessions.flush(first)
      backend.beforeAppend = async () => { await appendGate.promise }
      first.append('turn/start', { turn: 1 })
      first.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await vi.waitFor(() => { expect(backend.appendAttempts).toBe(1) })
      await firstFiber.dispose()

      let reuse!: Session
      await ctx.plugin(Object.assign((inner: Context) => {
        reuse = inner.sessions.create(id)
      }, { inject: ['sessions'] }))
      const reuseFlush = ctx.sessions.flush(reuse)

      appendGate.resolve(true)
      await expect(reuseFlush).rejects.toThrow(/bound to a different live session/)
      expect(backend.store.get(id)?.events.map(event => event.seq)).toEqual([0, 1])
    } finally {
      appendGate.resolve(true)
      await backendFiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('a racing cold load survives retirement cleanup and converges on a live publisher', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    let coordinator!: PersistenceCoordinator<never>
    const backendFiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const appendGate = Promise.withResolvers<boolean>()
    const loadGate = Promise.withResolvers<boolean>()

    try {
      const id = SessionId('retiring-buffered-owner')
      let first!: Session
      const firstFiber = await ctx.plugin(Object.assign((inner: Context) => {
        first = inner.sessions.create(id)
      }, { inject: ['sessions'] }))
      await ctx.sessions.flush(first)
      backend.beforeAppend = async () => { await appendGate.promise }
      first.append('turn/start', { turn: 1 })
      first.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await vi.waitFor(() => { expect(backend.appendAttempts).toBe(1) })
      await firstFiber.dispose()
      const baselineLoads = backend.loadAttempts
      backend.beforeLoadStored = async () => { await loadGate.promise }
      const coldLoad = coordinator.load(id)

      appendGate.resolve(true)
      await vi.waitFor(() => { expect(backend.loadAttempts).toBe(baselineLoads + 1) })

      // A live publish wins over the in-flight cold read; the publisher's own
      // adoption still enforces the durable prefix, so an empty-seed reuse
      // fails its initialization as an id collision rather than clobbering.
      let reuse!: Session
      await ctx.plugin(Object.assign((inner: Context) => {
        reuse = inner.sessions.create(id)
      }, { inject: ['sessions'] }))

      loadGate.resolve(true)
      await expect(coldLoad).rejects.toThrow(/id collision/)
      await expect(ctx.sessions.flush(reuse)).rejects.toThrow(/id collision/)
      await vi.waitFor(() => {
        expect(backend.store.get(id)?.events.map(event => event.seq)).toEqual([0, 1])
      })
    } finally {
      appendGate.resolve(true)
      loadGate.resolve(true)
      await backendFiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('a settled chain tail cannot delete a newer operation for the same id', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const internals = coordinator as unknown as CoordinatorInternals
    const first = Promise.withResolvers<boolean>()
    const second = Promise.withResolvers<boolean>()
    backend.beforeAppend = async (attempt) => {
      if (attempt === 1) await first.promise
      if (attempt === 2) await second.promise
    }

    try {
      const id = SessionId('chain-tail')
      await coordinator.create(meta(id))
      const firstAppend = coordinator.append(id, [{
        type: 'turn/start',
        seq: SessionSeq(0),
        time: 1,
        data: { turn: 1 },
      }])
      const secondAppend = coordinator.append(id, [{
        type: 'turn/end',
        seq: SessionSeq(1),
        time: 2,
        data: { turn: 1, reason: { kind: 'completed' } },
      }])

      await vi.waitFor(() => { expect(backend.appendAttempts).toBe(1) })
      first.resolve(true)
      await vi.waitFor(() => { expect(backend.appendAttempts).toBe(2) })
      expect(internals.chains.size).toBe(1)
      second.resolve(true)
      await Promise.all([firstAppend, secondAppend])
      await vi.waitFor(() => { expect(internals.chains.size).toBe(0) })
      expect(backend.store.get(id)?.events.map(event => event.seq)).toEqual([0, 1])
    } finally {
      first.resolve(true)
      second.resolve(true)
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('backend teardown retries a failed session retirement before close', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    let coordinator!: PersistenceCoordinator<never>
    const backendFiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const internals = coordinator as unknown as CoordinatorInternals
    let retryEnabled = false
    backend.beforeAppend = async () => {
      if (!retryEnabled) {
        backend.lifecycle.push('append-failed')
        throw new Error('transient append failure')
      }
      backend.lifecycle.push('append-committed')
    }

    try {
      let session!: Session
      const sessionFiber = await ctx.plugin(Object.assign((inner: Context) => {
        session = inner.sessions.create(SessionId('retry-retirement'))
      }, { inject: ['sessions'] }))
      session.append('turn/start', { turn: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await sessionFiber.dispose()

      await vi.waitFor(() => {
        expect(backend.appendAttempts).toBeGreaterThanOrEqual(1)
        expect([...internals.live.values()][0]?.writes.hasWork).toBe(true)
        expect([...internals.live.values()][0]?.writes.active).toBeUndefined()
      })

      retryEnabled = true
      await backendFiber.dispose()
      expect(backend.store.get(SessionId('retry-retirement'))?.events.map(event => event.seq)).toEqual([0, 1])
      expect(backend.lifecycle.at(-2)).toBe('append-committed')
      expect(backend.lifecycle.at(-1)).toBe('close')
    } finally {
      await backendFiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('backend teardown waits for an in-flight session retirement before close', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    let coordinator!: PersistenceCoordinator<never>
    const backendFiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const internals = coordinator as unknown as CoordinatorInternals
    const appendGate = Promise.withResolvers<boolean>()
    backend.beforeAppend = async () => {
      backend.lifecycle.push('append-started')
      await appendGate.promise
      backend.lifecycle.push('append-committed')
    }

    try {
      let session!: Session
      const sessionFiber = await ctx.plugin(Object.assign((inner: Context) => {
        session = inner.sessions.create(SessionId('inflight-retirement'))
      }, { inject: ['sessions'] }))
      session.append('turn/start', { turn: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await sessionFiber.dispose()
      await vi.waitFor(() => {
        expect(backend.appendAttempts).toBe(1)
        expect(internals.live.size).toBe(1)
        expect([...internals.live.values()][0]?.writes.active).toBeInstanceOf(Promise)
      })

      let disposed = false
      const teardown = backendFiber.dispose().then(() => { disposed = true })
      await Promise.resolve()
      expect(disposed).toBe(false)
      expect(backend.lifecycle).toEqual(['append-started'])

      appendGate.resolve(true)
      await teardown
      expect(backend.store.get(SessionId('inflight-retirement'))?.events.map(event => event.seq)).toEqual([0, 1])
      expect(backend.lifecycle).toEqual(['append-started', 'append-committed', 'close'])
    } finally {
      appendGate.resolve(true)
      await backendFiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('backend teardown waits for a detached public append before close', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const backend = new ControlledBackend()
    let coordinator!: PersistenceCoordinator<never>
    const fiber = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, backend)
    }, { inject: ['sessions'] }))
    const appendGate = Promise.withResolvers<boolean>()
    backend.beforeAppend = async () => {
      backend.lifecycle.push('append-started')
      await appendGate.promise
      backend.lifecycle.push('append-committed')
    }

    try {
      const id = SessionId('inflight-public-append')
      await coordinator.create(meta(id))
      const append = coordinator.append(id, [{
        type: 'turn/start',
        seq: SessionSeq(0),
        time: 1,
        data: { turn: 1 },
      }])
      await vi.waitFor(() => { expect(backend.appendAttempts).toBe(1) })

      let disposed = false
      const teardown = fiber.dispose().then(() => { disposed = true })
      await Promise.resolve()
      expect(disposed).toBe(false)

      appendGate.resolve(true)
      await Promise.all([append, teardown])
      expect(backend.lifecycle).toEqual(['append-started', 'append-committed', 'close'])
    } finally {
      appendGate.resolve(true)
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })
})

describe('SessionPersistence service registration', () => {
  it('provides a cancellation-aware default preparation for simple backends', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const fiber = await ctx.plugin(MemoryPersistence)
    const m = meta('default-preparation')
    await ctx.sessionPersistence.createStored(m)
    await ctx.sessionPersistence.append(m.id, oneTurnLog())
    const defaultPrepare = SessionPersistence.prototype.prepare.bind(ctx.sessionPersistence)

    const preparation = await defaultPrepare(m.id)
    expect(preparation.session.header).toEqual(m)
    preparation[Symbol.dispose]()

    const preAborted = new AbortController()
    const preAbortReason = new Error('pre-aborted preparation')
    preAborted.abort(preAbortReason)
    await expect(defaultPrepare(m.id, preAborted.signal))
      .rejects.toBe(preAbortReason)

    const postAborted = new AbortController()
    const postAbortReason = new Error('post-load preparation abort')
    const originalLoad = ctx.sessionPersistence.load.bind(ctx.sessionPersistence)
    ctx.sessionPersistence.load = async (id) => {
      const loaded = await originalLoad(id)
      postAborted.abort(postAbortReason)
      return loaded
    }
    await expect(defaultPrepare(m.id, postAborted.signal))
      .rejects.toBe(postAbortReason)

    await fiber.dispose()
  })

  it('requires SessionStore for the default preparation', async () => {
    const id = SessionId('default-preparation-without-store')
    const persistence = {
      ctx: new Context(),
      load: () => Promise.resolve({ meta: meta(id), events: oneTurnLog() }),
    } as unknown as SessionPersistence

    await expect(SessionPersistence.prototype.prepare.call(persistence, id))
      .rejects.toThrow(/SessionStore is not configured/)
  })

  it('registers as ctx.sessionPersistence and is removed on fiber dispose (HMR safety)', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const fiber = await ctx.plugin(MemoryPersistence)
    expect(ctx.sessionPersistence).toBeInstanceOf(SessionPersistence)

    await fiber.dispose()
    expect(ctx.sessionPersistence).toBeUndefined()
  })

  it('round-trips through the registered service instance', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const fiber = await ctx.plugin(MemoryPersistence)
    const m = meta('reg')
    await ctx.sessionPersistence.createStored(m)
    await ctx.sessionPersistence.append(m.id, oneTurnLog())
    const loaded = await ctx.sessionPersistence.load(m.id)
    expect(loaded.events).toHaveLength(6)
    await fiber.dispose()
  })

  it('rejects non-JSON session metadata before registering lazy state', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const fiber = await ctx.plugin(MemoryPersistence)
    const invalid = { ...meta('invalid-meta'), createdAt: 1n as unknown as number }

    await expect(ctx.sessionPersistence.createStored(invalid))
      .rejects.toThrow('session metadata must be losslessly JSON-serializable')
    await fiber.dispose()
  })

  it('rejects a legacy header delta from a pre-change live producer', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const fiber = await ctx.plugin(MemoryPersistence)
    const session = ctx.sessions.create(SessionId('legacy-live'), { meta: { cwd: '/legacy' } })
    // Model the runtime shape available to JavaScript or a hot-loaded plugin
    // compiled against the obsolete event vocabulary.
    const appendLegacy = session.append.bind(session) as (type: string, data: unknown) => SessionEvent
    expect(() => appendLegacy('request/header-delta', { config: { model: 'legacy' } }))
      .toThrow(/unsupported legacy request\/header-delta format/)
    expect(session.snapshotEvents()).toHaveLength(0)
    await fiber.dispose()
  })

  it('rejects a legacy fallback header buffered by a pre-change live producer', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const fiber = await ctx.plugin(MemoryPersistence)
    const session = ctx.sessions.create(SessionId('legacy-fallback-live'), { meta: { cwd: '/legacy' } })
    const appendLegacy = session.append.bind(session) as (type: string, data: unknown) => SessionEvent

    expect(() => appendLegacy('request/header', legacyFallbackHeader().data))
      .toThrow('unsupported legacy request/header reason "fallback"')
    expect(session.snapshotEvents()).toHaveLength(0)
    await fiber.dispose()
  })

  it('rejects a legacy stored prefix during live HMR adoption', async () => {
    const id = SessionId('legacy-hmr')
    const m = meta(id, '/legacy')
    const legacy = legacyHeaderDelta()
    const store: MemoryStore = new Map([[id, { meta: m, events: [legacy] }]])
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    // A current live session cannot carry the obsolete event in its seed, but
    // HMR still has to identify the persisted prefix as unsupported rather than
    // treating it as an ordinary live-prefix collision.
    const session = ctx.sessions.create(id, { meta: { cwd: '/legacy' } })
    const fiber = await ctx.plugin(MemoryPersistence, { store })

    await expect(ctx.sessions.flush(session))
      .rejects.toThrow(/unsupported legacy request\/header-delta event at seq 0/)
    await Promise.allSettled([fiber.dispose()])
  })

  it.each(['receipt', 'observed', 'unpublished'])('validates a live suffix against a historical prefix (%s)', async (state) => {
    const id = SessionId('migrated-live-prefix')
    const legacyVersion: number = 2
    const header = { ...meta(id), version: legacyVersion as SessionHeader['version'], agentPreset: 'code' }
    const predecessor = { meta: header, events: oneTurnLog() }
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const reader = new ControlledBackend()
    reader.store.set(id, predecessor)
    let coordinator!: PersistenceCoordinator<never>
    const readProvider = await ctx.plugin(Object.assign((inner: Context) => {
      coordinator = new PersistenceCoordinator(inner, reader)
    }, { inject: ['sessions'] }))
    const expected = await coordinator.inspect(id)
    await readProvider.dispose()
    const session = ctx.sessions.create(id, {
      meta: expected.meta,
      seed: expected.events,
    })
    session.append('turn/start', { turn: 2 })
    const medium = new ControlledBackend()
    medium.store.set(id, predecessor)
    const migrateStored = vi.fn(async (
      _source: SessionStorageMetadata, target: SessionStorageMetadata, migrated: readonly SessionEvent[],
    ) => {
      if (state === 'unpublished') return undefined
      medium.store.set(id, { ...target, events: [...migrated] })
      const revision = await medium.readStoredRevision(id)
      if (revision === undefined) throw new Error('committed Session was not found')
      return state === 'receipt' ? revision : undefined
    })
    const backend: PersistenceBackend<never> = {
      name: medium.name,
      loadStored: medium.loadStored.bind(medium),
      readStoredRevision: medium.readStoredRevision.bind(medium),
      appendBatch: medium.appendBatch.bind(medium),
      commitRepair: medium.commitRepair.bind(medium),
      listStored: medium.listStored.bind(medium),
      close: medium.close.bind(medium),
      supportsBodyMigration: true,
      migrateStored,
    }
    try {
      await ctx.plugin(Object.assign((inner: Context) => {
        new PersistenceCoordinator(inner, backend)
      }, { inject: ['sessions'] }))
      if (state === 'unpublished') {
        await expect(ctx.sessions.flush(session)).rejects.toMatchObject({ code: 'dependency' })
        expect(medium.store.get(id)).toEqual(predecessor)
        return
      }
      await expect(ctx.sessions.flush(session)).resolves.toBe(true)
      expect(migrateStored).toHaveBeenCalledOnce()
      expect(medium.store.get(id)?.meta).toMatchObject({ version: SESSION_FORMAT_VERSION, agentPreset: 'ptc' })
      expect(medium.store.get(id)?.events.map(event => event.type)).toEqual([
        ...expected.events.map(event => event.type), 'session/end-seed', 'turn/start',
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects a stored legacy fallback header during load', async () => {
    const id = SessionId('legacy-fallback-load')
    const m = meta(id, '/legacy')
    const store: MemoryStore = new Map([[id, { meta: m, events: [legacyFallbackHeader()] }]])
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const fiber = await ctx.plugin(MemoryPersistence, { store })

    await expect(ctx.sessionPersistence.load(id))
      .rejects.toThrow('unsupported legacy request/header reason "fallback" at seq 0')
    await fiber.dispose()
  })

  it('rejects a stored legacy named-mode event during load', async () => {
    const id = SessionId('legacy-mode-load')
    const m = meta(id, '/legacy')
    const store: MemoryStore = new Map([[id, { meta: m, events: [legacyModeSet()] }]])
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const fiber = await ctx.plugin(MemoryPersistence, { store })

    await expect(ctx.sessionPersistence.load(id))
      .rejects.toThrow('unsupported legacy mode/set event at seq 0')
    await fiber.dispose()
  })

  it('surfaces a migration refusal unwrapped instead of as stored corruption', async () => {
    const id = SessionId('legacy-mode-migration')
    const m = { ...meta(id, '/legacy'), version: 0 } as unknown as SessionHeader
    const store: MemoryStore = new Map([[id, { meta: m, events: [legacyModeSet()] }]])
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const fiber = await ctx.plugin(MemoryPersistence, { store })

    // The format catalog refuses the log; it is an intact artifact this build
    // declines to migrate, not damaged storage.
    await expect(ctx.sessionPersistence.load(id))
      .rejects.toBeInstanceOf(SessionFormatUnsupportedMigrationError)
    await fiber.dispose()
  })

  it('retires all coordinator bookkeeping for disposed sessions', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const fiber = await ctx.plugin(MemoryPersistence)
    const { coordinator } = ctx.sessionPersistence as unknown as { coordinator: CoordinatorInternals }

    try {
      for (let index = 0; index < 3; index += 1) {
        let session!: Session
        const sessionFiber = await ctx.plugin(Object.assign((inner: Context) => {
          session = inner.sessions.create(SessionId(`disposed-${index}`))
        }, { inject: ['sessions'] }))
        session.append('turn/start', { turn: 1 })
        session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        await ctx.sessions.flush(session)
        await sessionFiber.dispose()
      }

      await vi.waitFor(() => {
        expect(ctx.sessions.list()).toHaveLength(0)
        expect({
          states: coordinator.states.size,
          live: coordinator.live.size,
          chains: coordinator.chains.size,
        }).toEqual({ states: 0, live: 0, chains: 0 })
      })
    } finally {
      await fiber.dispose()
    }
  })
})
