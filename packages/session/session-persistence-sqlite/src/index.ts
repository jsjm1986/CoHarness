/**
 * Opt-in SQLite persistence provider. Logical sessions remain unchanged;
 * the physical backend stores one scalar row per event under schema 21.
 * @module @deepseek-ai/dsh-session-persistence-sqlite
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionLogOffset,
  SessionPreparation,
} from '@deepseek-ai/dsh-session'
import {
  DEFAULT_MAX_PENDING_BYTES_PER_SESSION,
  DEFAULT_MAX_PENDING_EVENTS_PER_SESSION,
  DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  DEFAULT_WRITE_BATCH_MAX_DELAY_MS,
  MAX_WRITE_BATCH_DELAY_MS,
  mountPersistenceProvider,
  PersistenceCoordinator,
  SessionPersistence,
  type SessionEventSuffix,
  type SessionInspection,
  type SessionLocation,
  type SessionPersistenceRevision as PersistenceRevision,
  type SessionPersistenceSnapshot,
  type SessionStorageMetadata,
} from '@deepseek-ai/dsh-session-persistence'
import type { JournalMode } from './schema.ts'
import { SqliteStore } from './store.ts'

export { SCHEMA_VERSION } from './schema.ts'
export { loadNodeSqlite } from './store.ts'

/** Default wait for another SQLite connection's write reservation. */
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000
/** Largest busy timeout accepted by SQLite's signed millisecond interface. */
export const MAX_BUSY_TIMEOUT_MS = 2_147_483_647

/** Plugin configuration. */
export interface Config {
  /** SQLite database path, or `:memory:` for an in-process database. */
  path: string
  /** Durable SQLite journal mode; defaults to `wal`. */
  journalMode?: JournalMode
  /** Maximum wait for another SQLite connection's lock; defaults to 5,000 ms. */
  busyTimeoutMs?: number
  /** Maximum cold Session preparations retained for history-to-resume reuse. */
  preparedSessionCacheSize?: number
  /** Fixed live-event coalescing window; not a backend completion deadline. */
  writeBatchMaxDelayMs?: number
  /** Maximum events retained in one live session's pending write queue. */
  maxPendingEvents?: number
  /** Maximum UTF-8 JSON bytes retained in one live session's pending write queue. */
  maxPendingBytes?: number
}

/**
 * SQLite `SessionPersistence` provider with a schema-owned physical codec.
 */
export class SqliteSessionPersistence extends SessionPersistence {
  override readonly supportsRawArtifacts = false
  override readonly name = 'session-persistence-sqlite'

  static inject = ['sessions']

  static Config: z<Config> = z.object({
    path: z.string().required(),
    journalMode: z.union(['wal', 'delete', 'truncate', 'persist'] as const).default('wal'),
    busyTimeoutMs: z.number().step(1).min(0).max(MAX_BUSY_TIMEOUT_MS).default(DEFAULT_BUSY_TIMEOUT_MS),
    preparedSessionCacheSize: z.number().step(1).min(1).default(DEFAULT_PREPARED_SESSION_CACHE_SIZE),
    writeBatchMaxDelayMs: z.number().step(1).min(1).max(MAX_WRITE_BATCH_DELAY_MS)
      .default(DEFAULT_WRITE_BATCH_MAX_DELAY_MS),
    maxPendingEvents: z.number().step(1).min(1).default(DEFAULT_MAX_PENDING_EVENTS_PER_SESSION),
    maxPendingBytes: z.number().step(1).min(1).default(DEFAULT_MAX_PENDING_BYTES_PER_SESSION),
  })

  private readonly store: SqliteStore
  private readonly coordinator: PersistenceCoordinator<number>

  constructor(ctx: Context, public config: Config, resources = ctx) {
    super(ctx)
    const preparedSessionCacheSize = config.preparedSessionCacheSize
      ?? DEFAULT_PREPARED_SESSION_CACHE_SIZE
    const writeBatchMaxDelayMs = config.writeBatchMaxDelayMs
      ?? DEFAULT_WRITE_BATCH_MAX_DELAY_MS
    const maxPendingEvents = config.maxPendingEvents ?? DEFAULT_MAX_PENDING_EVENTS_PER_SESSION
    const maxPendingBytes = config.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES_PER_SESSION
    this.store = new SqliteStore({
      path: config.path,
      journalMode: config.journalMode ?? 'wal',
      busyTimeoutMs: config.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS,
    })
    this.coordinator = new PersistenceCoordinator(resources, this.store, {
      preparedSessionCacheSize,
      writeBatchMaxDelayMs,
      maxPendingEvents,
      maxPendingBytes,
    })
  }

  /** Reject self-contained path and ownership failures without loading Node SQLite. */
  async [Service.init](): Promise<void> {
    await this.store.validatePath()
  }

  /** SQLite has one database, not an independent per-session artifact. */
  override locate(_meta: SessionHeader): SessionLocation | undefined {
    return undefined
  }

  /* jscpd:ignore-start -- each persistence provider repeats the narrow Service Definition adapter. */
  override createStored(meta: SessionHeader, inheritedEventCount?: SessionLogOffset): Promise<void> {
    if (meta.sshTarget !== undefined) return Promise.reject(new Error('SQLite Session storage cannot retain a managed SSH target'))
    return this.coordinator.create(meta, inheritedEventCount)
  }

  override materializeDetached(id: SessionId): Promise<void> {
    return this.coordinator.materializeDetached(id)
  }

  override discardDetached(id: SessionId): Promise<void> {
    return this.coordinator.discardDetached(id)
  }

  protected override pendingStorage(id: SessionId): SessionStorageMetadata | undefined {
    return this.coordinator.pendingStorage(id)
  }

  override listPending(): readonly SessionStorageMetadata[] {
    return this.coordinator.listPending()
  }

  override isPending(id: SessionId): boolean {
    return this.coordinator.isPending(id)
  }

  override liveStorage(id: SessionId): Promise<SessionStorageMetadata | undefined> {
    return this.coordinator.liveStorage(id)
  }

  /** Persist an empty session as a metadata row without an event row. */
  override ensureMaterialized(session: import('@deepseek-ai/dsh-session').Session): Promise<void> {
    return this.coordinator.ensureMaterialized(session)
  }

  override append(id: SessionId, events: readonly SessionEvent[]): Promise<void> {
    return this.coordinator.append(id, events)
  }

  override prepare(id: SessionId, signal?: AbortSignal): Promise<SessionPreparation> {
    return this.coordinator.prepare(id, signal)
  }

  override load(id: SessionId): Promise<SessionInspection> {
    return this.coordinator.load(id)
  }

  override inspect(id: SessionId, signal?: AbortSignal): Promise<SessionInspection> {
    return this.coordinator.inspect(id, signal)
  }

  override readFrom(id: SessionId, fromSeq: SessionLogOffset, signal?: AbortSignal): Promise<SessionEventSuffix> {
    return this.coordinator.readFrom(id, fromSeq, signal)
  }

  /** Publish the migrated generation: event rows and header in one transaction.
   * @param sourceStorage - legacy storage metadata.
   * @param currentStorage - normalized storage metadata.
   * @param events - validated events.
   * @param sourceRevision - revision used for compare-and-swap.
   * @param signal - optional cancellation before the synchronous transaction.
   * @returns the successor revision committed by the transaction.
   */
  migrateStored(
    sourceStorage: SessionStorageMetadata,
    currentStorage: SessionStorageMetadata,
    events: readonly SessionEvent[],
    sourceRevision: PersistenceRevision,
    signal?: AbortSignal,
  ): Promise<PersistenceRevision> {
    return this.store.migrateStored(sourceStorage, currentStorage, events, sourceRevision, signal)
  }
  /* jscpd:ignore-end */

  override listStored(signal?: AbortSignal): Promise<SessionHeader[]> {
    return this.store.listStored(signal)
  }

  override revision(id: SessionId, signal?: AbortSignal): Promise<PersistenceRevision | undefined> {
    return this.store.readStoredRevision(id, signal)
  }

  protected override storedSnapshot(id: SessionId, signal?: AbortSignal): Promise<SessionPersistenceSnapshot | undefined> {
    return this.store.readSnapshot(id, signal)
  }

  override readHeader(id: SessionId, signal?: AbortSignal): Promise<SessionHeader | undefined> {
    return this.store.readHeader(id, signal)
  }

  override listSnapshots(signal?: AbortSignal): Promise<SessionPersistenceSnapshot[]> {
    return this.store.listSnapshots(signal)
  }
}

/** Mount SQLite Session persistence with database ownership retained through consumer cleanup. */
export default {
  name: 'session-persistence-sqlite',
  inject: SqliteSessionPersistence.inject,
  Config: SqliteSessionPersistence.Config,
  apply(ctx: Context, config: Config): Promise<void> {
    return mountPersistenceProvider(ctx, 'session-persistence-sqlite', async (service, resources) => {
      await new SqliteSessionPersistence(service, config, resources)[Service.init]()
    })
  },
}
