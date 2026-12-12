/** Shared desktop history fixture for SQLite and PostgreSQL. */
import { randomUUID } from 'node:crypto'
import { expect } from 'vitest'
import type { DesktopCoordinatorRepository } from '../src/desktop-coordinator.ts'

/**
 * Check current work and the oldest retrievable records across page changes.
 * @param repository - initialized storage for an isolated resource.
 */
export async function checkDesktopHistory(repository: DesktopCoordinatorRepository): Promise<void> {
  const desktop = randomUUID()
  const resourceKey = `fixture/${desktop}`
  await repository.transact(resourceKey, async tx => {
    await tx.upsertResource({ resourceKey, node: 'fixture', desktop, fencingSeq: 102, queueSeq: 202,
      state: 'available', stateNote: null, updatedAt: 1 })
    const holder = { resourceKey, holderKey: 'viewer', holderJson: '{}' }
    for (let fencing = 1; fencing <= 102; fencing++) {
      const held = fencing === 102
      await tx.insertGrant({ ...holder, grantId: randomUUID(), fencing, requestId: String(fencing), state: held ? 'held' : 'released',
        acquiredAt: 1, heartbeatAt: 1, stoppingAt: null, releasedAt: held ? null : 1, reason: null })
    }
    for (let position = 1; position <= 202; position++) {
      const queued = position === 202
      await tx.insertQueueEntry({ ...holder, queueId: randomUUID(), position, requestId: String(position), state: queued ? 'queued' : 'expired',
        queuedAt: 1, settledAt: queued ? null : 1, grantId: null })
    }
  })
  const latest = await repository.snapshot(resourceKey)
  expect(latest.grants).toHaveLength(101)
  expect(latest.queue).toHaveLength(101)
  expect(latest.older).toEqual({ beforeFencing: 2, beforePosition: 102 })
  const earlier = await repository.snapshot(resourceKey, latest.older)
  expect(earlier.grants.map(item => item.fencing)).toEqual([1, 102])
  expect(earlier.older).toEqual({ beforeFencing: 0, beforePosition: 2 })
  const oldest = await repository.snapshot(resourceKey, earlier.older)
  expect(oldest.grants.map(item => item.fencing)).toEqual([102])
  expect(oldest.queue.map(item => item.position)).toEqual([1, 202])
  expect(oldest.older).toBeUndefined()
  const pages = [oldest, earlier, latest]
  expect(pages.flatMap(page => page.queue.filter(row => row.state === 'expired').map(row => row.position)))
    .toEqual(Array.from({ length: 201 }, (_, i) => i + 1))
}
