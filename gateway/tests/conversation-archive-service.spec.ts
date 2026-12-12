import { parseConversationArchiveId } from '../src/archive-identity.ts'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, stat, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Pool } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConversationArchiveService } from '../src/postgres/conversation-archive-service.ts'
import { ArchiveFileStaging } from '../src/archive-file-staging.ts'

const context = {
  organizationId: 'org-1', organizationSlug: 'org', nodeId: 'node-1', nodeName: 'node',
  pool: undefined as unknown as Pool,
}

const archiveId = parseConversationArchiveId('22000000-0000-4000-8000-000000000022')!
const missingArchiveId = parseConversationArchiveId('22000000-0000-4000-8000-000000000023')!

const runtimeUUID = '11000000-0000-4000-8000-000000000011'

const archiveRow = {
  archive_id: archiveId,
  root_session_id: 'session-1', title: 'Archive', creator_public_id: '2', creator_display_name: 'Worker',
  project_public_id: null, project_name: null, runtime_kind: 'user', runtime_public_id: '2', runtime_id: runtimeUUID, node_id: context.nodeId,
  workspace_path: '/tmp/workspace', workspace_title: 'Workspace', workspace_position: 0,
  state: 'archived', archived_at_ms: '1000', restored_at_ms: null, trashed_at_ms: null, purge_after_ms: null,
  sync_state: 'synced', last_sync_error: null, child_count: '1', message_count: '4', updated_at_ms: '2000',
}

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('ConversationArchiveService', () => {
  it('checks indexed pending commands under the organization and exact runtime identity', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ runtime_id: runtimeUUID }] })
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] }).mockResolvedValueOnce({ rows: [{ runtime_id: runtimeUUID }] })
      .mockResolvedValueOnce({ rows: [] })
    const service = new ConversationArchiveService({ ...context, pool: Object.assign(new Pool(), { query }) })
    expect(await service.hasPendingCommands({ kind: 'user', id: 2 })).toBe(true)
    expect(await service.hasPendingCommands({ kind: 'project', id: 3 })).toBe(false)
    expect(query.mock.calls[1]?.[1]).toEqual(['org-1', 'user', 2, runtimeUUID])
    expect(query.mock.calls[3]?.[1]).toEqual(['org-1', 'project', 3, runtimeUUID])
    expect(query.mock.calls[1]?.[0]).toContain("c.status='pending' AND a.runtime_id=$4 LIMIT 1")
  })

  it('projects bounded administrator list rows', async () => {
    const query = vi.fn(async () => ({ rows: [archiveRow], rowCount: 1 }))
    const service = new ConversationArchiveService({ ...context, pool: Object.assign(new Pool(), { query }) })
    await expect(service.adminList({ query: 'Archive', limit: 10 })).resolves.toEqual([expect.objectContaining({
      rootSessionId: 'session-1', title: 'Archive', creator: { id: 2, displayName: 'Worker' },
      state: 'archived', childCount: 1, messageCount: 4,
    })])
    expect(query).toHaveBeenCalledTimes(1)
    expect((query.mock.calls[0] as unknown as [string, unknown[]])[1]).toEqual(['org-1', '%Archive%', ['%Archive%'], 10, 0])
  })

  it('sanitizes stored titles and skips injected search rows in list projections', async () => {
    const query = vi.fn(async () => ({ rows: [archiveRow], rowCount: 1 }))
    const service = new ConversationArchiveService({ ...context, pool: Object.assign(new Pool(), { query }) })
    await service.adminList({ limit: 10 })
    const text = (query.mock.calls[0] as unknown as [string])[0]
    expect(text).toContain('harness.human_session_title(COALESCE(a.title,r.title))')
    expect(text).toContain(`cs.role='user' AND harness.human_session_title(cs.content) IS NOT NULL`)
    expect(text).toContain(`cas.role='user' AND harness.human_session_title(cas.content) IS NOT NULL`)
  })

  it('sanitizes descendant titles in the detail projection', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [archiveRow], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
    const service = new ConversationArchiveService({ ...context, pool: Object.assign(new Pool(), { query }) })
    await service.detail(archiveId)
    const text = (query.mock.calls[1] as unknown as [string])[0]
    expect(text).toContain('harness.human_session_title(s.title) title')
  })

  it('returns a root detail with descendants and a bounded event page', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [archiveRow], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 'session-1', parent_session_id: null, title: 'Archive' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [
        { session_id: 'session-1', seq: '0', event_type: 'user/message', occurred_at_ms: '1000', event: { content: 'hello' } },
        { session_id: 'session-1', seq: '1', event_type: 'assistant/message', occurred_at_ms: '1001', event: { content: 'world' } },
      ], rowCount: 2 })
    const service = new ConversationArchiveService({ ...context, pool: Object.assign(new Pool(), { query }) })
    await expect(service.detail(archiveId, 0, 1)).resolves.toMatchObject({
      record: { rootSessionId: 'session-1' }, descendants: [{ sessionId: 'session-1' }],
      events: [{ seq: 0, type: 'user/message', data: { content: 'hello' } }], hasMore: true,
    })
  })

  it('reports a page refused by the database without reading event payloads', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [archiveRow], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [{ too_large: true, event: null }], rowCount: 1 })
    const service = new ConversationArchiveService({ ...context, pool: Object.assign(new Pool(), { query }) })
    await expect(service.exportDetail(archiveId)).rejects.toMatchObject({ code: 'ARCHIVE_TOO_LARGE', status: 413 })
  })

  it('rejects an archive tree that exceeds the descendant budget', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [archiveRow], rowCount: 1 })
      .mockResolvedValueOnce({
        rows: Array.from({ length: 10_001 }, (_, index) => ({
          id: `session-${String(index)}`, parent_session_id: null, title: null,
        })),
        rowCount: 10_001,
      })
    const service = new ConversationArchiveService({ ...context, pool: Object.assign(new Pool(), { query }) })
    await expect(service.detail(archiveId)).rejects.toMatchObject({
      code: 'ARCHIVE_TOO_LARGE', status: 413,
    })
    expect(query).toHaveBeenCalledTimes(2)
  })

  it('hydrates a personal detail from the owning runtime on demand', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [archiveRow], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
    const service = new ConversationArchiveService({ ...context, pool: Object.assign(new Pool(), { query }) })
    const reader = vi.fn(async () => ({
      title: '来自运行时',
      descendants: [{ sessionId: 'session-1', parentSessionId: null, title: '来自运行时' }],
      events: [{ sessionId: 'session-1', seq: 0, type: 'user/message', time: 1000, data: { content: 'runtime' } }],
      hasMore: false,
    }))
    service.setRuntimeReader(reader)
    await expect(service.detail(archiveId)).resolves.toMatchObject({
      record: { title: '来自运行时' },
      events: [{ data: { content: 'runtime' } }],
    })
    expect(reader).toHaveBeenCalledWith({ kind: 'user', id: 2, runtimeId: runtimeUUID, nodeId: context.nodeId }, 'session-1', 0, 200, undefined, undefined)
  })

  it('keeps the indexed detail when a runtime returns an oversized page', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [archiveRow], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
    const service = new ConversationArchiveService({ ...context, pool: Object.assign(new Pool(), { query }) })
    service.setRuntimeReader(async () => ({
      title: 'untrusted',
      descendants: [],
      events: Array.from({ length: 201 }, (_, seq) => ({
        sessionId: 'session-1', seq, type: 'user/message', time: seq, data: {},
      })),
      hasMore: true,
    }))
    await expect(service.detail(archiveId)).resolves.toMatchObject({
      record: { title: 'Archive', syncState: 'unavailable' },
      events: [],
    })
  })

  it('collapses archived child sessions into one root index row', async () => {
    const calls: Array<[string, unknown[] | undefined]> = []
    const client = {
      query: vi.fn(async (text: string, values?: unknown[]) => {
        if (text.startsWith('SELECT i.runtime_id')) return { rows: [{ runtime_id: runtimeUUID }], rowCount: 1 }
        calls.push([text, values])
        if (text.includes('SELECT id FROM harness.projects')) return { rows: [{ id: 'project-internal' }], rowCount: 1 }
        if (text.includes('SELECT s.id')) return {
          rows: [
            { id: 'child', root_session_id: 'root', owned: true },
            { id: 'root', root_session_id: 'root', owned: true },
          ], rowCount: 2,
        }
        if (text.includes('SELECT archive_id,state,sync_revision')) return { rows: [], rowCount: 0 }
        if (text.includes('INSERT INTO harness.conversation_archive_records')) return { rows: [{ archive_id: archiveId }], rowCount: 1 }
        if (text.includes('SELECT c.id::text')) return { rows: [], rowCount: 0 }
        if (text.includes('INSERT INTO harness.conversation_archive_search')) return { rows: [], rowCount: (values?.[3] as string[] | undefined)?.length ?? 0 }
        return { rows: [], rowCount: 0 }
      }),
      release: vi.fn(),
    }
    const pool = {
      connect: vi.fn(async () => client),
      query: client.query,
    } as unknown as Pool
    const service = new ConversationArchiveService({ ...context, pool })
    await service.syncRuntimeSnapshot({
      runtime: { kind: 'project', id: 4 }, revision: 3, archivedSessionIds: ['child'],
      sessions: [{
        sessionId: 'child', rootSessionId: 'root', header: { parentSession: 'middle' },
        messageCount: 1, rootMessageCount: 7,
      }],
      search: [{ sessionId: 'child', seq: 0, role: 'user', content: 'hello', occurredAt: 10 }],
    }, { kind: 'project', id: 4 })
    const ownership = calls.find(([text]) => text.includes('SELECT s.id'))
    expect(ownership?.[1]?.[1]).toEqual(['child', 'root', 'middle'])
    const insert = calls.find(([text]) => text.includes('INSERT INTO harness.conversation_archive_records'))
    expect(insert?.[1]).toEqual(expect.arrayContaining(['root', 7]))
    const searchInsert = calls.find(([text]) => text.includes('INSERT INTO harness.conversation_archive_search'))
    expect(searchInsert?.[0]).toContain('FROM unnest(')
    expect(searchInsert?.[1]).toEqual(expect.arrayContaining([['child'], [0], ['user'], ['hello'], [10]]))
    const pending = calls.find(([text]) => text.includes('SELECT c.id::text'))
    expect(pending?.[0]).toContain('LIMIT $4')
    expect(pending?.[1]?.[3]).toBe(1_000)
    expect(pending?.[1]?.[4]).toBe(runtimeUUID)
  })

  it('rejects unsafe runtime revisions and refuses to wrap a stored revision', async () => {
    const client = {
      query: vi.fn(async (text: string) => {
        if (text.includes("FROM harness.organizations WHERE id=$1 AND status='active' FOR SHARE")) return { rows: [{ present: 1 }], rowCount: 1 }
        if (text.includes('FROM harness.users u JOIN harness.memberships')) return { rows: [{ role: 'admin', user_status: 'active', membership_status: 'active' }], rowCount: 1 }
        if (text.includes('JOIN harness.password_credentials')) return { rows: [{ must_change_password: false }], rowCount: 1 }
        if (text.startsWith('SELECT i.runtime_id')) return { rows: [{ runtime_id: runtimeUUID }], rowCount: 1 }
        if (text.includes('SELECT id FROM harness.users')) return { rows: [{ id: 'user-internal' }], rowCount: 1 }
        if (text.includes('SELECT state,runtime_kind,runtime_public_id::text,sync_revision::text')) {
          return {
            rows: [{
              state: 'archived', runtime_kind: 'user', runtime_public_id: '2',
              sync_revision: String(Number.MAX_SAFE_INTEGER),
            }],
            rowCount: 1,
          }
        }
        return { rows: [], rowCount: 0 }
      }),
      release: vi.fn(),
    }
    const pool = { connect: vi.fn(async () => client), query: client.query } as unknown as Pool
    const service = new ConversationArchiveService({ ...context, pool })
    await expect(service.syncSnapshot({
      rootSessionId: 'session-1', runtime: { kind: 'user', id: 2 },
      syncRevision: Number.MAX_SAFE_INTEGER + 1,
    })).rejects.toThrow(/invalid runtime archive revision/)
    expect(pool.connect).not.toHaveBeenCalled()

    await expect(service.setState(archiveId, 'trash', 2)).rejects.toThrow(/revision.*exhausted/)
    expect(client.query.mock.calls.some(([text]) => String(text).startsWith('UPDATE harness.conversation_archive_records')))
      .toBe(false)
  })

  it('rejects an explicit lineage root that disagrees with PostgreSQL', async () => {
    const query = vi.fn(async (text: string) => {
        if (text.startsWith('SELECT i.runtime_id')) return { rows: [{ runtime_id: runtimeUUID }], rowCount: 1 }
      if (text.includes('SELECT id FROM harness.projects')) return { rows: [{ id: 'project-internal' }], rowCount: 1 }
      if (text.includes('SELECT s.id')) return {
        rows: [
          { id: 'child', root_session_id: 'actual-root', owned: true },
          { id: 'root', root_session_id: 'actual-root', owned: true },
        ],
        rowCount: 2,
      }
      return { rows: [], rowCount: 0 }
    })
    const pool = { query, connect: vi.fn() } as unknown as Pool
    const service = new ConversationArchiveService({ ...context, pool })
    await expect(service.syncRuntimeSnapshot({
      runtime: { kind: 'project', id: 4 }, revision: 1, archivedSessionIds: ['child'],
      sessions: [{ sessionId: 'child', rootSessionId: 'root', header: { parentSession: 'root' } }],
    }, { kind: 'project', id: 4 })).rejects.toThrow(/incorrect lineage root/)
    expect(pool.connect).not.toHaveBeenCalled()
  })

  it('rejects a snapshot that claims a session owned by another scope', async () => {
    const query = vi.fn(async (text: string) => {
        if (text.startsWith('SELECT i.runtime_id')) return { rows: [{ runtime_id: runtimeUUID }], rowCount: 1 }
      if (text.includes('SELECT id FROM harness.users')) return { rows: [{ id: 'user-internal' }], rowCount: 1 }
      if (text.includes('SELECT s.id')) return {
        rows: [{ id: 'foreign', root_session_id: 'foreign', owned: false }], rowCount: 1,
      }
      return { rows: [], rowCount: 0 }
    })
    const pool = { query, connect: vi.fn() } as unknown as Pool
    const service = new ConversationArchiveService({ ...context, pool })
    await expect(service.syncRuntimeSnapshot({
      runtime: { kind: 'user', id: 2 }, revision: 1, archivedSessionIds: ['foreign'],
      sessions: [{ sessionId: 'foreign', header: {} }],
    }, { kind: 'user', id: 2 })).rejects.toThrow(/outside the authenticated runtime/)
    expect(pool.connect).not.toHaveBeenCalled()
  })

  it('syncs a runtime-local session that has no stored conversation row', async () => {
    const calls: Array<[string, unknown[] | undefined]> = []
    const client = {
      query: vi.fn(async (text: string, values?: unknown[]) => {
        if (text.startsWith('SELECT i.runtime_id')) return { rows: [{ runtime_id: runtimeUUID }], rowCount: 1 }
        calls.push([text, values])
        if (text.includes('SELECT id FROM harness.users')) return { rows: [{ id: 'user-internal' }], rowCount: 1 }
        if (text.includes('INSERT INTO harness.conversation_archive_records')) return { rows: [{ archive_id: archiveId }], rowCount: 1 }
        if (text.includes('INSERT INTO harness.conversation_archive_search')) return { rows: [], rowCount: (values?.[3] as string[] | undefined)?.length ?? 0 }
        return { rows: [], rowCount: 0 }
      }),
      release: vi.fn(),
    }
    const pool = { connect: vi.fn(async () => client), query: client.query } as unknown as Pool
    const service = new ConversationArchiveService({ ...context, pool })
    const commands = await service.syncRuntimeSnapshot({
      runtime: { kind: 'user', id: 2 }, revision: 5,
      archivedSessionIds: ['local-only'],
      sessions: [{
        sessionId: 'local-only', rootSessionId: 'local-only',
        header: {}, title: 'Local', messageCount: 3, rootMessageCount: 3,
      }],
    }, { kind: 'user', id: 2 })
    expect(commands).toEqual([])
    const insert = calls.find(([text]) => text.includes('INSERT INTO harness.conversation_archive_records'))
    expect(insert?.[1]).toEqual(expect.arrayContaining(['local-only', 'user', 2]))
  })

  it('settles a pending purge by removing stored data and applying the command', async () => {
    const calls: Array<[string, unknown[] | undefined]> = []
    const client = {
      query: vi.fn(async (text: string, values?: unknown[]) => {
        if (text.startsWith('SELECT i.runtime_id')) return { rows: [{ runtime_id: runtimeUUID }], rowCount: 1 }
        calls.push([text, values])
        if (text.includes('SELECT state,sync_revision::text,sync_state FROM') && text.includes('conversation_archive_records')) {
          return { rows: [{ state: 'trash', sync_revision: '5', sync_state: 'pending' }], rowCount: 1 }
        }
        if (text.includes("FROM harness.conversation_archive_commands") && text.includes("status='pending'")) {
          return { rows: [{ id: 'command-1', action: 'purge' }], rowCount: 1 }
        }
        if (text.includes('SELECT DISTINCT f.local_path')) return { rows: [], rowCount: 0 }
        if (text.includes('SELECT a.archive_id,a.root_session_id,')) return { rows: [archiveRow], rowCount: 1 }
        if (text.includes('INSERT INTO harness.conversation_archive_records')) return { rows: [{ archive_id: archiveId }], rowCount: 1 }
        if (text.includes('INSERT INTO harness.conversation_archive_search')) return { rows: [], rowCount: (values?.[3] as string[] | undefined)?.length ?? 0 }
        return { rows: [], rowCount: 0 }
      }),
      release: vi.fn(),
    }
    const pool = { connect: vi.fn(async () => client), query: client.query } as unknown as Pool
    const service = new ConversationArchiveService({ ...context, pool })
    await expect(service.settle(archiveId)).resolves.not.toBeNull()
    expect(calls.some(([text]) => text.includes('DELETE FROM harness.conversation_sessions'))).toBe(true)
    const commandUpdate = calls.find(([text]) => text.includes('UPDATE harness.conversation_archive_commands'))
    expect(commandUpdate?.[0]).toContain("WHEN action='purge' AND $3::boolean THEN 'applied'")
    expect(commandUpdate?.[1]?.[2]).toBe(true)
    const recordUpdate = calls.find(([text]) => text.includes("SET sync_state='synced'"))
    expect(recordUpdate).toBeDefined()
  })

  it('settles a pending restore as unconfirmed instead of deleting data', async () => {
    const calls: Array<[string, unknown[] | undefined]> = []
    const client = {
      query: vi.fn(async (text: string, values?: unknown[]) => {
        if (text.startsWith('SELECT i.runtime_id')) return { rows: [{ runtime_id: runtimeUUID }], rowCount: 1 }
        calls.push([text, values])
        if (text.includes('SELECT state,sync_revision::text,sync_state FROM') && text.includes('conversation_archive_records')) {
          return { rows: [{ state: 'archived', sync_revision: '5', sync_state: 'pending' }], rowCount: 1 }
        }
        if (text.includes("FROM harness.conversation_archive_commands") && text.includes("status='pending'")) {
          return { rows: [{ id: 'command-1', action: 'restore' }], rowCount: 1 }
        }
        if (text.includes('SELECT a.archive_id,a.root_session_id,')) return { rows: [archiveRow], rowCount: 1 }
        if (text.includes('INSERT INTO harness.conversation_archive_records')) return { rows: [{ archive_id: archiveId }], rowCount: 1 }
        if (text.includes('INSERT INTO harness.conversation_archive_search')) return { rows: [], rowCount: (values?.[3] as string[] | undefined)?.length ?? 0 }
        return { rows: [], rowCount: 0 }
      }),
      release: vi.fn(),
    }
    const pool = { connect: vi.fn(async () => client), query: client.query } as unknown as Pool
    const service = new ConversationArchiveService({ ...context, pool })
    await expect(service.settle(archiveId)).resolves.not.toBeNull()
    expect(calls.some(([text]) => text.includes('DELETE FROM harness.conversation_sessions'))).toBe(false)
    const recordUpdate = calls.find(([text]) => text.includes("sync_state=CASE WHEN state='purged'"))
    expect(recordUpdate).toBeDefined()
  })

  it('returns null when settling a record that does not exist', async () => {
    const client = {
      query: vi.fn(async (_text: string) => ({ rows: [], rowCount: 0 })),
      release: vi.fn(),
    }
    const pool = { connect: vi.fn(async () => client), query: client.query } as unknown as Pool
    const service = new ConversationArchiveService({ ...context, pool })
    await expect(service.settle(missingArchiveId)).resolves.toBeNull()
    expect(client.query.mock.calls.some(([text]) => String(text).includes('conversation_archive_commands'))).toBe(false)
  })

  it('re-queues a purge command when a purged root is announced again', async () => {
    const calls: Array<[string, unknown[] | undefined]> = []
    const client = {
      query: vi.fn(async (text: string, values?: unknown[]) => {
        if (text.startsWith('SELECT i.runtime_id')) return { rows: [{ runtime_id: runtimeUUID }], rowCount: 1 }
        calls.push([text, values])
        if (text.includes('SELECT archive_id,state,sync_revision')) {
          return { rows: [{ archive_id: archiveId, state: 'purged', runtime_kind: 'user', runtime_public_id: '2', runtime_id: runtimeUUID, sync_revision: '7' }], rowCount: 1 }
        }
        if (text.includes('INSERT INTO harness.conversation_archive_records')) return { rows: [{ archive_id: archiveId }], rowCount: 1 }
        if (text.includes('INSERT INTO harness.conversation_archive_search')) return { rows: [], rowCount: (values?.[3] as string[] | undefined)?.length ?? 0 }
        return { rows: [], rowCount: 0 }
      }),
      release: vi.fn(),
    }
    const pool = Object.assign(new Pool(), { connect: vi.fn(async () => client), query: client.query })
    const service = new ConversationArchiveService({ ...context, pool })
    await service.syncSnapshot({ rootSessionId: 'session-1', runtime: { kind: 'user', id: 2 }, syncRevision: 8 })
    const insert = calls.find(([text]) => text.includes('INSERT INTO harness.conversation_archive_commands'))
    expect(insert?.[0]).toContain("'purge'")
    expect(insert?.[0]).toContain("status='pending'")
    expect(insert?.[1]).toEqual(['org-1', archiveId, 7])
    expect(calls.some(([text]) => text.includes('INSERT INTO harness.conversation_archive_records'))).toBe(false)
  })

  it('checks the transaction during both long attachment reads and stops if the connection fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-archive-progress-'))
    temporaryRoots.push(root)
    const file = join(root, 'owned.bin'), content = Buffer.alloc(200_000, 3)
    await writeFile(file, content)
    const row = { id: 'file', archive_id: archiveId, local_path: file, attempts: 1,
      expected_sha256: createHash('sha256').update(content).digest('hex'), expected_bytes: String(content.length) }
    let checks = 0, fail = true
    const client = {
      query: vi.fn(async (text: string) => {
        if (text.startsWith('SELECT id::text,archive_id,local_path')) return { rows: [row] }
        if (text === 'SELECT 1') {
          checks++
          if (fail) throw new Error('lost cleanup transaction')
        }
        return { rows: [] }
      }),
      release: vi.fn(),
    }
    const pool = Object.assign(new Pool(), { connect: vi.fn(async () => client) })
    const service = new ConversationArchiveService({ ...context, pool }, 30, undefined, false, undefined, undefined, new ArchiveFileStaging(root))
    let elapsed = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed += 60_000)
    try {
      expect(await service.cleanupDue()).toBe(0)
      expect(checks).toBe(1)
      expect((await stat(file)).size).toBe(content.length)
      fail = false
      expect(await service.cleanupDue()).toBe(1)
      expect(checks).toBeGreaterThan(2)
      await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      clock.mockRestore()
    }
  })

  it('does not recursively remove a directory recorded as a content path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-archive-purge-'))
    temporaryRoots.push(root)
    const file = join(root, 'owned.bin')
    const directory = join(root, 'not-a-file')
    const content = 'content'
    const evidence = { expected_sha256: createHash('sha256').update(content).digest('hex'), expected_bytes: String(Buffer.byteLength(content)) }
    await writeFile(file, content)
    await mkdir(directory)
    const child = join(directory, 'kept.bin')
    await writeFile(child, 'keep')
    const client = {
      query: vi.fn(async (text: string) => {
        if (text.startsWith('SELECT i.runtime_id')) return { rows: [{ runtime_id: runtimeUUID }], rowCount: 1 }
        if (text.includes('SELECT state,sync_revision')) return { rows: [{ state: 'archived', sync_revision: '0', sync_state: 'synced' }], rowCount: 1 }
        if (text.includes('FOR UPDATE OF a')) return { rows: [{ archive_id: archiveId }], rowCount: 1 }
        if (text.includes('archive_id,desired_revision::text,status,action')) {
          return { rows: [{ archive_id: archiveId, desired_revision: '1', status: 'pending', action: 'purge' }], rowCount: 1 }
        }
        if (text.includes('SELECT id::text,archive_id,local_path,attempts')) return {
          rows: [{ id: 'file-cleanup', archive_id: archiveId, local_path: file, attempts: 1, ...evidence },
            { id: 'directory-cleanup', archive_id: archiveId, local_path: directory, attempts: 1, ...evidence }], rowCount: 2,
        }
        if (text.includes('SELECT DISTINCT f.local_path')) return { rows: [{ local_path: file }, { local_path: directory }], rowCount: 2 }
        return { rows: [], rowCount: 0 }
      }),
      release: vi.fn(),
    }
    const pool = Object.assign(new Pool(), { connect: vi.fn(async () => client), query: client.query })
    const service = new ConversationArchiveService({ ...context, pool }, 30, undefined, false, undefined, undefined, new ArchiveFileStaging(root))
    await expect(service.purge(archiveId)).resolves.toBe(true)
    await expect(stat(file)).resolves.toBeDefined()
    await expect(service.acknowledgeCommand('command', 1)).resolves.toBe(true)
    await expect(service.cleanupDue()).resolves.toBe(1)
    await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(child)).resolves.toBeDefined()
  })

  it('does not unlink a path that another content record still references', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-archive-shared-'))
    temporaryRoots.push(root)
    const file = join(root, 'shared.bin')
    await writeFile(file, 'content')
    const client = {
      query: vi.fn(async (text: string) => {
        if (text.startsWith('SELECT i.runtime_id')) return { rows: [{ runtime_id: runtimeUUID }], rowCount: 1 }
        if (text.includes('SELECT state,sync_revision')) return { rows: [{ state: 'archived', sync_revision: '0' }], rowCount: 1 }
        if (text.includes('SELECT DISTINCT f.local_path')) return { rows: [{ local_path: file }], rowCount: 1 }
        if (text.includes('SELECT local_path')) return { rows: [{ local_path: file }], rowCount: 1 }
        return { rows: [], rowCount: 0 }
      }),
      release: vi.fn(),
    }
    const pool = Object.assign(new Pool(), { connect: vi.fn(async () => client), query: client.query })
    const service = new ConversationArchiveService({ ...context, pool })
    await expect(service.purge(archiveId)).resolves.toBe(true)
    await expect(stat(file)).resolves.toBeDefined()
  })

  it('keeps a failed cleanup task leased for retry instead of deleting an unsafe directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-archive-retry-'))
    temporaryRoots.push(root)
    const client = {
      query: vi.fn(async (text: string) => {
        if (text.startsWith('SELECT i.runtime_id')) return { rows: [{ runtime_id: runtimeUUID }], rowCount: 1 }
        if (text.includes('SELECT id::text,archive_id,local_path,attempts')) {
          return { rows: [{
            id: '00000000-0000-4000-8000-000000000001', archive_id: archiveId, local_path: root, attempts: 0,
            expected_sha256: createHash('sha256').digest('hex'), expected_bytes: '0',
          }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }),
      release: vi.fn(),
    }
    const pool = Object.assign(new Pool(), { connect: vi.fn(async () => client), query: client.query })
    const service = new ConversationArchiveService({ ...context, pool }, 30, undefined, false, undefined, undefined, new ArchiveFileStaging(root))
    await expect(service.cleanupDue()).resolves.toBe(0)
    expect(client.query.mock.calls.some(([text]) => text.includes('next_attempt_at=now()+'))).toBe(true)
    await expect(stat(root)).resolves.toBeDefined()
  })
})
