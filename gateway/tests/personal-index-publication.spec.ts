/** Writes to the node-owned directory are proportional to changed rows and memberships. */
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { openPersonalIndex } from '../src/personal-index-worker.ts'
import { publicationDigest } from '../src/personal-index.ts'
import type { PersonalWorkspaceSnapshot, PersonalCatalogDelta } from '../src/workspace-catalog-publication.ts'

const owner = { organizationId: 'org', nodeId: 'computer-a', runtimeId: 'runtime', userId: 3 }
const date = '2026-11-28T12:00:00.000Z'
const item = (id: string, sessionIds: string[]) => ({ workspaceId: id, title: id, path: '/' + id, sessionIds, createdAt: date, updatedAt: date })
const session = (sessionId: string, title = sessionId) => ({ sessionId, title, blank: false, updatedAt: 12 })

describe('personal directory publications', () => {
  it('indexes peer lookups by session when reopening an existing directory', () => {
    const db = new DatabaseSync(':memory:')
    try {
      openPersonalIndex(db)
      db.exec('DROP INDEX members_by_session')
      openPersonalIndex(db)
      const plan = db.prepare('EXPLAIN QUERY PLAN SELECT workspace FROM members WHERE owner=? AND session IN (?,?)')
        .all('owner', 'one', 'two')
      expect(plan).toContainEqual(expect.objectContaining({ detail: expect.stringContaining('owner=? AND session=?') }))
    } finally { db.close() }
  })

  it('scopes thread peers by account and marks ambiguous Workspace membership', () => {
    const db = new DatabaseSync(':memory:')
    try {
      const apply = openPersonalIndex(db)
      apply({ op: 'publish', owner, input: { generation: 1, snapshot: {
        revision: 1, items: [item('a', ['one', 'both']), item('b', ['both', 'outside'])],
        conversations: ['one', 'both', 'outside', 'free'].map(id => ({ ...session(id), cwd: '/root', ...(id === 'one' ? { sshTarget: 7 } : {}) })),
      } } })
      const ids = ['one', 'both', 'free']
      const groups = apply({ op: 'memberships', owner, ids })
      expect(groups).toHaveLength(2)
      expect(groups).toEqual(expect.arrayContaining([
        { session: 'free', workspace: null, cwd: '/root', sshTarget: null }, { session: 'one', workspace: 'a', cwd: '/root', sshTarget: 7 },
      ]))
      expect(apply({ op: 'memberships', owner: { ...owner, userId: 4 }, ids })).toEqual([])
    } finally { db.close() }
  })

  it('writes only the title and receipt for a one-title change in a complete legacy publication', () => {
    const db = new DatabaseSync(':memory:')
    try {
      const apply = openPersonalIndex(db)
      const changes = () => Number(db.prepare('SELECT total_changes() AS n').get()!.n)
      const conversations = Array.from({ length: 100 }, (_, index) => session('s' + index))
      const items = [item('one', conversations.map(row => row.sessionId)), item('other', ['s1'])]
      const publish = (data: PersonalWorkspaceSnapshot) => apply({ op: 'publish', owner, input: { generation: 1, snapshot: data } })
      publish({ revision: 1, items, conversations })
      const initial = changes()
      const updated = conversations.map(row => row.sessionId === 's8' ? { ...row, title: 'Selected title' } : row)
      const snapshot = { revision: 2, items, conversations: updated }
      publish(snapshot)
      expect(changes() - initial).toBe(2)
      expect(JSON.parse(String(db.prepare("SELECT value FROM conversations WHERE id='s8'").get()!.value))).toEqual(updated[8])
      expect(db.prepare('SELECT count(*) AS n FROM members').get()!.n).toBe(101)
      const after = changes()
      publish(snapshot)
      publish({ revision: 1, items: [], conversations: [] })
      expect(changes()).toBe(after)
      publish({ ...snapshot, revision: 3 })
      expect(changes() - after).toBe(1)
    } finally { db.close() }
  })

  it('fences changed membership, replay, and same-revision conflict while keeping a second owner isolated', () => {
    const db = new DatabaseSync(':memory:')
    try {
      const apply = openPersonalIndex(db)
      const changes = () => Number(db.prepare('SELECT total_changes() AS n').get()!.n)
      const other = { ...owner, userId: owner.userId + 1 }
      const full = { revision: 1, items: [item('keep', ['a', 'b']), item('gone', ['a'])], conversations: [session('a'), session('b')] }
      for (const principal of [owner, other]) apply({ op: 'publish', owner: principal, input: { generation: 3, snapshot: full } })
      const before = changes()
      const delta: PersonalCatalogDelta = { kind: 'delta-v1', base: `v1:3:1:node:${publicationDigest(full)}`, revision: 2,
        items: { put: [item('keep', ['b', 'c'])], drop: ['gone'] }, conversations: { put: [session('c')], drop: ['a'] } }
      const patch = (changes: PersonalCatalogDelta) => apply({ op: 'patch', owner, input: { generation: 3, delta: changes } })
      const receipt = patch(delta)
      expect(changes() - before).toBe(7)
      expect(apply({ op: 'contains', owner, sessionId: 'a' })).toBe(false)
      expect(apply({ op: 'contains', owner: other, sessionId: 'a' })).toBe(true)
      const scoped = (principal: typeof owner) => db.prepare('SELECT workspace,session FROM members WHERE owner=? ORDER BY workspace,session')
        .all(JSON.stringify([principal.organizationId, principal.nodeId, principal.runtimeId, principal.userId]))
      expect(scoped(owner)).toEqual([{ workspace: 'keep', session: 'b' }, { workspace: 'keep', session: 'c' }])
      expect(scoped(other)).toEqual([{ workspace: 'gone', session: 'a' }, { workspace: 'keep', session: 'a' }, { workspace: 'keep', session: 'b' }])
      const after = changes()
      if (receipt === null || typeof receipt !== 'object' || !('digest' in receipt)) throw new Error('Missing committed receipt')
      expect(patch(delta)).toMatchObject(receipt)
      expect(patch({ ...delta, items: { drop: ['keep'] } })).toBeNull()
      expect(() => apply({ op: 'publish', owner, input: { generation: 3, snapshot: { ...full, revision: 2 } } })).toThrow('Conflicting directory revision')
      expect(changes()).toBe(after)
      apply({ op: 'publish', owner, input: { generation: 4, snapshot: full } })
      expect(patch(delta)).toBeNull()
      expect(scoped(owner)).toEqual(scoped(other))
    } finally { db.close() }
  })
})
