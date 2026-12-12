import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { Pool, type PoolClient } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import {
  errorCodeForDiagnostics,
  isDatabaseContentionError,
  isTransientDatabaseError,
  runMigrations,
  transaction,
  withDatabaseStartupRetry,
} from '../src/postgres/database.ts'

describe('database startup retry', () => {
  it('does not start the first attempt after cancellation', async () => {
    const operation = vi.fn(async () => 'ready')
    await expect(withDatabaseStartupRetry(operation, { initialDelayMs: 1, maxDelayMs: 2, signal: AbortSignal.abort() }))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(operation).not.toHaveBeenCalled()
  })

  it.each([true, false])('reuses the connection only after a confirmed rollback (rollback succeeds: %s)', async (ok) => {
    const release = vi.fn(), business = new Error('selection unavailable'), rollback = new Error('connection closed')
    const query = vi.fn(async (sql: string) => {
      if (!ok && sql === 'ROLLBACK') throw rollback
      return { rows: [] }
    })
    const pool = Object.assign(new Pool(), { connect: async () => ({ query, release }) })
    await expect(transaction(pool, async () => { throw business })).rejects.toBe(business)
    expect(query).toHaveBeenLastCalledWith('ROLLBACK')
    expect(release.mock.calls).toEqual(ok ? [[]] : [[rollback]])
  })

  it('classifies bounded database contention without replaying connection or integrity failures', () => {
    for (const code of ['55P03', '57014', '40P01', '40001']) {
      expect(isDatabaseContentionError({ code })).toBe(true)
    }
    for (const error of [null, '55P03', { code: 55 }, { code: '23505' }, { code: '08006' }, { code: '28P01' }]) {
      expect(isDatabaseContentionError(error)).toBe(false)
    }
  })

  it('retries transient connection failures with bounded exponential delay', async () => {
    let attempts = 0
    const delays: number[] = []
    const result = await withDatabaseStartupRetry(async () => {
      attempts += 1
      if (attempts < 3) throw { code: 'ECONNREFUSED' }
      return 'ready'
    }, {
      initialDelayMs: 1,
      maxDelayMs: 2,
      onRetry: (_error, delayMs) => delays.push(delayMs),
    })

    expect(result).toBe('ready')
    expect(attempts).toBe(3)
    expect(delays).toEqual([1, 2])
  })

  it('fails immediately for non-transient migration or credential errors', async () => {
    const failures = [
      Object.assign(new Error('invalid password'), { code: '28P01' }),
      new Error('migration checksum differs'),
    ]
    for (const failure of failures) {
      let attempts = 0
      await expect(withDatabaseStartupRetry(async () => { attempts++; throw failure }, {
        initialDelayMs: 1,
        maxDelayMs: 2,
      })).rejects.toBe(failure)
      expect(isTransientDatabaseError(failure)).toBe(false)
      expect(attempts).toBe(1)
    }
  })

  it('recognizes wrapped network errors without exposing their message in diagnostics', () => {
    const wrapped = new Error('connection failed', { cause: { code: '08006' } })
    expect(isTransientDatabaseError(wrapped)).toBe(true)
    expect(errorCodeForDiagnostics(wrapped)).toBe('unknown')
    expect(errorCodeForDiagnostics({ code: 'ECONNRESET' })).toBe('ECONNRESET')
    expect(errorCodeForDiagnostics('not-an-error')).toBe('unknown')
    expect(isTransientDatabaseError(new Error('Connection terminated unexpectedly'))).toBe(true)
    expect(isTransientDatabaseError(Object.assign(new Error('Connection terminated unexpectedly'), {code: '28P01'}))).toBe(false)
    expect(isTransientDatabaseError(new Error('Connection terminated'))).toBe(false)
  })

  it('aborts a pending retry when the process is being replaced', async () => {
    const controller = new AbortController()
    let attempts = 0
    const pending = withDatabaseStartupRetry(async () => {
      attempts += 1
      throw { code: 'ECONNREFUSED' }
    }, {
      initialDelayMs: 100,
      maxDelayMs: 100,
      signal: controller.signal,
    })
    await setImmediate()
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(attempts).toBe(1)
  })

  it('rejects retry delays that Node would clamp or that invert the backoff range', async () => {
    for (const options of [
      { initialDelayMs: 0, maxDelayMs: 1 },
      { initialDelayMs: 2_147_483_648, maxDelayMs: 2_147_483_648 },
      { initialDelayMs: 2, maxDelayMs: 1 },
    ]) {
      await expect(withDatabaseStartupRetry(async () => 'ready', options))
        .rejects.toThrow(/retry delays must be positive safe integers/)
    }
  })

  it('destroys the pooled client when releasing the migration advisory lock fails', async () => {
    const migrationsDir = mkdtempSync(join(tmpdir(), 'hgw-migrations-unlock-'))
    writeFileSync(join(migrationsDir, '001_init.sql'), 'SELECT 1;\n')
    try {
      const release = vi.fn()
      const queries: string[] = []
      const client = {
        query: vi.fn(async (sql: string) => {
          queries.push(sql)
          if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 }
          if (sql.includes('pg_advisory_unlock')) throw Object.assign(new Error('statement timeout'), { code: '57014' })
          return { rows: [], rowCount: 0 }
        }),
        release,
      }
      const pool = { connect: async () => client as never as PoolClient } as never as Pool
      await runMigrations(pool, migrationsDir)
      expect(queries.some(sql => sql.includes('pg_advisory_unlock'))).toBe(true)
      expect(release).toHaveBeenCalledWith(true)
    } finally {
      rmSync(migrationsDir, { recursive: true, force: true })
    }
  })

  it('skips advisory unlock and returns the client cleanly when lock acquisition fails before locking', async () => {
    const migrationsDir = mkdtempSync(join(tmpdir(), 'hgw-migrations-lockfail-'))
    writeFileSync(join(migrationsDir, '001_init.sql'), 'SELECT 1;\n')
    try {
      const release = vi.fn()
      const queries: string[] = []
      const client = {
        query: vi.fn(async (sql: string) => {
          queries.push(sql)
          throw Object.assign(new Error('permission denied'), { code: '42501' })
        }),
        release,
      }
      const pool = { connect: async () => client as never as PoolClient } as never as Pool
      await expect(runMigrations(pool, migrationsDir)).rejects.toMatchObject({ code: '42501' })
      expect(queries.some(sql => sql.includes('pg_advisory_unlock'))).toBe(false)
      expect(release).toHaveBeenCalledWith(undefined)
    } finally {
      rmSync(migrationsDir, { recursive: true, force: true })
    }
  })
})
