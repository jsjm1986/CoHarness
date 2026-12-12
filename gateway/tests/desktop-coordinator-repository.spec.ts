/** Desktop detail reads across a simulated handoff between two holders. */
import { Pool } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { PostgresDesktopCoordinatorRepository } from '../src/postgres/desktop-coordinator-repository.ts'

function fixture(grantFailure?: Error, rollbackFailure?: Error) {
  let promoted = false
  let snapshot: boolean | undefined
  const release = vi.fn<(error?: Error) => void>()
  const key = 'org/node/seat'
  const query = vi.fn<(sql: string, values?: string[]) => Promise<{ rows: unknown[] }>>(async (sql, values) => {
    if (sql === 'ROLLBACK' && rollbackFailure !== undefined) throw rollbackFailure
    if (sql === 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY') snapshot = promoted
    if (!sql.startsWith('SELECT')) return { rows: [] }
    expect(values).toEqual(sql.includes('harness.desktop_resources') ? [key] : [key, null, 101])
    const current = snapshot ?? promoted
    if (sql.includes('harness.desktop_resources')) {
      // A separate writer acknowledges the stop and promotes the first waiter.
      promoted = true
      return { rows: [{ resource_key: key, node: 'node', desktop: 'seat', fencing_seq: current ? '2' : '1',
        queue_seq: '1', state: current ? 'available' : 'unavailable', state_note: null, updated_at: '1' }] }
    }
    if (sql.includes('harness.desktop_grants')) {
      if (grantFailure !== undefined) throw grantFailure
      return { rows: [{ resource_key: key, grant_id: current ? 'next' : 'first', fencing: current ? '2' : '1',
        holder_key: current ? 'b' : 'a', holder_json: '{}', request_id: current ? '2' : '1',
        state: current ? 'held' : 'stopping', reason: null, acquired_at: '1', heartbeat_at: '1',
        stopping_at: current ? null : '2', released_at: null }] }
    }
    if (sql.includes('harness.desktop_queue')) return { rows: [{ resource_key: key, queue_id: 'waiter', position: '1',
      holder_key: 'b', holder_json: '{}', request_id: '2', state: current ? 'promoted' : 'queued', queued_at: '1',
      settled_at: current ? '2' : null, grant_id: current ? 'next' : null }] }
    throw new Error('Unexpected desktop query')
  })
  const connect = vi.fn<() => Promise<{ query: typeof query; release: typeof release }>>(async () => ({ query, release }))
  const pool = Object.assign(new Pool(), { query, connect })
  const repository = new PostgresDesktopCoordinatorRepository({
    pool, organizationId: 'org', organizationSlug: 'org', nodeId: 'node', nodeName: 'node',
  })
  return { repository, connect, query, release }
}

describe('PostgreSQL desktop detail', () => {
  it('reads the resource, grant and queue from one version even when a handoff commits during the read', async () => {
    const { repository, connect, query, release } = fixture()
    await expect(repository.snapshot('node/seat')).resolves.toMatchObject({
      resource: { resourceKey: 'node/seat', state: 'unavailable', fencingSeq: 1 },
      grants: [{ resourceKey: 'node/seat', grantId: 'first', state: 'stopping', fencing: 1 }],
      queue: [{ resourceKey: 'node/seat', queueId: 'waiter', state: 'queued', grantId: null }],
    })
    expect(connect).toHaveBeenCalledOnce()
    expect(query.mock.calls.map(([sql]) => sql)).toEqual([
      'BEGIN', 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
      expect.stringContaining('harness.desktop_resources'), expect.stringContaining('ORDER BY fencing DESC LIMIT $3'),
      expect.stringContaining('ORDER BY position'), 'COMMIT',
    ])
    expect(release).toHaveBeenCalledExactlyOnceWith()
  })

  it('rolls back and releases the reader if the grant list is unavailable', async () => {
    const failure = new Error('grant list unavailable')
    const { repository, query, release } = fixture(failure)
    await expect(repository.snapshot('node/seat')).rejects.toBe(failure)
    expect(query).toHaveBeenLastCalledWith('ROLLBACK')
    expect(release).toHaveBeenCalledExactlyOnceWith()
  })

  it('discards the reader on a failed rollback while surfacing the original read error', async () => {
    const failure = new Error('grant list unavailable'), rollback = new Error('connection closed')
    const { repository, release } = fixture(failure, rollback)
    await expect(repository.snapshot('node/seat')).rejects.toBe(failure)
    expect(release).toHaveBeenCalledExactlyOnceWith(rollback)
  })
})
