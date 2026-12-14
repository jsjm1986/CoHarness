import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readManagedDataPaths } from '@deepseek-ai/dsh-managed-data'
import { testConfig } from './test-config.ts'
import { openDb } from '../src/db.ts'
import { UserService } from '../src/users.ts'

const resources: Array<{ root: string; db: ReturnType<typeof openDb> }> = []
afterEach(() => { for (const { root, db } of resources.splice(0)) { db.close(); rmSync(root, { recursive: true, force: true }) } })

function setup(env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hgw-'))
  const db = openDb(join(root, 'g.sqlite'))
  resources.push({ root, db })
  const cfg = testConfig(root, { HGW_USERS_ROOT: join(root, 'users'), ...env })
  return { db, cfg, users: new UserService(db, cfg) }
}

describe('UserService', () => {
  it('checks the prefixed account length before saving a systemd user', async () => {
    const { cfg, users } = setup()
    cfg.launcher = 'systemd'
    const username = 'a'.repeat(24)
    await expect(users.create({ username, password: 'pw-123456' })).rejects.toThrow('at most 23')
    expect(users.count()).toBe(0)
    expect(existsSync(join(cfg.usersRoot, username))).toBe(false)
    await expect(users.create({ username: 'a'.repeat(23), password: 'pw-123456' })).resolves.toBeDefined()
    cfg.launcher = 'local'
    await expect(users.create({ username: 'a'.repeat(31), password: 'pw-123456' })).resolves.toBeDefined()
  })

  const operations = ['create', 'patch', 'status', 'role', 'name', 'remove', 'password'] as const
  const revoked = ['role', 'disabled', 'deleted'] as const
  it.for(operations.flatMap(operation => revoked.map(revocation => ({ operation, revocation }))))(
    'refuses $operation when the initiating administrator is $revocation', async ({ operation, revocation }) => {
      const { db, cfg, users } = setup()
      const actor = await users.create({ username: 'actor', password: 'pw-123456', role: 'admin' })
      await users.create({ username: 'keeper', password: 'pw-123456', role: 'admin' })
      const target = await users.create({ username: 'target', password: 'pw-123456', displayName: 'Retained target' })
      writeFileSync(join(target.homePath, 'retained.txt'), 'retained bytes')
      const before = db.prepare('SELECT * FROM users WHERE id=?').get(target.id)
      if (revocation === 'role') users.setRole(actor.id, 'user')
      else if (revocation === 'disabled') users.setStatus(actor.id, 'disabled')
      else users.remove(actor.id)
      const mutations: Record<typeof operation, () => unknown> = {
        create: () => users.create({ username: 'new-account', password: 'pw-123456', role: 'admin' }, actor.id),
        patch: () => users.patch(target.id, { role: 'admin', status: 'disabled', displayName: 'Changed', autoReviewEligible: true }, actor.id),
        status: () => users.setStatus(target.id, 'disabled', actor.id),
        role: () => users.setRole(target.id, 'admin', actor.id),
        name: () => users.setDisplayName(target.id, 'Changed', actor.id),
        remove: () => users.remove(target.id, actor.id),
        password: () => users.resetPassword(target.id, 'replacement-password', actor.id),
      }
      await expect(Promise.resolve().then(mutations[operation])).rejects.toMatchObject({ code: 'forbidden' })
      expect(db.prepare('SELECT * FROM users WHERE id=?').get(target.id)).toEqual(before)
      expect(users.getByUsername('new-account')).toBeNull()
      expect(existsSync(join(cfg.usersRoot, 'new-account'))).toBe(false)
      expect(readFileSync(join(target.homePath, 'retained.txt'), 'utf8')).toBe('retained bytes')
    },
  )

  it('distinguishes retained deletion from disabled and unknown accounts', async () => {
    const { users } = setup()
    const alice = await users.create({ username: 'alice', password: 'pw-123456' })
    expect(users.isDeleted(alice.id)).toBe(false)
    users.setStatus(alice.id, 'disabled')
    expect(users.isDeleted(alice.id)).toBe(false)
    expect(users.remove(alice.id)).toBe(true)
    expect(users.isDeleted(alice.id)).toBe(true)
    expect(users.isDeleted(alice.id + 10_000)).toBe(false)
  })

  it('provisions home dirs and sequential ports', async () => {
    const { cfg, users } = setup()
    const alice = await users.create({ username: 'alice', password: 'pw-123456' })
    await users.create({ username: 'bob', password: 'pw-123456' })
    expect(existsSync(join(cfg.usersRoot, 'alice', 'home'))).toBe(true)
    expect(existsSync(join(cfg.usersRoot, 'alice', 'home', 'documents'))).toBe(true)
    expect(existsSync(join(cfg.usersRoot, 'alice', 'dsh'))).toBe(true)
    expect(readManagedDataPaths(join(cfg.usersRoot, 'alice', 'dsh', 'managed-data.jsonl'))).toEqual([
      { owner: '@deepseek-ai/dsh-userdoc-local', kind: 'directory', path: join(alice.homePath, 'documents') },
    ])
    const listed = users.list()
    expect(listed.map(u => u.port)).toEqual([42000, 42001])
    expect(alice.mustChangePassword).toBe(true)
  })

  it('reads one listed row with its instance port and state', async () => {
    const { users } = setup()
    const alice = await users.create({ username: 'alice', password: 'pw-123456' })
    const listed = users.list().find(user => user.id === alice.id)
    expect(users.getListedById(alice.id)).toMatchObject({
      id: alice.id, port: listed?.port, instanceState: listed?.instanceState,
    })
    expect(users.getListedById(99999)).toBeNull()
    await users.remove(alice.id)
    expect(users.getListedById(alice.id)).toBeNull()
  })

  it('rejects invalid or duplicate usernames', async () => {
    const { cfg, users } = setup()
    await users.create({ username: 'alice', password: 'pw-123456' })
    const inventory = join(cfg.usersRoot, 'alice', 'dsh', 'managed-data.jsonl'), before = readFileSync(inventory, 'utf8')
    await expect(users.create({ username: 'alice', password: 'x' })).rejects.toThrow()
    expect(readFileSync(inventory, 'utf8')).toBe(before)
    await expect(users.create({ username: 'Bad Name', password: 'x' })).rejects.toThrow()
  })

  it('rolls back user admission for corrupt or aliased data without modifying another inventory', async () => {
    const { cfg, users } = setup()
    const inventory = join(cfg.usersRoot, 'broken', 'dsh', 'managed-data.jsonl')
    mkdirSync(join(cfg.usersRoot, 'broken', 'dsh'), { recursive: true })
    writeFileSync(inventory, 'incomplete')
    await expect(users.create({ username: 'broken', password: 'pw-123456' })).rejects.toThrow('incomplete record')
    expect(users.getByUsername('broken')).toBeNull()
    expect(readFileSync(inventory, 'utf8')).toBe('incomplete')
    expect(existsSync(join(cfg.usersRoot, 'broken', 'home', 'documents'))).toBe(false)
    const owner = await users.create({ username: 'owner', password: 'pw-123456' })
    const ownerInventory = join(cfg.usersRoot, owner.username, 'dsh', 'managed-data.jsonl'), before = readFileSync(ownerInventory, 'utf8')
    symlinkSync(join(cfg.usersRoot, owner.username), join(cfg.usersRoot, 'alias'))
    await expect(users.create({ username: 'alias', password: 'pw-123456' })).rejects.toThrow('must not be a link')
    expect(users.getByUsername('alias')).toBeNull()
    expect(readFileSync(ownerInventory, 'utf8')).toBe(before)
  })

  it('does not allocate below the configured port base when older rows use lower ports', async () => {
    const { db, users } = setup({ HGW_INSTANCE_PORT_BASE: '47000' })
    const legacy = await users.create({ username: 'legacy', password: 'pw-123456' })
    db.prepare('UPDATE instances SET port=46000 WHERE user_id=?').run(legacy.id)
    const current = await users.create({ username: 'current', password: 'pw-123456' })
    expect(users.list().find(user => user.id === current.id)?.port).toBe(47000)
  })

  it('reuses the first free port after an account is removed', async () => {
    const { users } = setup()
    await users.create({ username: 'admin', password: 'pw-123456', role: 'admin' })
    const first = await users.create({ username: 'first', password: 'pw-123456' })
    await users.create({ username: 'second', password: 'pw-123456' })
    expect(users.list().map(user => user.port)).toEqual([42000, 42001, 42002])

    expect(users.remove(first.id)).toBe(true)
    const replacement = await users.create({ username: 'replacement', password: 'pw-123456' })
    expect(users.list().find(user => user.id === replacement.id)?.port).toBe(42001)
  })

  it('logically deletes a user and removes active access without erasing history', async () => {
    const { db, users } = setup()
    const admin = await users.create({ username: 'admin', password: 'pw-123456', role: 'admin' })
    const member = await users.create({ username: 'member', password: 'pw-123456' })
    db.prepare(`INSERT INTO projects(id, name, path, created_by, created_at, updated_at)
      VALUES(1, 'Project', '/tmp/project', ?, 1, 1)`).run(member.id)
    db.prepare(`INSERT INTO project_members(project_id, user_id, mode) VALUES(1, ?, 'rw')`).run(member.id)
    db.prepare(`INSERT INTO audit_log(ts, user_id, action) VALUES(1, ?, 'login')`).run(member.id)

    expect(users.remove(member.id)).toBe(true)
    expect(users.getById(member.id)).toBeNull()
    expect(users.count()).toBe(1)
    expect((db.prepare(`SELECT deleted_at, status FROM users WHERE id = ?`).get(member.id) as {
      deleted_at: number | null
      status: string
    })).toMatchObject({ status: 'disabled' })
    expect((db.prepare(`SELECT COUNT(*) AS n FROM project_members WHERE user_id = ?`).get(member.id) as { n: number }).n).toBe(0)
    expect((db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE user_id = ?`).get(member.id) as { n: number }).n).toBe(1)
    expect(db.prepare(`SELECT state, pid FROM instances WHERE user_id = ?`).get(member.id)).toBeUndefined()
    expect(users.getById(admin.id)).not.toBeNull()
    await expect(users.create({ username: 'member', password: 'pw-123456' })).rejects.toThrow()
  })

  it('refuses to delete the last active admin', async () => {
    const { users } = setup()
    const admin = await users.create({ username: 'only-admin', password: 'pw-123456', role: 'admin' })
    expect(() => users.remove(admin.id)).toThrow(/cannot-remove-last-admin/)
    expect(users.getById(admin.id)).not.toBeNull()
  })

  it('manages status, role and password lifecycle', async () => {
    const { users } = setup()
    const u = await users.create({ username: 'carol', password: 'pw-123456', role: 'admin' })
    await users.create({ username: 'other-admin', password: 'pw-123456', role: 'admin' })
    users.setStatus(u.id, 'disabled')
    expect(users.getById(u.id)?.status).toBe('disabled')
    await users.changeOwnPassword(u.id, 'pw-654321')
    expect(users.getById(u.id)?.mustChangePassword).toBe(false)
    await users.resetPassword(u.id, 'pw-000000')
    expect(users.getById(u.id)?.mustChangePassword).toBe(true)
  })

  it('refuses to disable or demote the last active admin', async () => {
    const { users } = setup()
    const admin = await users.create({ username: 'boss', password: 'pw-123456', role: 'admin' })
    expect(() => users.setStatus(admin.id, 'disabled')).toThrow(/cannot-remove-last-admin/)
    expect(() => users.setRole(admin.id, 'user')).toThrow(/cannot-remove-last-admin/)
  })

  it('allows demoting an admin when another active admin remains', async () => {
    const { users } = setup()
    const a = await users.create({ username: 'a-admin', password: 'pw-123456', role: 'admin' })
    await users.create({ username: 'b-admin', password: 'pw-123456', role: 'admin' })
    users.setRole(a.id, 'user')
    expect(users.getById(a.id)?.role).toBe('user')
  })

  it('updates display name', async () => {
    const { users } = setup()
    const u = await users.create({ username: 'dave', password: 'pw-123456' })
    users.setDisplayName(u.id, 'Dave Smith')
    expect(users.getById(u.id)?.displayName).toBe('Dave Smith')
  })
})
