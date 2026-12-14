/**
 * SQLite storage primitives: transactional append-batch packing, physical
 * reads, schema validation, revisions, repair, and lifecycle closure.
 * @module @deepseek-ai/dsh-session-persistence-sqlite/store
 */

import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import {
  SessionId,
  type SessionEvent,
  type SessionHeader,
  type SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import {
  SessionAlreadyExistsError,
  SessionPersistenceRevision,
  sessionContentMetadata,
  type PersistenceBackend,
  type SessionPersistenceRevision as PersistenceRevision,
  type SessionPersistenceSnapshot,
  type SessionStorageMetadata,
  type StoredPrefix,
  type StoredSuffix,
} from '@deepseek-ai/dsh-session-persistence'
import {
  bindRecord,
  scanRows,
  type BoundRecord,
} from './compression.ts'
import {
  type EventRow,
  type JournalMode,
  decodeEventRow,
  decodeSessionRow,
  decodeStoreIdentity,
  createExpectedSchema,
  openDatabase,
  validateSchemaForMutation,
  rowToMeta,
  rowToStorage,
  type SessionRow,
} from './schema.ts'
import { sql } from './sql.ts'

/** Storage options resolved by the service provider. */
export interface SqliteStoreOptions {
  readonly path: string
  readonly journalMode: JournalMode
  readonly busyTimeoutMs: number
}

/** Extended SQLite result codes carry SQLITE_BUSY or SQLITE_LOCKED in the low byte. */
function isOpenContention(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code: unknown = Reflect.get(error, 'errcode')
  if (typeof code !== 'number' || !Number.isSafeInteger(code) || code < 0) return false
  const primary = code & 0xff
  return primary === 5 || primary === 6
}

/** SQLite implementation of the coordinator's physical backend hooks. */
export class SqliteStore implements PersistenceBackend<number> {
  readonly name = 'session-persistence-sqlite'
  readonly supportsBodyMigration = true
  private db!: DatabaseSync
  private databaseConstructor!: typeof import('node:sqlite')['DatabaseSync']
  private storeIdentity!: string
  private verifiedSchema: ReturnType<typeof validateSchemaForMutation> | undefined
  private expectedSchema!: ReturnType<typeof createExpectedSchema>
  private databasePath!: string
  private opened = false
  private pathReady: Promise<void> | undefined
  private ready: Promise<void> | undefined
  private closing: Promise<void> | undefined

  constructor(private readonly options: SqliteStoreOptions) {}

  /**
   * Validate filesystem ownership without importing or opening Node SQLite.
   * @returns settlement of the store's one path-validation operation.
   */
  validatePath(): Promise<void> {
    if (this.closing !== undefined) return Promise.reject(new Error('SQLite Session store is closed'))
    this.pathReady ??= this.preparePath(this.options.path)
    return this.pathReady
  }

  /**
   * Lazily open and validate the database on first persistence use.
   * Concurrent callers share an attempt. Only lock contention permits a new attempt on the next call.
   * @returns settlement of the current database-open operation.
   */
  open(): Promise<void> {
    if (this.closing !== undefined) return Promise.reject(new Error('SQLite Session store is closed'))
    this.ready ??= this.openDb().catch((error: unknown) => {
      if (isOpenContention(error)) this.ready = undefined
      throw error
    })
    return this.ready
  }

  private async preparePath(path: string): Promise<void> {
    const actual = path === ':memory:' ? path : resolve(path)
    if (actual !== ':memory:') {
      await mkdir(dirname(actual), { recursive: true, mode: 0o700 })
      await validateParentDirectory(dirname(actual))
      await validateDatabaseFileIfPresent(actual)
    }
    this.databasePath = actual
  }

  private async openDb(): Promise<void> {
    await this.validatePath()
    if (this.databasePath !== ':memory:') {
      await createDatabaseFile(this.databasePath)
      await validateDatabaseFile(this.databasePath)
    }
    const { DatabaseSync } = await loadNodeSqlite()
    this.databaseConstructor = DatabaseSync
    this.expectedSchema = createExpectedSchema(DatabaseSync)
    this.db = await openDatabase(
      DatabaseSync,
      this.databasePath,
      this.options.journalMode,
      this.options.busyTimeoutMs,
      this.expectedSchema,
    )
    try {
      const row = this.db.prepare(sql('select-store-id')).get()
      if (row === undefined) {
        throw new Error(`session database at "${this.databasePath}" has no valid store identity`)
      }
      let storeId: string
      try {
        storeId = decodeStoreIdentity(row)
      } catch (error: unknown) {
        throw new Error(`session database at "${this.databasePath}" has no valid store identity`, { cause: error })
      }
      if (this.databasePath === ':memory:') {
        this.storeIdentity = `memory:store:${storeId}`
      } else {
        const identity = statSync(this.databasePath, { bigint: true })
        this.storeIdentity = `file:${identity.dev}:${identity.ino}:${identity.birthtimeNs}:store:${storeId}`
      }
      this.opened = true
    } catch (error: unknown) {
      this.db.close()
      throw error
    }
  }

  async loadStored(id: SessionId, signal?: AbortSignal): Promise<StoredPrefix<number> | undefined> {
    await this.observe(signal)
    const snapshot = this.readTransaction(() => {
      const row = this.rowFor(id)
      if (row === undefined) return undefined
      const eventRows = this.eventRows(id)
      return { row, eventRows }
    })
    signal?.throwIfAborted()
    if (snapshot === undefined) return undefined
    const scanned = scanRows(snapshot.eventRows)
    return {
      ...rowToStorage(snapshot.row),
      events: scanned.preserved,
      revision: sqliteRevision(this.storeIdentity, snapshot.row),
      ...scanned.tornFrom === undefined ? {} : { tornMarker: scanned.tornFrom },
    }
  }

  async readStoredRevision(id: SessionId, signal?: AbortSignal): Promise<PersistenceRevision | undefined> {
    await this.observe(signal)
    const row = this.rowFor(id)
    signal?.throwIfAborted()
    return row === undefined ? undefined : sqliteRevision(this.storeIdentity, row)
  }

  async loadStoredFrom(id: SessionId, fromSeq: SessionLogOffset, signal?: AbortSignal): Promise<StoredSuffix | undefined> {
    await this.observe(signal)
    const snapshot = this.readTransaction(() => {
      const row = this.rowFor(id)
      if (row === undefined) return undefined
      return { row, ...this.physicalSpanFrom(id, fromSeq) }
    })
    signal?.throwIfAborted()
    if (snapshot === undefined) return undefined
    const { preserved } = scanRows(snapshot.eventRows, snapshot.base)
    return { ...rowToStorage(snapshot.row), events: preserved.filter(event => event.seq >= fromSeq) }
  }

  /**
   * Publish the migrated generation in one transaction: event rows are
   * replaced with the migrated body, then the header row moves to the
   * current-format metadata. Returns the committed successor revision.
   */
  async migrateStored(
    sourceStorage: SessionStorageMetadata,
    currentStorage: SessionStorageMetadata,
    events: readonly SessionEvent[],
    sourceRevision: PersistenceRevision,
    signal?: AbortSignal,
  ): Promise<PersistenceRevision> {
    signal?.throwIfAborted()
    await this.open()
    signal?.throwIfAborted()
    this.db.exec(sql('begin-immediate'))
    try {
      this.verifyMutationSchema()
      const id = sourceStorage.meta.id
      const row = this.rowFor(id)
      if (row === undefined) throw new Error(`session ${id} metadata row is missing`)
      if (String(sqliteRevision(this.storeIdentity, row)) !== String(sourceRevision)) {
        throw new Error(`session ${id} changed while its format migration was preparing`)
      }
      if (row.version === currentStorage.meta.version) {
        this.db.exec(sql('commit'))
        return sqliteRevision(this.storeIdentity, row)
      }
      this.db.prepare(sql('delete-event-extensions-from')).run(id, 0)
      this.db.prepare(sql('delete-events-from')).run(id, 0)
      const insert = this.insertStatement()
      for (const event of events) this.insertRecord(insert, id, bindRecord(event))
      this.writeRow(currentStorage)
      this.incrementRevision(id)
      const successor = this.rowFor(id)
      if (successor === undefined) throw new Error(`session ${id} migrated metadata row is missing`)
      const revision = sqliteRevision(this.storeIdentity, successor)
      this.db.exec(sql('commit'))
      return revision
    } catch (error: unknown) {
      this.rollback(error, 'format migration')
    }
  }

  async appendBatch(
    storage: SessionStorageMetadata,
    events: readonly SessionEvent[],
    isMaterialized: boolean,
  ): Promise<void> {
    const meta = storage.meta
    await this.open()
    if (events.length === 0) return
    this.db.exec(sql('begin-immediate'))
    try {
      this.verifyMutationSchema()
      if (!isMaterialized && this.rowFor(meta.id) !== undefined) throw new SessionAlreadyExistsError(meta.id)
      const tailRows = this.tailRows(meta.id)
      const currentLast = this.logicalLastEvent(meta.id, tailRows)
      const expected = currentLast === undefined ? 0 : currentLast.seq + 1
      const first = events[0] as SessionEvent
      if (first.seq !== expected) {
        throw new Error(`session ${meta.id} append starts at seq ${first.seq}, stored next seq is ${expected}`)
      }
      if (!isMaterialized) this.writeRow(storage)

      const insert = this.insertStatement()
      for (const event of events) this.insertRecord(insert, meta.id, bindRecord(event))
      this.incrementRevision(meta.id)
      this.db.exec(sql('commit'))
    } catch (error: unknown) {
      this.rollback(error, 'append')
    }
  }

  /** Durably insert one header-only session row. */
  async materializeHeader(storage: SessionStorageMetadata): Promise<void> {
    const meta = storage.meta
    await this.open()
    this.db.exec(sql('begin-immediate'))
    try {
      this.verifyMutationSchema()
      if (this.rowFor(meta.id) !== undefined) {
        throw new Error(`session ${meta.id} metadata row already exists`)
      }
      this.writeRow(storage)
      this.db.exec(sql('commit'))
    } catch (error: unknown) {
      this.rollback(error, 'materialize')
    }
  }

  async commitRepair(
    storage: SessionStorageMetadata,
    tornMarker: number | undefined,
    closers: readonly SessionEvent[],
  ): Promise<void> {
    const meta = storage.meta
    await this.open()
    if (tornMarker === undefined && closers.length === 0) return
    this.db.exec(sql('begin-immediate'))
    try {
      this.verifyMutationSchema()
      const row = this.rowFor(meta.id)
      if (row === undefined) throw new Error(`session ${meta.id} metadata row is missing`)
      const currentRows = this.db.prepare(sql('select-events')).all(meta.id).map(decodeEventRow)
      const current = scanRows(currentRows)
      if (tornMarker !== undefined) {
        if (current.tornFrom !== tornMarker) {
          throw new Error(`session ${meta.id} repair is stale: physical tail no longer starts at seq ${tornMarker}`)
        }
        this.db.prepare(sql('delete-event-extensions-from')).run(meta.id, tornMarker)
        this.db.prepare(sql('delete-events-from')).run(meta.id, tornMarker)
      } else if (current.tornFrom !== undefined) {
        throw new Error(`session ${meta.id} repair omitted current torn tail at seq ${current.tornFrom}`)
      }
      if (closers.length > 0) {
        const expected = current.preserved.at(-1)?.seq === undefined
          ? 0
          : (current.preserved.at(-1) as SessionEvent).seq + 1
        if (closers[0]?.seq !== expected) {
          throw new Error(`session ${meta.id} repair is stale: closer starts at seq ${closers[0]?.seq}, stored next seq is ${expected}`)
        }
        const insert = this.insertStatement()
        for (const closer of closers) this.insertRecord(insert, meta.id, bindRecord(closer))
      }
      this.incrementRevision(meta.id)
      this.db.exec(sql('commit'))
    } catch (error: unknown) {
      this.rollback(error, 'repair')
    }
  }

  async listStored(signal?: AbortSignal): Promise<SessionHeader[]> {
    await this.observe(signal)
    const rows = this.sessionRows()
    signal?.throwIfAborted()
    return rows.map(rowToMeta)
  }

  /**
   * Read one durable header, including a draft without decoding its events.
   * @param id - stored Session identity.
   * @param signal - optional caller cancellation.
   * @returns the materialized header or undefined when absent.
   */
  async readHeader(id: SessionId, signal?: AbortSignal): Promise<SessionHeader | undefined> {
    await this.observe(signal)
    const row = this.rowFor(id)
    return row === undefined ? undefined : rowToMeta(row)
  }

  /**
   * Read the source revision and any draft content facts from the same transaction.
   * @param id - stored Session identity.
   * @param signal - optional caller cancellation.
   * @returns the exact catalog entry or undefined when absent.
   */
  async readSnapshot(id: SessionId, signal?: AbortSignal): Promise<SessionPersistenceSnapshot | undefined> {
    await this.observe(signal)
    const snapshot = this.readTransaction(() => {
      const row = this.rowFor(id)
      if (row === undefined) return undefined
      return { row, events: row.draft === 1 ? this.eventRows(id) : undefined }
    })
    signal?.throwIfAborted()
    if (snapshot === undefined) return undefined
    const base = this.snapshotFromRow(snapshot.row)
    if (snapshot.events === undefined) return base
    const { preserved } = scanRows(snapshot.events)
    return { ...base, content: sessionContentMetadata(preserved) }
  }

  /**
   * Return durable headers and revisions, folding content only for stored draft rows.
   * @param signal - optional caller cancellation.
   * @returns one entry per materialized Session.
   */
  async listSnapshots(signal?: AbortSignal): Promise<SessionPersistenceSnapshot[]> {
    await this.observe(signal)
    const snapshots: SessionPersistenceSnapshot[] = []
    for (const row of this.sessionRows()) {
      signal?.throwIfAborted()
      const snapshot = row.draft === 1
        ? await this.readSnapshot(SessionId(row.id), signal)
        : this.snapshotFromRow(row)
      if (snapshot !== undefined) snapshots.push(snapshot)
    }
    return snapshots
  }

  private snapshotFromRow(row: SessionRow): SessionPersistenceSnapshot {
    return { header: rowToMeta(row), revision: sqliteRevision(this.storeIdentity, row) }
  }

  private eventRows(id: SessionId): EventRow[] {
    return this.db.prepare(sql('select-events')).all(id).map(decodeEventRow)
  }

  close(): Promise<void> {
    return this.closing ??= this.closeDb()
  }

  private async closeDb(): Promise<void> {
    if (this.ready === undefined) {
      if (this.pathReady !== undefined) await Promise.allSettled([this.pathReady])
      return
    }
    await Promise.allSettled([this.ready])
    if (!this.opened) return
    this.opened = false
    this.db.close()
  }

  private verifyMutationSchema(): void {
    this.verifiedSchema = validateSchemaForMutation(this.databaseConstructor, this.db, this.databasePath,
      this.verifiedSchema, this.expectedSchema)
  }

  private rowFor(id: SessionId): SessionRow | undefined {
    const value = this.db.prepare(sql('select-session')).get(id)
    return value === undefined ? undefined : decodeSessionRow(value)
  }

  private async observe(signal: AbortSignal | undefined): Promise<void> {
    signal?.throwIfAborted()
    await this.open()
    signal?.throwIfAborted()
  }

  private readTransaction<T>(read: () => T): T {
    this.db.exec(sql('begin'))
    try {
      const value = read()
      this.db.exec(sql('commit'))
      return value
    } catch (error: unknown) {
      this.rollback(error, 'read')
    }
  }

  private sessionRows(): SessionRow[] {
    return this.db.prepare(sql('select-sessions')).all().map(decodeSessionRow)
  }

  private rollback(error: unknown, operation: string): never {
    try {
      this.db.exec(sql('rollback'))
    } catch (rollbackError: unknown) {
      /* v8 ignore next -- requires SQLite to fail both an operation and its immediate rollback. */
      throw new AggregateError([error, rollbackError], `${this.name} ${operation} failed and rollback also failed`)
    }
    throw error
  }

  private incrementRevision(id: SessionId): void {
    const updated = this.db.prepare(sql('update-session-revision'))
      .run(id)
    /* v8 ignore next -- materialized writes follow coordinator create(); other writes upsert in this transaction. */
    if (Number(updated.changes) !== 1) throw new Error(`session ${id} metadata row is missing`)
  }

  private tailRows(id: SessionId): EventRow[] {
    const tail = this.db.prepare(sql('select-tail-events')).all(id, 2).map(decodeEventRow).reverse()
    if (tail.length === 0) return []
    return this.physicalSpanFrom(id, (tail[0] as EventRow).seq).eventRows
  }

  /** Select the physical rows representing `fromSeq` onward. */
  private physicalSpanFrom(
    id: SessionId,
    fromSeq: number,
  ): { readonly base: number; readonly eventRows: EventRow[] } {
    const eventRows = this.db.prepare(sql('select-events-from')).all(id, fromSeq).map(decodeEventRow)
    return { base: fromSeq, eventRows }
  }

  private logicalLastEvent(id: SessionId, tailRows: readonly EventRow[]): SessionEvent | undefined {
    if (tailRows.length === 0) return undefined
    const { preserved, tornFrom } = scanRows(tailRows, (tailRows[0] as EventRow).seq)
    if (tornFrom !== undefined) throw new Error(`session ${id} has an invalid physical tail at seq ${tornFrom}`)
    return preserved.at(-1)
  }

  private insertStatement(): StatementSync {
    return this.db.prepare(sql('insert-event'))
  }

  private insertRecord(insert: StatementSync, id: SessionId, record: BoundRecord): void {
    const result = insert.run(
      record.seq,
      record.type,
      record.time,
      record.data,
      record.sourceEventSeqs,
      record.surfaceOp,
      record.isPacked,
      id,
    )
    if (Number(result.changes) !== 1) throw new Error(`session ${id} metadata row is missing`)
    if (record.ignorable === 1) {
      const extension = this.db.prepare(sql('insert-event-ignorable')).run(record.seq, id)
      if (Number(extension.changes) !== 1) throw new Error(`session ${id} event ${record.seq} metadata row is missing`)
    }
  }

  private writeRow(storage: SessionStorageMetadata): void {
    const meta = storage.meta
    if (meta.sshTarget !== undefined) throw new Error('SQLite Session storage cannot retain a managed SSH target')
    const result = this.db.prepare(sql('upsert-session')).get(
      meta.id,
      meta.version,
      meta.createdAt,
      meta.cwd ?? null,
      meta.parentSession ?? null,
      meta.isSeeded ? storage.inheritedEventCount : null,
      meta.origin ?? null,
      meta.delegationDepth ?? null,
      meta.agentPreset ?? null,
      randomUUID(),
    )
    if (result === undefined) throw new Error(`session ${meta.id} metadata row is missing after upsert`)
    const extension = this.db.prepare(sql('upsert-session-extension')).run(
      meta.draft === true ? 1 : 0,
      meta.id,
    )
    if (Number(extension.changes) !== 1) throw new Error(`session ${meta.id} draft extension row is missing`)
  }
}

function sqliteRevision(storeIdentity: string, row: SessionRow): PersistenceRevision {
  return SessionPersistenceRevision(
    `${storeIdentity}:incarnation:${row.incarnation}:revision:${row.revision}`,
  )
}

async function createDatabaseFile(path: string): Promise<void> {
  try {
    const handle = await open(path, 'wx', 0o600)
    await handle.close()
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

async function validateParentDirectory(path: string): Promise<void> {
  const parent = await lstat(path)
  if (parent.isSymbolicLink() || !parent.isDirectory()) {
    throw new Error(`session database parent "${path}" must be a real directory`)
  }
  const uid = process.getuid?.()
  /* v8 ignore start -- Windows exposes neither process.getuid nor meaningful
   * uid/mode bits; POSIX tests cover owner and mode rejection. */
  if (uid !== undefined && (parent.uid !== uid || (parent.mode & 0o022) !== 0)) {
    throw new Error(`session database parent "${path}" must be owned by the current user and not group/world-writable`)
  }
  /* v8 ignore stop */
}

async function validateDatabaseFile(path: string): Promise<void> {
  const file = await lstat(path)
  if (file.isSymbolicLink() || !file.isFile()) {
    throw new Error(`session database "${path}" must be a regular file, not a symbolic link`)
  }
  const uid = process.getuid?.()
  /* v8 ignore start -- Windows exposes neither process.getuid nor meaningful
   * uid/mode bits; POSIX tests cover owner and mode rejection. */
  if (uid !== undefined && (file.uid !== uid || (file.mode & 0o077) !== 0)) {
    throw new Error(`session database "${path}" must be owned by the current user and accessible only by that user`)
  }
  /* v8 ignore stop */
}

async function validateDatabaseFileIfPresent(path: string): Promise<void> {
  try {
    await validateDatabaseFile(path)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/**
 * Load the Node SQLite module on demand through Node's module registry.
 * @returns the `node:sqlite` import.
 */
export function loadNodeSqlite(): Promise<typeof import('node:sqlite')> {
  return import('node:sqlite')
}
