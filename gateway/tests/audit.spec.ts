import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AuditService } from '../src/audit.ts'
import { openDb } from '../src/db.ts'

const cleanups: Array<() => void> = []
afterEach(() => {
  const failures: unknown[] = []
  for (const close of cleanups.splice(0).reverse()) {
    try { close() } catch (error) { failures.push(error) }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Audit fixture cleanup failed')
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'hgw-audit-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const db = openDb(join(root, 'g.sqlite'))
  cleanups.push(() => { db.close() })
  return { db, audit: new AuditService(db) }
}

describe('AuditService', () => {
  it('writes and filters entries', () => {
    const { audit } = fixture()
    audit.write({ userId: 1, action: 'login', ip: '1.1.1.1' })
    audit.write({ userId: 1, action: 'api', methodPath: 'POST /api/session.prompt', status: 200 })
    audit.write({ userId: 2, action: 'api', methodPath: 'POST /api/session.create', status: 200 })
    expect(audit.query({ userId: 1 })).toHaveLength(2)
    expect(audit.query({ action: 'login' })[0]?.ip).toBe('1.1.1.1')
    expect(audit.query({ limit: 1 })).toHaveLength(1)
  })

  it('filters by fromMs, toMs, offset, and action prefix', () => {
    const { audit } = fixture()
    audit.write({ userId: 1, action: 'admin.projects.create' })
    audit.write({ userId: 1, action: 'admin.projects.delete' })
    audit.write({ userId: 1, action: 'admin.users' })
    const mid = Date.now()
    audit.write({ userId: 2, action: 'admin.members.set' })
    expect(audit.query({ action: 'admin.projects%' })).toHaveLength(2)
    expect(audit.query({ actionPrefix: 'admin.members' }).map(r => r.action)).toEqual(['admin.members.set'])
    expect(audit.query({ fromMs: mid, userId: 2 })).toHaveLength(1)
    expect(audit.query({ toMs: mid, actionPrefix: 'admin.projects' })).toHaveLength(2)
    expect(audit.query({ limit: 1, offset: 1 }).length).toBe(1)
    expect(audit.query({ limit: 2, offset: 0 })[0]?.action).toBe('admin.members.set')
  })

  it('filters by family, outcome, actor name, and literal action text', () => {
    const { audit } = fixture()
    audit.write({ userId: 1, action: 'login.failed', status: 401 })
    audit.write({ userId: 1, action: 'login', ip: '1.1.1.1' })
    audit.write({ userId: 1, action: 'model.denied' })
    audit.write({ userId: 1, action: 'api', methodPath: 'POST /api/x', status: 503 })
    audit.write({ userId: 1, action: 'admin.users.set' })
    audit.write({ userId: 1, action: 'steward.query' })
    expect(audit.query({ family: 'auth' }).map(r => r.action)).toEqual(['login', 'login.failed'])
    expect(audit.query({ family: 'admin' })).toHaveLength(1)
    expect(audit.query({ family: 'steward' })).toHaveLength(1)
    expect(audit.query({ family: 'api' })).toHaveLength(1)
    expect(audit.query({ family: 'model' })).toHaveLength(1)
    // Non-request rows fail by action-name suffix even without an HTTP status.
    expect(audit.query({ outcome: 'failure' }).map(r => r.action)).toEqual(['api', 'model.denied', 'login.failed'])
    expect(audit.query({ outcome: 'failure' })[0]?.outcome).toBe('failure')
    expect(audit.query({ outcome: 'success', family: 'auth' }).map(r => r.action)).toEqual(['login'])
    expect(audit.query({ outcome: 'success', family: 'admin' })).toHaveLength(1)
    expect(audit.query({ queryText: 'login' })).toHaveLength(2)
    // `_` and `%` in user input match literally, never as wildcards.
    audit.write({ userId: 1, action: 'weird_name' })
    audit.write({ userId: 1, action: 'weirdXname' })
    expect(audit.query({ queryText: 'weird_name' }).map(r => r.action)).toEqual(['weird_name'])
  })

  it('joins actor names, clamps the limit, and counts across pages', () => {
    const { db, audit } = fixture()
    db.prepare(`INSERT INTO users(username, password_hash, display_name, role, home_path, created_at, updated_at)
      VALUES('root-admin', 'x', 'Root Admin', 'admin', '/tmp/root-admin', 1, 1)`).run()
    audit.write({ userId: 1, action: 'admin.users' })
    audit.write({ userId: 99999, action: 'admin.orphan' })
    for (let i = 0; i < 3; i += 1) audit.write({ userId: 1, action: `admin.op.${i}` })
    expect(audit.count({})).toBe(5)
    expect(audit.count({ family: 'admin' })).toBe(5)
    expect(audit.query({ limit: 100000 }).length).toBe(5)
    expect(audit.query({ offset: -5 }).length).toBe(5)
    expect(audit.query({ actor: 'Root Admin' }).length).toBe(4)
    expect(audit.count({ actor: 'Root Admin', limit: 1 })).toBe(4)
    expect(audit.count({ userId: 99999 })).toBe(1)
    expect(audit.count({ actor: 'Root Admin', userId: 99999 })).toBe(0)
    const named = audit.query({ actionPrefix: 'admin.users' })[0]
    expect(named?.username).toBe('root-admin')
    expect(named?.displayName).toBe('Root Admin')
    const orphan = audit.query({ actionPrefix: 'admin.orphan' })[0]
    expect(orphan?.username).toBeNull()
  })

  it('matches outcome filters and counts to the returned row classification', () => {
    const { audit } = fixture()
    for (const action of ['login.failed', 'model.denied', 'login.locked', 'service.error', 'admin.restart-failed']) {
      audit.write({ action })
      audit.write({ action, status: 204 })
    }
    audit.write({ action: 'login.FAILED' })
    audit.write({ action: 'service.error\n' })
    audit.write({ action: 'admin.users', status: 503 })
    const rows = audit.query()
    expect(rows.filter(row => row.outcome === 'success')).toHaveLength(7)
    expect(rows.filter(row => row.outcome === 'failure')).toHaveLength(6)
    for (const outcome of ['success', 'failure'] as const) {
      const expected = rows.filter(row => row.outcome === outcome).map(row => row.id)
      expect(audit.query({ outcome }).map(row => row.id)).toEqual(expected)
      expect(audit.count({ outcome })).toBe(expected.length)
    }
  })
})
