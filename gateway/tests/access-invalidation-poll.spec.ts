/** Adaptive LISTEN-healthy reconciliation cadence for PostgresAccessMonitor without requiring live PostgreSQL. */
import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { PostgresAccessMonitor } from '../src/access-invalidation.ts'

class FakeListenerClient extends EventEmitter {
  revision = '1'
  revisionReads = 0
  released = false
  outboxRows: Array<{ revision: string; subjects: unknown[] }> = [
    { revision: '2', subjects: [{ userId: 10 }] },
    { revision: '3', subjects: [{ userId: 11 }] },
  ]

  async query(sql: string) {
    if (sql.includes('access_revision')) {
      this.revisionReads += 1
      return {
        rows: [{ access_revision: this.revision, access_applied_revision: this.revision, node_status: 'active' as const }],
        rowCount: 1,
      }
    }
    if (sql.includes('harness.outbox')) {
      return {
        rows: this.outboxRows,
        rowCount: this.outboxRows.length,
      }
    }
    return { rows: [], rowCount: 1 }
  }

  release(): void {
    this.released = true
  }
}

afterEach(() => { vi.useRealTimers() })

it('keeps delivering project question notifications when another subscriber fails', async () => {
  const client = new FakeListenerClient()
  const monitor = new PostgresAccessMonitor({
    pool: { connect: async () => client } as never,
    organizationId: 'org-1', organizationSlug: 'org', nodeName: 'node-1', nodeId: 'node-1',
  }, 1_000)
  const address = { organizationId: 'org-1', projectId: 2, runtimeId: 'runtime' as never, generation: 3 }
  const received = vi.fn()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    await monitor.synchronize()
    monitor.subscribeProjectQuestions(address, () => { throw new Error('subscriber failed') })
    monitor.subscribeProjectQuestions(address, received)
    client.emit('notification', { channel: 'harness_project_questions', payload: '["org-1",2,"runtime"]@3' })
    expect(received).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledOnce()
  } finally {
    warn.mockRestore()
    await monitor.close()
  }
})

it('fences cached revisions while control readiness can observe a pending revocation', async () => {
  const client = new FakeListenerClient()
  const pool = { connect: async () => client }
  const monitor = new PostgresAccessMonitor(
    { pool: pool as never, organizationId: 'org-1', organizationSlug: 'org', nodeName: 'node-1', nodeId: 'node-1' },
    1_000,
  )
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const cleanup = new Promise<void>(resolve => { release = resolve })
  monitor.subscribe(async () => { enter(); await cleanup })
  try {
    await monitor.synchronize()
    client.revision = '3'
    const synchronize = monitor.synchronize()
    await entered
    await expect(monitor.checkControlReadiness()).resolves.toBeUndefined()
    expect(monitor.currentRevision()).toBeUndefined()
    expect(monitor.matchesRevision(1n)).toBe(false)
    const recheck = monitor.synchronizeTo(1n)
    release()
    await synchronize
    await expect(recheck).resolves.toBe(false)
    expect(monitor.currentRevision()).toBe(3n)
  } finally {
    release()
    await monitor.close()
  }
})

it('backs off periodic polling to healthyPollMs while LISTEN is healthy and wakes immediately on NOTIFY or disconnect', async () => {
  vi.useFakeTimers()
  const clients: FakeListenerClient[] = []
  const pool = {
    connect: async () => {
      const client = new FakeListenerClient()
      clients.push(client)
      return client
    },
  }
  const monitor = new PostgresAccessMonitor(
    { pool: pool as never, organizationId: 'org-1', organizationSlug: 'org', nodeName: 'node-1', nodeId: 'node-1' },
    1_000,
    pool as never,
    10_000,
  )
  monitor.subscribe(() => {})
  try {
    await monitor.synchronize()
    const client = clients[0]!
    expect(monitor.available).toBe(true)
    expect(client.revisionReads).toBe(1)

    // Five 1s ticks inside the 10s healthyPollMs window trigger zero extra DB reads.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(client.revisionReads).toBe(1)

    // Reaching healthyPollMs triggers one reconciliation read.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(client.revisionReads).toBe(2)

    // A PostgreSQL NOTIFY wakes immediately inside the healthyPollMs window.
    client.emit('notification', { channel: 'harness_access_invalidation', payload: 'org-1' })
    await vi.advanceTimersByTimeAsync(0)
    expect(client.revisionReads).toBe(3)

    // Disconnect immediately drops availability and resumes fast 1s polling.
    client.emit('end')
    expect(monitor.available).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(clients).toHaveLength(2)
    expect(clients[1]!.revisionReads).toBe(1)
    expect(monitor.available).toBe(true)
  } finally {
    await monitor.close()
  }
})

it('skips tunnel synchronize in ensureAtLeast when LISTEN cursor is already caught up and catches up when behind', async () => {
  const clients: FakeListenerClient[] = []
  let sharedRevision = '1'
  const pool = {
    connect: async () => {
      const client = new FakeListenerClient()
      client.revision = sharedRevision
      clients.push(client)
      return client
    },
  }
  const monitor = new PostgresAccessMonitor(
    { pool: pool as never, organizationId: 'org-1', organizationSlug: 'org', nodeName: 'node-1', nodeId: 'node-1' },
    1_000,
    pool as never,
    10_000,
  )
  monitor.subscribe(() => {})
  try {
    expect(monitor.currentRevision()).toBeUndefined()
    await monitor.synchronize()
    const client = clients[0]!
    expect(monitor.currentRevision()).toBe(1n)
    expect(client.revisionReads).toBe(1)

    // Already at revision 1 -> zero database queries.
    expect(await monitor.ensureAtLeast(1n)).toBe(true)
    expect(client.revisionReads).toBe(1)

    // Ahead of current cursor -> triggers synchronize to catch up.
    sharedRevision = '3'
    client.revision = sharedRevision
    expect(await monitor.ensureAtLeast(2n)).toBe(true)
    expect(monitor.currentRevision()).toBe(3n)
    expect(client.revisionReads).toBe(2)

    // Disconnect drops currentRevision and forces reconnect synchronize.
    client.emit('end')
    expect(monitor.currentRevision()).toBeUndefined()
    expect(await monitor.ensureAtLeast(1n)).toBe(true)
    expect(clients).toHaveLength(2)
  } finally {
    await monitor.close()
  }
})

it('recovers reconnects after a failed disconnect cancellation without permanently latching the rejection', async () => {
  const clients: FakeListenerClient[] = []
  const pool = {
    connect: async () => {
      const client = new FakeListenerClient()
      clients.push(client)
      return client
    },
  }
  const monitor = new PostgresAccessMonitor(
    { pool: pool as never, organizationId: 'org-1', organizationSlug: 'org', nodeName: 'node-1', nodeId: 'node-1' },
    1_000,
    pool as never,
    10_000,
  )
  let failRemaining = 1
  let cancelCalls = 0
  monitor.subscribe(async () => {
    cancelCalls += 1
    if (failRemaining > 0) {
      failRemaining -= 1
      throw new Error('transient cleanup error')
    }
  })
  try {
    await monitor.synchronize()
    expect(monitor.available).toBe(true)

    // First disconnect fails cancellation — monitor drops availability and reports the error.
    clients[0]!.emit('end')
    await new Promise(resolve => setImmediate(resolve))
    expect(monitor.available).toBe(false)
    expect(cancelCalls).toBe(1)

    // Subsequent synchronize retries cancellation instead of latching the stale rejection.
    await expect(monitor.synchronize()).resolves.toBeUndefined()
    expect(cancelCalls).toBe(2)
    expect(monitor.available).toBe(true)
    expect(clients).toHaveLength(2)

    // If a retry during synchronize also fails, later retries still recover once the listener stops throwing.
    failRemaining = 2
    clients[1]!.emit('end')
    await new Promise(resolve => setImmediate(resolve))
    expect(cancelCalls).toBe(3)
    await expect(monitor.synchronize()).rejects.toThrow('transient cleanup error')
    await new Promise(resolve => setImmediate(resolve))
    expect(cancelCalls).toBeGreaterThanOrEqual(4)
    await expect(monitor.synchronize()).resolves.toBeUndefined()
    expect(monitor.available).toBe(true)
    expect(clients).toHaveLength(3)
  } finally {
    await expect(monitor.close()).resolves.toBeUndefined()
  }
})

it('coalesces node-scoped subjects subsumed by an org-wide subject while preserving stronger or standalone node subjects', async () => {
  const nodeA = '00000000-0000-4000-8000-00000000000a'
  const nodeB = '00000000-0000-4000-8000-00000000000b'
  const client = new FakeListenerClient()
  const pool = { connect: async () => client }
  const monitor = new PostgresAccessMonitor(
    { pool: pool as never, organizationId: 'org-1', organizationSlug: 'org', nodeName: 'node-a', nodeId: nodeA },
    1_000,
  )
  const received: unknown[] = []
  monitor.subscribe(subject => { received.push(subject) })
  try {
    await monitor.synchronize()
    client.revision = '5'
    client.outboxRows = [
      // Org-wide user restart subsumes both node-scoped restart and non-restart entries for user 1.
      { revision: '2', subjects: [{ userId: 1, restartRuntime: true }, { userId: 1, nodeId: nodeA, restartRuntime: true }, { userId: 1, nodeId: nodeB }] },
      // Org-wide non-restart for user 2 subsumes non-restart nodeB, but preserves nodeA restartRuntime: true.
      { revision: '3', subjects: [{ userId: 2 }, { userId: 2, nodeId: nodeB }, { userId: 2, nodeId: nodeA, restartRuntime: true }] },
      // Standalone node subjects for user 3 (no org-wide entry) are both preserved.
      { revision: '4', subjects: [{ userId: 3, nodeId: nodeA, restartRuntime: true }, { userId: 3, nodeId: nodeB, restartRuntime: true }] },
      // Org-wide empty subject subsumes node-only subject.
      { revision: '5', subjects: [{}, { nodeId: nodeA }] },
    ]
    await monitor.synchronize()
    expect(received).toEqual([
      { userId: 1, restartRuntime: true },
      { userId: 2 },
      { userId: 2, nodeId: nodeA, restartRuntime: true },
      { userId: 3, nodeId: nodeA, restartRuntime: true },
      { userId: 3, nodeId: nodeB, restartRuntime: true },
      {},
    ])
  } finally {
    await monitor.close()
  }
})

it('surfaces a single listener failure directly when org-wide and node-scoped user invalidations coalesce', async () => {
  const nodeA = '00000000-0000-4000-8000-00000000000a'
  const nodeB = '00000000-0000-4000-8000-00000000000b'
  const client = new FakeListenerClient()
  const pool = { connect: async () => client }
  const monitor = new PostgresAccessMonitor(
    { pool: pool as never, organizationId: 'org-1', organizationSlug: 'org', nodeName: 'node-a', nodeId: nodeA },
    1_000,
  )
  let calls = 0
  monitor.subscribe(async (subject) => {
    if (subject.restartRuntime !== true) return
    calls += 1
    throw new Error('Runtime user:1 termination cannot be confirmed')
  })
  try {
    await monitor.synchronize()
    client.revision = '2'
    client.outboxRows = [
      {
        revision: '2',
        subjects: [
          { userId: 1, restartRuntime: true },
          { userId: 1, nodeId: nodeA, restartRuntime: true },
          { userId: 1, nodeId: nodeB, restartRuntime: true },
        ],
      },
    ]
    await expect(monitor.synchronize()).rejects.toThrow('Runtime user:1 termination cannot be confirmed')
    expect(calls).toBe(1)
  } finally {
    await monitor.close()
  }
})
