import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SESSION_FORMAT_VERSION, SessionId, type SessionEvent, type SessionHeader, SessionSeq, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { DEFAULT_BUSY_TIMEOUT_MS } from '../packages/session/session-persistence-sqlite/src/index.ts'
import { SqliteStore } from '../packages/session/session-persistence-sqlite/src/store.ts'
import {
  migrateV18ToV20,
  migrateV20ToV18,
  readV18,
  readV20,
} from './session-sqlite-migration.ts'

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture(): Promise<{ root: string; path: string }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-migration-'))
  roots.push(root)
  return { root, path: join(root, 'sessions.db') }
}

/** Restamp a store written by the current build at the released v20 version the offline migrator targets. */
function stampV20(path: string): void {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA user_version = 20')
  } finally {
    db.close()
  }
}

function events(): SessionEvent[] {
  return [
    { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
    {
      type: 'assistant/message',
      seq: 1,
      time: 2,
      data: { text: 'future' },
      sourceEventSeqs: [0],
      surfaceOp: 'append',
      ignorable: true,
    } as unknown as SessionEvent,
    { type: 'turn/end', seq: SessionSeq(2), time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

describe('offline Session SQLite migrations', () => {
  it('round-trips a draft, source-event, ignorable event, and store identity both ways', async () => {
    const { root, path } = await fixture()
    const store = new SqliteStore({ path, journalMode: 'delete', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const header: SessionHeader = { id: SessionId('migration-session'), version: SESSION_FORMAT_VERSION, createdAt: 1, cwd: '/work', isSeeded: false, draft: true }
    await store.appendBatch({ meta: header, inheritedEventCount: SessionLogOffset(0) }, events(), false)
    await store.close()
    stampV20(path)

    const v18 = join(root, 'v18.db')
    await migrateV20ToV18({ input: path, output: v18 })
    const v20 = join(root, 'v20-roundtrip.db')
    await migrateV18ToV20({ input: v18, output: v20 })
    const original = readV20(path)
    expect(readV20(v20)).toEqual(original)
    expect(readV18(v18)).toEqual(original)
    const oldDb = new DatabaseSync(v18, { readOnly: true })
    const newDb = new DatabaseSync(v20, { readOnly: true })
    try {
      expect(oldDb.prepare('PRAGMA user_version').get()).toEqual({ user_version: 18 })
      expect(newDb.prepare('PRAGMA user_version').get()).toEqual({ user_version: 20 })
    } finally {
      oldDb.close()
      newDb.close()
    }
  })

  it('expands packed v20 text chunks before checking sequence continuity and converting to v18', async () => {
    const { root, path } = await fixture()
    const store = new SqliteStore({ path, journalMode: 'delete', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    const header: SessionHeader = { id: SessionId('packed'), version: SESSION_FORMAT_VERSION, createdAt: 1, cwd: '/work', isSeeded: false }
    try {
      await store.appendBatch({ meta: header, inheritedEventCount: SessionLogOffset(0) }, events().slice(0, 1), false)
    } finally {
      await store.close()
    }
    stampV20(path)
    const texts = ['a', 'β', 'c']
    const db = new DatabaseSync(path)
    try {
      db.prepare(`INSERT INTO events (session_id, seq, type, time, data, is_packed)
        SELECT id, 1, 'text-chunks', 7, ?, 1 FROM sessions`).run(JSON.stringify({
        turn: 1, step: 1, index: 0, dt: [2, 5], texts,
      }))
    } finally {
      db.close()
    }

    const expected = [events()[0], ...[7, 9, 14].map((time, i) => ({
      type: 'assistant/chunk', seq: i + 1, time,
      data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: texts[i] } },
    }))]
    expect(readV20(path)[0]?.events).toEqual(expected)
    const output = join(root, 'expanded.db')
    await migrateV20ToV18({ input: path, output })
    expect(readV18(output)[0]?.events).toEqual(expected)
  })

  it('migrates an empty store using its singleton identity', async () => {
    const { root, path } = await fixture()
    const empty = new SqliteStore({ path, journalMode: 'delete', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    await empty.open()
    await empty.close()
    stampV20(path)
    const v18 = join(root, 'empty-v18.db')
    await migrateV20ToV18({ input: path, output: v18 })
    const v20 = join(root, 'empty-v20.db')
    await migrateV18ToV20({ input: v18, output: v20 })
    expect(readV20(v20)).toEqual([])
  })

  it('supports verify-only and rejects unsafe output choices without touching input', async () => {
    const { path } = await fixture()
    const store = new SqliteStore({ path, journalMode: 'delete', busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS })
    await store.open()
    await store.close()
    stampV20(path)
    await expect(migrateV20ToV18({ input: path, verifyOnly: true })).resolves.toBeUndefined()
    await expect(migrateV20ToV18({ input: path, output: path })).rejects.toThrow(/must differ/)
    await expect(stat(path)).resolves.toBeTruthy()
  })
})
