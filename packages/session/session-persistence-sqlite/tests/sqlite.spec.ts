import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, type SessionEvent, SessionSeq, SessionLogOffset } from '@deepseek-ai/dsh-session'
import SessionPersistenceSqlite, {
  DEFAULT_BUSY_TIMEOUT_MS,
  SCHEMA_VERSION,
  SqliteSessionPersistence,
} from '@deepseek-ai/dsh-session-persistence-sqlite'
import {
  runCoordinatorContract,
  type CoordinatorFixture,
} from '../../session-persistence/tests/coordinator-contract.ts'
import {
  meta,
  runPersistenceContract,
} from '../../session-persistence/tests/legacy-contract.ts'
import { decodeRow } from '../src/compression.ts'
import {
  decodeEventRow,
  decodeSessionRow,
  decodeStoreIdentity,
  openDatabase,
  validateSchemaForMutation,
  rowToMeta,
  rowToStorage,
  SESSION_PERSISTENCE_SQLITE_APPLICATION_ID,
  type SessionRow,
} from '../src/schema.ts'
import { SqliteStore } from '../src/store.ts'
import { sql } from '../src/sql.ts'
import { testSql } from './test-sql.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const directory of dirs.splice(0)) await rm(directory, { recursive: true, force: true })
})

async function freshDbPath(prefix = 'dsh-sqlite-'): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(directory)
  return join(directory, 'sessions.db')
}

async function backendFailure(path: string): Promise<unknown> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  try {
    await ctx.plugin(SessionPersistenceSqlite, { path })
    await ctx.sessionPersistence.listHeaders()
    return undefined
  } catch (error: unknown) {
    return error
  } finally {
    await ctx.fiber.dispose()
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function databaseWithJournalFailure(
  nextFailure: () => Error | undefined,
): typeof DatabaseSync {
  return class JournalFailureDatabase extends DatabaseSync {
    override prepare(source: string) {
      if (source !== sql('journal-mode-wal')) return super.prepare(source)
      const statement = super.prepare(sql('journal-mode-wal'))
      const get = statement.get.bind(statement)
      Object.defineProperty(statement, 'get', {
        value: () => {
          const failure = nextFailure()
          if (failure !== undefined) throw failure
          return get()
        },
      })
      return statement
    }
  }
}

function attempt(seq: number, text = `token-${seq}`): SessionEvent {
  return {
    type: 'assistant/attempt',
    seq: SessionSeq(seq),
    time: 1_000 + seq,
    data: {
      turn: 1,
      step: 1,
      stream: [
        { type: 'chunk', time: 1_000 + seq, chunk: { type: 'text-delta', index: 0, text } },
      ],
    },
  }
}

function attemptLog(count: number): SessionEvent[] {
  return [
    { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
    { type: 'step/start', seq: SessionSeq(1), time: 2, data: { turn: 1, step: 1 } },
    ...Array.from({ length: count }, (_, index) => attempt(index + 2)),
    { type: 'step/end', seq: SessionSeq(count + 2), time: count + 3, data: { turn: 1, step: 1 } },
    {
      type: 'turn/end',
      seq: SessionSeq(count + 3),
      time: count + 4,
      data: { turn: 1, reason: { kind: 'completed' } },
    },
  ]
}

async function measureWriteTraffic(
  path: string,
  events: readonly SessionEvent[],
): Promise<{
  readonly walBytes: number
  readonly idleWalBytes: number
  readonly rows: number
  readonly largest: number
  readonly inserted: number
  readonly changed: number
  readonly removed: number
}> {
  interface PhysicalRow {
    readonly rowid: number
    readonly seq: number
    readonly type: string
    readonly time: number
    readonly data: string | Uint8Array
    readonly source_event_seqs: Uint8Array | null
    readonly surface_op: string | null
    readonly ignorable: number | null
  }
  const sameValue = (left: string | Uint8Array | null, right: string | Uint8Array | null): boolean => (
    typeof left === 'string' || left === null
      ? left === right
      : right instanceof Uint8Array && Buffer.from(left).equals(Buffer.from(right))
  )
  const sameRow = (left: PhysicalRow, right: PhysicalRow): boolean => (
    left.rowid === right.rowid
      && left.seq === right.seq
      && left.type === right.type
      && left.time === right.time
      && sameValue(left.data, right.data)
      && sameValue(left.source_event_seqs, right.source_event_seqs)
      && left.surface_op === right.surface_op
      && left.ignorable === right.ignorable
  )
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionPersistenceSqlite, { path, writeBatchMaxDelayMs: 200 })
  try {
    const header = meta('traffic')
    await ctx.sessionPersistence.createStored(header)
    let previous = new Map<number, PhysicalRow>()
    let inserted = 0
    let changed = 0
    let removed = 0
    const probe = new DatabaseSync(path, { readOnly: true })
    try {
      const selectRows = probe.prepare(testSql('select-event-rows'))
      for (let offset = 0; offset < events.length; offset += 40) {
        await ctx.sessionPersistence.append(header.id, events.slice(offset, offset + 40))
        const current = new Map((selectRows.all(header.id) as unknown as PhysicalRow[])
          .map(row => [row.seq, row]))
        for (const [seq, row] of current) {
          const old = previous.get(seq)
          if (old === undefined) inserted += 1
          else if (!sameRow(old, row)) changed += 1
        }
        for (const seq of previous.keys()) if (!current.has(seq)) removed += 1
        previous = current
      }
    } finally {
      probe.close()
    }
    const db = new DatabaseSync(path, { readOnly: true })
    const measured = db.prepare(testSql('measure-write-traffic')).get() as { rows: number; largest: number }
    db.close()
    const walBytes = (await stat(`${path}-wal`)).size
    await new Promise(resolve => setTimeout(resolve, 250))
    return {
      walBytes,
      idleWalBytes: (await stat(`${path}-wal`)).size,
      rows: measured.rows,
      largest: measured.largest,
      inserted,
      changed,
      removed,
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

runPersistenceContract('sqlite', async () => {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const fiber = await ctx.plugin(SessionPersistenceSqlite, { path: ':memory:' })
  return {
    persistence: ctx.sessionPersistence,
    dispose: async () => { await fiber.dispose() },
  }
})

runCoordinatorContract('sqlite', async (): Promise<CoordinatorFixture> => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-sqlite-coord-'))
  const path = join(directory, 'sessions.db')
  return {
    mount: async ctx => ctx.plugin(SessionPersistenceSqlite, { path }),
    corruptTail: async (id) => {
      const db = new DatabaseSync(path)
      const rows = db.prepare(testSql('select-event-rows')).all(id)
      const events = rows.flatMap(row => decodeRow(decodeEventRow(row)))
      const next = (events.at(-1)?.seq ?? -1) + 1
      db.prepare(testSql('insert-corrupt-event'))
        .run(id, next, 'assistant/attempt', 99, '{not valid json', null)
      db.close()
    },
    cleanup: async () => { await rm(directory, { recursive: true, force: true }) },
  }
})

describe('SessionPersistenceSqlite physical rows', () => {
  it('loads from cordis.yml and stores scalar rows through the assembled service', async () => {
    const path = await freshDbPath('dsh-sqlite-loader-')
    const configPath = join(path, '..', 'cordis.yml')
    await writeFile(configPath, [
      "- name: '@deepseek-ai/dsh-session'",
      "- name: '@deepseek-ai/dsh-session-persistence-sqlite'",
      '  config:',
      `    path: ${JSON.stringify(path)}`,
      '',
    ].join('\n'))

    const ctx = new Context()
    ctx.baseUrl = pathToFileURL(join(path, '..')).href + '/'
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    ctx.loader.internal = {
      version: 'sqlite',
      async import(specifier: string) {
        if (specifier === '@deepseek-ai/dsh-session') return SessionStore
        if (specifier === '@deepseek-ai/dsh-session-persistence-sqlite') {
          return SessionPersistenceSqlite
        }
        throw new Error(`unexpected Loader import: ${specifier}`)
      },
    } as unknown as NonNullable<typeof ctx.loader.internal>
    await ctx.loader.create({
      name: 'cordis:include',
      config: { path: pathToFileURL(configPath).href },
    })
    await ctx.loader.await()

    const header = meta('loader')
    const events = attemptLog(4)
    await ctx.sessionPersistence.createStored(header)
    await ctx.sessionPersistence.append(header.id, events)
    expect((await ctx.sessionPersistence.inspect(header.id)).events).toEqual(events)
    await ctx.fiber.dispose()

    const db = new DatabaseSync(path)
    expect(db.prepare(testSql('count-events')).get()).toEqual({ count: 8 })
    expect(db.prepare(testSql('count-packed-events')).get())
      .toEqual({ count: 0 })
    db.close()
  })

  it('stores each appended event once without rewriting earlier rows', async () => {
    const path = await freshDbPath()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const fiber = await ctx.plugin(SessionPersistenceSqlite, { path })
    const header = meta('packed')
    const events = attemptLog(100)
    await ctx.sessionPersistence.createStored(header)
    await ctx.sessionPersistence.append(header.id, events.slice(0, 3))
    await ctx.sessionPersistence.append(header.id, events.slice(3, 4))
    const before = new DatabaseSync(path, { readOnly: true })
    const originalRows = before.prepare(testSql('select-event-rowids')).all()
    before.close()
    await ctx.sessionPersistence.append(header.id, events.slice(4))

    const inspected = await ctx.sessionPersistence.inspect(header.id)
    expect(inspected.events).toEqual(events)
    for (const fromSeq of [0, 2, 25, 101, 104, 105]) {
      expect((await ctx.sessionPersistence.readFrom(header.id, SessionLogOffset(fromSeq))).events)
        .toEqual(events.filter(event => event.seq >= fromSeq))
    }
    await fiber.dispose()

    const db = new DatabaseSync(path)
    expect(db.prepare(testSql('select-user-version')).get()).toEqual({ user_version: SCHEMA_VERSION })
    expect(db.prepare(testSql('count-events')).get()).toEqual({ count: 104 })
    expect(db.prepare(testSql('count-packed-events')).get())
      .toEqual({ count: 0 })
    expect(db.prepare(testSql('select-event-rowids')).all().slice(0, originalRows.length))
      .toEqual(originalRows)
    db.close()
  })

  it.runIf(process.platform !== 'win32')('bounds paced-stream WAL extent without rewriting committed rows', async () => {
    const events = attemptLog(1_000)
    const measured = await measureWriteTraffic(await freshDbPath('dsh-sqlite-traffic-'), events)

    expect(measured).toMatchObject({ rows: 1_004, inserted: 1_004, changed: 0, removed: 0 })
    expect(measured.inserted).toBe(measured.rows)
    expect(measured.largest).toBeLessThanOrEqual(4_096)
    expect(measured.idleWalBytes).toBe(measured.walBytes)
  })

  it('reads past a corrupt scalar row when seeking inside the log', async () => {
    const path = await freshDbPath('dsh-sqlite-overlap-')
    const store = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const header = meta('overlap')
    await store.appendBatch({ meta: header, inheritedEventCount: SessionLogOffset(0) }, [attempt(0), attempt(1), attempt(2)], false)

    // A hand-planted corrupt row truncates the contiguous prefix at its seq;
    // a later seek still decodes the rows at and after its own base.
    const db = new DatabaseSync(path)
    db.prepare(testSql('delete-event')).run(header.id, 1)
    db.prepare(testSql('insert-corrupt-event'))
      .run(header.id, 1, 'assistant/attempt', 2, '{not json', null)
    db.close()

    expect((await store.loadStored(header.id))?.events).toEqual([attempt(0)])
    expect((await store.loadStoredFrom(header.id, SessionLogOffset(2)))?.events).toEqual([attempt(2)])
    await store.close()
  })

  it('waits for a competing process within the configured busy timeout', async () => {
    const path = await freshDbPath('dsh-sqlite-busy-')
    const store = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: 1_000 })
    const header = meta('busy')
    await store.appendBatch({ meta: header, inheritedEventCount: SessionLogOffset(0) }, [attempt(0)], false)

    const holder = spawn(process.execPath, ['--input-type=module', '-e', String.raw`
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('locked\n');
      setTimeout(() => { db.exec('COMMIT'); db.close(); }, 100);
    `, path], { stdio: ['ignore', 'pipe', 'pipe'] })
    const exited = new Promise<number | null>((resolve, reject) => {
      holder.once('error', reject)
      holder.once('exit', resolve)
    })
    try {
      await once(holder.stdout, 'data')
      await expect(store.appendBatch(
        { meta: header, inheritedEventCount: SessionLogOffset(0) }, [attempt(1)], true,
      )).resolves.toBeUndefined()
      const code = await exited
      expect(code).toBe(0)
      expect((await store.loadStored(header.id))?.events).toEqual([attempt(0), attempt(1)])
    } finally {
      if (holder.exitCode === null) holder.kill()
      await store.close()
    }
  })

  it('rejects an older SQLite physical schema', async () => {
    const path = await freshDbPath('dsh-sqlite-old-schema-')
    const seed = await openDatabase(DatabaseSync, path, 'wal', DEFAULT_BUSY_TIMEOUT_MS)
    seed.exec(testSql('set-user-version-16'))
    seed.close()
    await chmod(path, 0o600)
    await expect(openDatabase(DatabaseSync, path, 'wal', DEFAULT_BUSY_TIMEOUT_MS))
      .rejects.toThrow(/schema version 16.*incompatible/)
  })

  it('rejects a stale physical append without replacing the winning tail', async () => {
    const path = await freshDbPath('dsh-sqlite-stale-')
    const first = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const second = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const header = meta(SessionId('stale'))
    await first.appendBatch({ meta: header, inheritedEventCount: SessionLogOffset(0) }, [attempt(0)], false)
    await second.appendBatch({ meta: header, inheritedEventCount: SessionLogOffset(0) }, [attempt(1)], true)
    await expect(first.appendBatch({ meta: header, inheritedEventCount: SessionLogOffset(0) }, [attempt(1)], true))
      .rejects.toThrow(/stored next seq is 2/)
    expect((await first.loadStored(header.id))?.events).toEqual([attempt(0), attempt(1)])
    await first.close()
    await second.close()
  })

  it('retains the stored header when a first append races with materialization by another connection', async () => {
    const path = await freshDbPath()
    const owner = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const contender = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const header = meta(SessionId('header-owner'), '/owner')
    const storage = { meta: header, inheritedEventCount: SessionLogOffset(0) }
    try {
      expect(await contender.loadStored(header.id)).toBeUndefined()
      await owner.materializeHeader(storage)
      await expect(contender.appendBatch({
        ...storage, meta: { ...header, cwd: '/contender' },
      }, [attempt(0)], false)).rejects.toMatchObject({ name: 'SessionAlreadyExistsError' })
      expect(await owner.loadStored(header.id)).toMatchObject({ meta: { cwd: '/owner' }, events: [] })
      await owner.appendBatch(storage, [attempt(0)], true)
      expect((await contender.loadStored(header.id))?.events).toEqual([attempt(0)])
    } finally {
      await Promise.all([owner.close(), contender.close()])
    }
  })

  it('rejects a stale repair without deleting a newer winning tail', async () => {
    const path = await freshDbPath('dsh-sqlite-stale-repair-')
    const stale = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const winner = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const header = meta(SessionId('stale-repair'))
    await stale.appendBatch({ meta: header, inheritedEventCount: SessionLogOffset(0) }, [attempt(0)], false)
    const db = new DatabaseSync(path)
    db.prepare(testSql('insert-corrupt-event')).run(header.id, 1, 'assistant/attempt', 2, '{not json', null)
    db.close()
    expect((await stale.loadStored(header.id))?.tornMarker).toBe(1)
    await winner.commitRepair({ meta: header, inheritedEventCount: SessionLogOffset(0) }, 1, [])
    await winner.appendBatch({ meta: header, inheritedEventCount: SessionLogOffset(0) }, [attempt(1), attempt(2)], true)
    await expect(stale.commitRepair({ meta: header, inheritedEventCount: SessionLogOffset(0) }, 1, [])).rejects.toThrow(/repair is stale/)
    expect((await stale.loadStored(header.id))?.events).toEqual([attempt(0), attempt(1), attempt(2)])
    await stale.close()
    await winner.close()
  })
})

describe('SessionPersistenceSqlite schema ownership', () => {
  it('accepts every configured journal mode and SQLite memory mode result', async () => {
    const resources = {
      wal: 'journal-mode-wal',
      delete: 'journal-mode-delete',
      truncate: 'journal-mode-truncate',
      persist: 'journal-mode-persist',
    } as const
    for (const mode of ['wal', 'delete', 'truncate', 'persist'] as const) {
      ;(await openDatabase(DatabaseSync, ':memory:', mode, DEFAULT_BUSY_TIMEOUT_MS)).close()
      const path = await freshDbPath(`dsh-sqlite-journal-${mode}-`)
      const db = await openDatabase(DatabaseSync, path, mode, DEFAULT_BUSY_TIMEOUT_MS)
      expect(db.prepare(sql(resources[mode])).get()).toEqual({ journal_mode: mode })
      expect(db.prepare(sql('select-trusted-schema')).get()).toEqual({ trusted_schema: 0 })
      expect(db.prepare(sql('select-mmap-size')).get()).toEqual({ mmap_size: 0 })
      expect(db.prepare(sql('select-synchronous')).get()).toEqual({ synchronous: 2 })
      db.close()
    }
  })

  it('retries a busy journal-mode transition within its retry budget', async () => {
    const path = await freshDbPath('dsh-sqlite-journal-busy-')
    let attempts = 0
    const BusyOnceDatabase = databaseWithJournalFailure(() => {
      attempts += 1
      return attempts === 1
        ? Object.assign(new Error('database is locked'), {
          code: 'ERR_SQLITE_ERROR',
          errcode: 5,
          errstr: 'database is locked',
        })
        : undefined
    })

    // The deadline is open-relative, so this budget also covers the security and
    // schema setup that runs before the journal transition starts. A tight budget
    // made the test depend on the runner completing that setup faster than the
    // budget: under coverage on Windows the setup alone exceeded 100 ms, the first
    // busy error escaped without a retry, and attempts stayed at 1. The production
    // budget is the one the retry path is meant to work within.
    const db = await openDatabase(BusyOnceDatabase, path, 'wal', DEFAULT_BUSY_TIMEOUT_MS)
    expect(attempts).toBe(2)
    expect(db.prepare(sql('journal-mode-wal')).get()).toEqual({ journal_mode: 'wal' })
    expect(db.prepare(sql('select-trusted-schema')).get()).toEqual({ trusted_schema: 0 })
    expect(db.prepare(sql('select-mmap-size')).get()).toEqual({ mmap_size: 0 })
    expect(db.prepare(sql('select-synchronous')).get()).toEqual({ synchronous: 2 })
    db.close()
  })

  it('does not retry journal failures outside the available busy budget', async () => {
    for (const { errcode, timeout } of [
      { errcode: 5, timeout: 0 },
      { errcode: 6, timeout: 100 },
    ]) {
      let attempts = 0
      const FailingDatabase = databaseWithJournalFailure(() => {
        attempts += 1
        return Object.assign(new Error(`SQLite error ${errcode}`), { errcode })
      })
      await expect(openDatabase(
        FailingDatabase,
        await freshDbPath(`dsh-sqlite-journal-failure-${errcode}-`),
        'wal',
        timeout,
      )).rejects.toThrow(`SQLite error ${errcode}`)
      expect(attempts).toBe(1)
    }
  })

  it('starts no journal retry after its open-relative cutoff', async () => {
    let attempts = 0
    const BusyDatabase = databaseWithJournalFailure(() => {
      attempts += 1
      return Object.assign(new Error('database is locked'), { errcode: 5 })
    })
    const clock = vi.spyOn(performance, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(50)
      .mockReturnValueOnce(100)
    try {
      await expect(openDatabase(
        BusyDatabase,
        await freshDbPath('dsh-sqlite-journal-cutoff-'),
        'wal',
        100,
      )).rejects.toThrow('database is locked')
    } finally {
      clock.mockRestore()
    }
    expect(attempts).toBe(1)
  })

  it('paces repeated busy journal-mode attempts', async () => {
    let attempts = 0
    const BusyDatabase = databaseWithJournalFailure(() => {
      attempts += 1
      return Object.assign(new Error('database is locked'), { errcode: 5 })
    })
    const path = await freshDbPath('dsh-sqlite-journal-paced-')
    // The open reads the deadline base once; every busy attempt then reads the clock
    // before yielding and again after. Advancing 10 ms per attempt paces a 50 ms budget
    // into exactly five attempts however long the runner spends creating the file.
    let reads = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => Math.floor(reads++ / 2) * 10)
    try {
      await expect(openDatabase(BusyDatabase, path, 'wal', 50)).rejects.toThrow('database is locked')
    } finally {
      clock.mockRestore()
    }
    expect(attempts).toBe(5)
  })

  it('leaves an upstream schema-v3 database byte-for-byte unchanged', async () => {
    const path = await freshDbPath('dsh-upstream-sqlite-v3-')
    const foreign = new DatabaseSync(path)
    try {
      // Upstream dsh-v0.3.0-rc.3 schema, Git blob b5f4e510505faa542eb688a59a59b86337bafae8.
      foreign.exec(testSql('upstream-schema-v3'))
      foreign.exec(testSql('upstream-segment-v3'))
    } finally {
      foreign.close()
    }
    const original = await readFile(path)
    await expect(openDatabase(DatabaseSync, path, 'wal', DEFAULT_BUSY_TIMEOUT_MS)).rejects.toThrow(/schema version 3.*incompatible/)
    expect(await readFile(path)).toEqual(original)
  })

  it('rejects unversioned, incompatible, and foreign-application databases', async () => {
    const unversionedPath = await freshDbPath('dsh-sqlite-unversioned-')
    const unversioned = new DatabaseSync(unversionedPath)
    unversioned.exec(testSql('create-unrelated-table'))
    unversioned.close()
    await expect(openDatabase(DatabaseSync, unversionedPath, 'wal', DEFAULT_BUSY_TIMEOUT_MS)).rejects.toThrow(/unversioned schema/)

    const incompatiblePath = await freshDbPath('dsh-sqlite-incompatible-')
    const incompatible = new DatabaseSync(incompatiblePath)
    incompatible.exec(testSql('set-user-version-16'))
    incompatible.close()
    await expect(openDatabase(DatabaseSync, incompatiblePath, 'wal', DEFAULT_BUSY_TIMEOUT_MS)).rejects.toThrow(/incompatible with this build/)

    const foreignPath = await freshDbPath('dsh-sqlite-foreign-')
    const foreign = new DatabaseSync(foreignPath)
    foreign.exec(testSql('set-user-version-21'))
    foreign.exec(testSql('set-application-id-12345'))
    foreign.close()
    await expect(openDatabase(DatabaseSync, foreignPath, 'wal', DEFAULT_BUSY_TIMEOUT_MS)).rejects.toThrow(/has application id 12345/)
  })

  it('rejects changed columns and non-strict owned tables', async () => {
    const changedPath = await freshDbPath('dsh-sqlite-columns-')
    ;(await openDatabase(DatabaseSync, changedPath, 'wal', DEFAULT_BUSY_TIMEOUT_MS)).close()
    const changed = new DatabaseSync(changedPath)
    changed.exec(testSql('add-unexpected-column'))
    changed.close()
    await expect(openDatabase(DatabaseSync, changedPath, 'wal', DEFAULT_BUSY_TIMEOUT_MS)).rejects.toThrow(/required schema objects/)

    const nonStrictPath = await freshDbPath('dsh-sqlite-nonstrict-')
    ;(await openDatabase(DatabaseSync, nonStrictPath, 'wal', DEFAULT_BUSY_TIMEOUT_MS)).close()
    const nonStrict = new DatabaseSync(nonStrictPath)
    nonStrict.exec(testSql('replace-events-with-nonstrict-table'))
    nonStrict.close()
    await expect(openDatabase(DatabaseSync, nonStrictPath, 'wal', DEFAULT_BUSY_TIMEOUT_MS)).rejects.toThrow(/required schema objects/)

    const loosePath = await freshDbPath('dsh-sqlite-loose-')
    const loose = new DatabaseSync(loosePath)
    loose.exec(testSql('create-loose-schema'))
    loose.close()
    await expect(openDatabase(DatabaseSync, loosePath, 'wal', DEFAULT_BUSY_TIMEOUT_MS)).rejects.toThrow(/required schema objects/)
  })

  it('rejects schema ownership changes observed at mutation time', async () => {
    const changedVersion = await openDatabase(DatabaseSync, ':memory:', 'wal', DEFAULT_BUSY_TIMEOUT_MS)
    changedVersion.exec(testSql('set-user-version-16'))
    expect(() => { validateSchemaForMutation(DatabaseSync, changedVersion, ':memory:') })
      .toThrow(/schema changed before mutation/)
    changedVersion.close()

    const changedApplication = await openDatabase(DatabaseSync, ':memory:', 'wal', DEFAULT_BUSY_TIMEOUT_MS)
    changedApplication.exec(testSql('set-application-id-12345'))
    expect(() => { validateSchemaForMutation(DatabaseSync, changedApplication, ':memory:') })
      .toThrow(/application id changed before mutation/)
    changedApplication.close()
  })

  it('rechecks the schema published by another connection before appending', async () => {
    const path = await freshDbPath('dsh-sqlite-external-schema-')
    const store = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const storage = { meta: meta('external-schema'), inheritedEventCount: SessionLogOffset(0) }
    try {
      await store.appendBatch(storage, [attempt(0)], false)
      const outside = new DatabaseSync(path)
      try {
        outside.exec(testSql('add-unexpected-column'))
        await expect(store.appendBatch(storage, [attempt(1)], true))
          .rejects.toThrow(/required schema objects/)
        expect(outside.prepare(testSql('count-events')).get()).toEqual({ count: 1 })
      } finally {
        outside.close()
      }
    } finally {
      await store.close()
    }
  })

  it('accepts an equivalent schema with different SQL spacing', async () => {
    const path = await freshDbPath('dsh-sqlite-schema-spacing-')
    const db = new DatabaseSync(path)
    try {
      db.exec(testSql('create-spaced-schema'))
      db.prepare(sql('insert-persistence-state')).run('00000000-0000-4000-8000-000000000001')
      db.exec(sql('set-application-id'))
      db.exec(sql('set-user-version-21'))
    } finally {
      db.close()
    }
    if (process.platform !== 'win32') await chmod(path, 0o600)
    const store = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const storage = { meta: meta('schema-spacing'), inheritedEventCount: SessionLogOffset(0) }
    try {
      await store.appendBatch(storage, [attempt(0)], false)
      expect((await store.loadStored(storage.meta.id))?.events).toEqual([attempt(0)])
    } finally {
      await store.close()
    }
  })

  it('validates creation time and restores every optional header field', () => {
    const base: SessionRow = {
      id: 'stored-header',
      version: 0,
      created_at: 1,
      cwd: '/project',
      parent_session: 'parent',
      seed_length: 4,
      origin: 'subagent',
      incarnation: '00000000-0000-4000-8000-000000000000',
      revision: 1,
      delegation_depth: 2,
      agent_preset: 'minimal',
      draft: 0,
    }
    expect(rowToMeta(decodeSessionRow(base))).toMatchObject({
      cwd: '/project',
      parentSession: 'parent',
      isSeeded: true,
      origin: 'subagent',
      delegationDepth: 2,
      agentPreset: 'minimal',
    })
    expect(rowToStorage(decodeSessionRow(base)).inheritedEventCount).toBe(SessionLogOffset(4))
    expect(rowToStorage(decodeSessionRow({ ...base, seed_length: null })))
      .toMatchObject({ meta: { isSeeded: false }, inheritedEventCount: SessionLogOffset(0) })
    expect(() => decodeSessionRow({ ...base, created_at: -1 })).toThrow(/created_at/)
    expect(() => decodeSessionRow({ ...base, origin: 'external' })).toThrow(/origin/)
    expect(() => decodeSessionRow({ ...base, delegation_depth: -1 })).toThrow(/delegation_depth/)
    expect(() => decodeSessionRow({ ...base, draft: 2 })).toThrow(/draft must be 0 or 1/)
  })

  it('rejects malformed SQLite row primitives generically', () => {
    const base: SessionRow = {
      id: 'stored-header',
      version: 0,
      created_at: 1,
      cwd: '/project',
      parent_session: null,
      seed_length: null,
      origin: null,
      incarnation: '00000000-0000-4000-8000-000000000000',
      revision: 1,
      delegation_depth: null,
      agent_preset: null,
      draft: 0,
    }
    for (const [value, message] of [
      [null, /object/],
      [{ ...base, id: 1 }, /id.*string/],
      [{ ...base, id: '' }, /id.*empty/],
      [{ ...base, version: '0' }, /version.*safe integer/],
      [{ ...base, cwd: 'relative' }, /cwd.*absolute/],
      [{ ...base, cwd: 1 }, /cwd.*string or null/],
      [{ ...base, incarnation: 'invalid' }, /incarnation.*UUID/],
      [{ ...base, seed_length: '1' }, /seed_length.*safe integer or null/],
      [{ ...base, agent_preset: 1 }, /agent_preset.*string or null/],
    ] as const) {
      expect(() => decodeSessionRow(value)).toThrow(message)
    }

    const eventRow = {
      seq: SessionSeq(0), type: 'turn/start', time: 1, data: '{}',
      source_event_seqs: null, surface_op: null, is_packed: 0, ignorable: null,
    }
    for (const [value, message] of [
      [null, /object/],
      [{ ...eventRow, seq: '0' }, /seq.*safe integer/],
      [{ ...eventRow, type: '' }, /type.*empty/],
      [{ ...eventRow, time: '1' }, /time.*safe integer/],
      [{ ...eventRow, data: 1 }, /data.*string or blob/],
      [{ ...eventRow, source_event_seqs: 1 }, /source_event_seqs.*blob or null/],
      [{ ...eventRow, ignorable: 2 }, /ignorable.*1.*null/],
      [{ ...eventRow, is_packed: 2 }, /is_packed must be 0 or 1/],
      [{ ...eventRow, is_packed: 1, ignorable: 1 }, /packed event rows cannot be logically ignorable/],
    ] as const) {
      expect(() => decodeEventRow(value)).toThrow(message)
    }
    expect(() => decodeStoreIdentity({ store_id: 'invalid' })).toThrow(/store_id.*UUID/)
  })

  it('rejects invalid durable metadata before exposing a session header', async () => {
    const path = await freshDbPath('dsh-sqlite-metadata-')
    const store = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const header = meta('invalid-metadata')
    await store.appendBatch({ meta: header, inheritedEventCount: SessionLogOffset(0) }, [attempt(0)], false)
    const db = new DatabaseSync(path)
    db.prepare(testSql('update-invalid-session-metadata')).run(header.id)
    db.close()
    await expect(store.listStored()).rejects.toThrow(/seed_length|origin|delegation_depth/)
    await expect(store.loadStored(header.id)).rejects.toThrow(/seed_length|origin|delegation_depth/)
    await store.close()
  })

  it('uses the shared persistence application identity', () => {
    expect(SESSION_PERSISTENCE_SQLITE_APPLICATION_ID).toBe(0x44534850)
  })
})

describe('SessionPersistenceSqlite edge behavior', () => {
  it('persists a consumer cleanup event before the provider closes SQLite', async () => {
    const path = await freshDbPath()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const provider = await ctx.plugin(SessionPersistenceSqlite, { path })
    const id = SessionId('sqlite-unload-consumer')
    const session = ctx.sessions.create(id)
    const data = { title: 'Saved on unload', messageSeqs: [], source: { kind: 'user' as const } }
    const cleanup = vi.fn(async () => {
      session.append('session/title', data)
      await ctx.sessions.flush(session)
    })
    await ctx.inject(['sessionPersistence'], (inner) => {
      inner.effect(() => cleanup)
    })
    try {
      await provider.dispose()
      expect(cleanup).toHaveBeenCalledOnce()
      const store = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
      try {
        expect((await store.loadStored(id))?.events).toEqual([
          expect.objectContaining({ type: 'session/title', data }),
        ])
      } finally {
        await store.close()
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['newer', 'older'] as const)('pins the first %s page to its own committed V6 migration', async (direction) => {
    const path = await freshDbPath('dsh-sqlite-page-migration-')
    const id = SessionId('legacy-page')
    const events = attemptLog(2)
    const writer = new Context()
    await writer.plugin(SessionStore)
    await writer.plugin(SessionPersistenceSqlite, { path })
    await writer.sessionPersistence.createStored({ id, version: SESSION_FORMAT_VERSION, createdAt: 1, cwd: '/work', isSeeded: false })
    await writer.sessionPersistence.append(id, events)
    await writer.fiber.dispose()
    const db = new DatabaseSync(path)
    db.prepare(testSql('migrate-session-v6')).run(id)
    db.close()

    const reader = new Context()
    try {
      await reader.plugin(SessionStore)
      await reader.plugin(SessionPersistenceSqlite, { path })
      const store = reader.sessionPersistence
      const source = await store.readRevision(id)
      const first = await store.readPage(id, { direction, maxEvents: 2 })
      expect(first.revision).not.toBe(source)
      expect(first.revision).toBe(await store.readRevision(id))
      expect(first.nextCursor).toBeDefined()
      const rest = await store.readPage(id, { direction, cursor: first.nextCursor! })
      expect(rest.revision).toBe(first.revision)
      expect(direction === 'newer' ? [...first.events, ...rest.events] : [...rest.events, ...first.events]).toEqual(events)
    } finally { await reader.fiber.dispose() }
  })

  it('publishes a body-migrated generation transactionally when event content changes', async () => {
    const path = await freshDbPath('dsh-sqlite-format-migration-')
    const id = SessionId('sqlite-legacy-format')
    const first = new Context()
    await first.plugin(SessionStore)
    await first.plugin(SessionPersistenceSqlite, { path })
    await first.sessionPersistence.createStored({
      id, version: SESSION_FORMAT_VERSION, createdAt: 1, cwd: '/work', isSeeded: false, agentPreset: 'code',
    })
    await first.sessionPersistence.append(id, attemptLog(1))
    await first.fiber.dispose()

    const raw = new DatabaseSync(path)
    raw.prepare(testSql('migrate-update-session-version')).run(id)
    raw.close()

    const second = new Context()
    await second.plugin(SessionStore)
    await second.plugin(SessionPersistenceSqlite, { path })
    const loaded = await second.sessionPersistence.load(id)
    expect(loaded.meta.version).toBe(SESSION_FORMAT_VERSION)
    const migrated = new DatabaseSync(path)
    expect(migrated.prepare(testSql('select-session-version')).get(id)).toEqual({ version: SESSION_FORMAT_VERSION })
    migrated.close()
    // The stored body was rewritten in place: a fresh store decodes the same
    // migrated event list (v2→v3 inserts the system head into the open step).
    const store = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const reread = await store.loadStored(id)
    expect(reread?.meta.version).toBe(SESSION_FORMAT_VERSION)
    expect(reread?.meta.agentPreset).toBe('ptc')
    expect(reread?.events.map(event => event.type)).toEqual(loaded.events.map(event => event.type))
    expect(reread?.events.map(event => event.type)).toContain('system/message')
    await store.close()
    await second.fiber.dispose()
  })

  it('keeps a fresh database unopened until the first persistence operation', async () => {
    const path = await freshDbPath('dsh-sqlite-lazy-')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionPersistenceSqlite, { path })
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
    const emitWarning = Reflect.get(process, 'emitWarning')
    expect(await ctx.sessionPersistence.listHeaders()).toEqual([])
    expect(Reflect.get(process, 'emitWarning')).toBe(emitWarning)
    expect(typeof (await stat(path)).size).toBe('number')
    await ctx.fiber.dispose()
  })

  it('keeps an unopened store closed against subsequent lazy reads', async () => {
    const path = await freshDbPath()
    const store = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    await Promise.all([store.close(), store.close()])
    await expect(store.loadStored(SessionId('closed'))).rejects.toThrow('closed')
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses to create a Session whose SSH target cannot survive a restart', async () => {
    const path = await freshDbPath('dsh-sqlite-ssh-')
    const ctx = new Context()
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionPersistenceSqlite, { path })
      const id = SessionId('ssh-sqlite')
      await expect(ctx.sessionPersistence.createStored({
        id, version: SESSION_FORMAT_VERSION, createdAt: 1, cwd: '/work', isSeeded: false, sshTarget: 42,
      })).rejects.toThrow('cannot retain a managed SSH target')
      expect(ctx.sessionPersistence.isPending(id)).toBe(false)
      expect(await ctx.sessionPersistence.listSnapshots()).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('observes one stored or pending session without enumerating unrelated drafts', async () => {
    const path = await freshDbPath('dsh-sqlite-point-')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionPersistenceSqlite, { path })
    const persistence = ctx.sessionPersistence
    const draft = { ...meta('draft-point', '/work'), draft: true as const }
    try {
      await persistence.createStored(draft)
      await persistence.append(draft.id, [{ type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } }])
      await persistence.append(draft.id, [{
        type: 'user/message', seq: SessionSeq(1), time: 2,
        data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }), surfaceOp: 'append',
      }])
      const unrelated = { ...meta('other-draft', '/work'), draft: true as const }
      await persistence.createStored(unrelated)
      await persistence.append(unrelated.id, [{ type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } }])
      const stored = (await persistence.listSnapshots()).find(item => item.header.id === draft.id)
      expect(stored?.content).toEqual({ blank: false, visibleContentSeq: 1, lastPromptAt: 2 })
      const queries = vi.spyOn(DatabaseSync.prototype, 'prepare')
      try {
        await expect(persistence.stat(draft.id)).resolves.toEqual(stored)
        await expect(persistence.readHeader(draft.id)).resolves.toEqual(draft)
        await expect(persistence.stat(SessionId('missing'))).resolves.toBeUndefined()
        const pending = await persistence.create(meta('pending-point'))
        try {
          await expect(persistence.stat(pending.id)).resolves.toMatchObject({ revision: 'pending:pending-point' })
          await expect(persistence.stat(pending.id, { signal: AbortSignal.abort(new Error('cancelled')) })).rejects.toThrow('cancelled')
        } finally { await pending.close() }
        expect(queries).not.toHaveBeenCalledWith(sql('select-sessions'))
        expect(queries.mock.calls.filter(([query]) => query === sql('select-events'))).toHaveLength(1)
      } finally { queries.mockRestore() }
      const reader = new Context()
      try {
        await reader.plugin(SessionStore)
        await reader.plugin(SessionPersistenceSqlite, { path })
        await expect(reader.sessionPersistence.stat(draft.id)).resolves.toEqual(stored)
        await persistence.append(draft.id, [{ type: 'turn/end', seq: SessionSeq(2), time: 3, data: { turn: 1, reason: { kind: 'completed' } } }])
        const after = await reader.sessionPersistence.stat(draft.id)
        expect(after).toEqual((await persistence.listSnapshots()).find(item => item.header.id === draft.id))
        expect(after?.revision).not.toBe(stored?.revision)
      } finally { await reader.fiber.dispose() }
    } finally { await ctx.fiber.dispose() }
  })

  it('folds exact content metadata for a draft row after restart', async () => {
    const path = await freshDbPath('dsh-sqlite-draft-')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionPersistenceSqlite, { path })
    const id = SessionId('draft-sqlite')
    await ctx.sessionPersistence.createStored({
      id, version: SESSION_FORMAT_VERSION, createdAt: 1, cwd: '/work', isSeeded: false, draft: true,
    })
    await ctx.sessionPersistence.append(id, [{ type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } }])
    await ctx.sessionPersistence.append(id, [{
      type: 'user/message', seq: SessionSeq(1), time: 2,
      data: createUserMessage({
        content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' },
      }), surfaceOp: 'append',
    }])
    const snapshot = (await ctx.sessionPersistence.listSnapshots()).find(item => item.header.id === id)
    expect(snapshot?.content).toEqual({ blank: false, visibleContentSeq: 1, lastPromptAt: 2 })
    await ctx.fiber.dispose()
  })

  it('disposes after path validation without opening the database', async () => {
    const path = await freshDbPath('dsh-sqlite-unused-')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionPersistenceSqlite, { path })
    await ctx.fiber.dispose()
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })

    const untouchedPath = await freshDbPath('dsh-sqlite-never-validated-')
    const untouched = new SqliteStore({
      path: untouchedPath,
      journalMode: 'wal',
      busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS,
    })
    await untouched.close()
    await expect(stat(untouchedPath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('uses constructor defaults and exposes locate and prepare directly', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    let persistence!: SqliteSessionPersistence
    await ctx.plugin(Object.assign((inner: Context) => {
      persistence = new SqliteSessionPersistence(inner, { path: ':memory:' })
    }, { inject: ['sessions'] }))

    const header = meta('direct-provider')
    const events = attemptLog(3)
    expect(persistence.locate(header)).toBeUndefined()
    await persistence.createStored(header)
    await persistence.append(header.id, events)
    const preparation = await persistence.prepare(header.id)
    expect(preparation.session.header).toEqual(header)
    preparation[Symbol.dispose]()
    await ctx.fiber.dispose()
  })

  it('keeps empty mutations inert and rolls back a repair without metadata', async () => {
    const store = new SqliteStore({
      path: ':memory:',
      journalMode: 'wal',
      busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS,
    })
    const header = meta('empty-store')
    await store.appendBatch({ meta: header, inheritedEventCount: SessionLogOffset(0) }, [], false)
    await store.commitRepair({ meta: header, inheritedEventCount: SessionLogOffset(0) }, undefined, [])
    expect(await store.readStoredRevision(header.id)).toBeUndefined()
    await expect(store.commitRepair({ meta: header, inheritedEventCount: SessionLogOffset(0) }, 0, []))
      .rejects.toThrow(/metadata row is missing/)
    await store.close()
  })

  it('rejects omitted torn markers and stale closer positions', async () => {
    const path = await freshDbPath('dsh-sqlite-repair-validation-')
    const store = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const header = meta('repair-validation')
    await store.appendBatch({ meta: header, inheritedEventCount: SessionLogOffset(0) }, [attempt(0)], false)
    const db = new DatabaseSync(path)
    db.prepare(testSql('insert-corrupt-event')).run(header.id, 1, 'assistant/attempt', 2, '{not json', null)
    db.close()
    await expect(store.commitRepair({ meta: header, inheritedEventCount: SessionLogOffset(0) }, undefined, [attempt(1)]))
      .rejects.toThrow(/omitted current torn tail/)
    await store.commitRepair({ meta: header, inheritedEventCount: SessionLogOffset(0) }, 1, [])
    await expect(store.commitRepair({ meta: header, inheritedEventCount: SessionLogOffset(0) }, undefined, [attempt(2)]))
      .rejects.toThrow(/closer starts at seq 2/)

    const cleared = new DatabaseSync(path)
    cleared.prepare(testSql('delete-session-events')).run(header.id)
    cleared.close()
    await store.commitRepair({ meta: header, inheritedEventCount: SessionLogOffset(0) }, undefined, [attempt(0)])
    expect((await store.loadStored(header.id))?.events).toEqual([attempt(0)])
    await store.close()
  })

  it('rejects malformed physical tail rows before appending', async () => {
    const path = await freshDbPath('dsh-sqlite-tail-')
    const store = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const header = meta('invalid-tail')
    await store.appendBatch({ meta: header, inheritedEventCount: SessionLogOffset(0) }, [attempt(0)], false)
    const db = new DatabaseSync(path)
    db.prepare(testSql('insert-corrupt-event'))
      .run(header.id, 1, 'assistant/attempt', 2, '{not json', null)
    db.close()

    await expect(store.appendBatch({ meta: header, inheritedEventCount: SessionLogOffset(0) }, [attempt(2)], true))
      .rejects.toThrow(/invalid physical tail/)
    await store.close()
  })

  it('rejects missing and empty store identities', async () => {
    for (const mode of ['missing', 'empty'] as const) {
      const path = await freshDbPath(`dsh-sqlite-identity-${mode}-`)
      const db = await openDatabase(DatabaseSync, path, 'wal', DEFAULT_BUSY_TIMEOUT_MS)
      if (mode === 'missing') db.exec(testSql('delete-persistence-state'))
      else db.exec(testSql('empty-store-id'))
      db.close()
      await chmod(path, 0o600)

      expect(errorMessage(await backendFailure(path))).toMatch(/no valid store identity/)
    }
  })

  it('rejects invalid paths during service initialization', async () => {
    const path = await freshDbPath('dsh-sqlite-invalid-path-')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await expect(ctx.plugin(SessionPersistenceSqlite, { path: `${path}\0` })).rejects.toMatchObject({
      code: 'ERR_INVALID_ARG_VALUE',
    })
    await ctx.fiber.dispose()
  })

  it('rejects non-files and symbolic links', async () => {
    const directoryPath = await freshDbPath('dsh-sqlite-directory-')
    await mkdir(directoryPath)
    expect(errorMessage(await backendFailure(directoryPath)))
      .toMatch(/must be a regular file/)

    const linkPath = await freshDbPath('dsh-sqlite-link-')
    const target = join(linkPath, '..', 'target.db')
    await writeFile(target, '')
    await symlink(target, linkPath)
    expect(errorMessage(await backendFailure(linkPath)))
      .toMatch(/not a symbolic link/)

    const parentLinkPath = await freshDbPath('dsh-sqlite-parent-link-')
    const realParent = join(parentLinkPath, '..', 'real-parent')
    const linkedParent = join(parentLinkPath, '..', 'linked-parent')
    await mkdir(realParent, { mode: 0o700 })
    await symlink(realParent, linkedParent)
    expect(errorMessage(await backendFailure(join(linkedParent, 'sessions.db'))))
      .toMatch(/must be a real directory/)
  })

  it.runIf(
    process.getuid !== undefined && process.getuid() !== 0,
  )('rejects permissive files and writable parents', async () => {
    const permissivePath = await freshDbPath('dsh-sqlite-permissive-')
    await writeFile(permissivePath, '')
    await chmod(permissivePath, 0o644)
    expect(errorMessage(await backendFailure(permissivePath)))
      .toMatch(/accessible only by that user/)

    const writableParentPath = await freshDbPath('dsh-sqlite-parent-')
    await chmod(join(writableParentPath, '..'), 0o770)
    expect(errorMessage(await backendFailure(writableParentPath)))
      .toMatch(/not group\/world-writable/)
  })

  it('surfaces database creation failures after path validation', async () => {
    const path = await freshDbPath('dsh-sqlite-create-failure-')
    const store = new SqliteStore({ path, journalMode: 'wal', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    await store.validatePath()
    const parent = join(path, '..')
    await rm(parent, { recursive: true })
    await writeFile(parent, 'not a directory')
    await expect(store.open()).rejects.toThrow(/ENOENT|ENOTDIR/)
    await store.close()
  })
})
