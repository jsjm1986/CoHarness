import { describe, expect, it, onTestFinished, vi } from 'vitest'
import Database from 'better-sqlite3'
import {
  DEFAULT_DESKTOP_COORDINATOR_CONFIG,
  DesktopCoordinator,
  DesktopCoordinationError,
  SqliteDesktopCoordinatorRepository,
  desktopResourceKey,
} from '../src/desktop-coordinator.ts'
import type { GatewayPrincipalClaims } from '../src/principal.ts'
import { RuntimeAssignmentMissingError, type RuntimeTarget } from '../src/instances.ts'
import type { RuntimeId } from '../src/runtime-catalog.ts'
import { checkDesktopHistory } from './desktop-history.ts'

function claims(over: Partial<{
  runtimeKind: 'user' | 'project'
  runtimeId: number
  generation: number
  userId: number
  projectScope: number
}> = {}): GatewayPrincipalClaims {
  return {
    version: 1,
    issuer: 'harness-gateway',
    audience: 'dsh-runtime',
    organization: 'org',
    user: { id: over.userId ?? 7, username: 'u7', displayName: 'U7', role: 'user' },
    scope: over.projectScope === undefined ? { kind: 'personal' } : { kind: 'project', projectId: over.projectScope, projectName: 'p', mode: 'rw' },
    runtime: { kind: over.runtimeKind ?? 'user', id: over.runtimeId ?? 7, generation: over.generation ?? 1 },
    issuedAt: 0,
    expiresAt: 0,
    nonce: 'n',
  }
}

function harness(options: {
  now?: () => number
  generations?: Record<string, number>
  generationOf?: (target: RuntimeTarget) => Promise<number>
} = {}) {
  const db = new Database(':memory:')
  const repo = new SqliteDesktopCoordinatorRepository(db)
  const generations = {
    generationOf: options.generationOf ?? (async (target: RuntimeTarget) =>
      options.generations?.[`${target.kind}:${String(target.id)}`] ?? 1),
  }
  let now = 1_000_000
  const coordinator = new DesktopCoordinator(repo, generations, {
    grantTtlMs: 1_000,
    stoppingTtlMs: 2_000,
    queueTtlMs: 5_000,
    queueCapacity: 2, idleTtlMs: 1_800_000,
  }, undefined, options.now ?? (() => now))
  return { db, repo, coordinator, advance: (ms: number) => { now += ms } }
}

const desktop = { node: 'node-a', desktop: 'seat-1' }

describe('DesktopCoordinator', () => {
  it('pages settled desktop history and retains active work', async () => {
    const { db, repo } = harness()
    onTestFinished(() => { db.close() })
    await repo.initialize()
    await checkDesktopHistory(repo)
  })

  it('separates same-owner Runtime holders while retaining one physical lock per computer and desktop', async () => {
    const { coordinator, db } = harness()
    onTestFinished(() => { db.close() })
    await coordinator.initialize()
    const owner = claims(), first = { ...owner, runtime: { ...owner.runtime, runtimeId: '76c5b3ae-f5ca-4134-ae05-93b1ed362f32' as RuntimeId } }
    const sibling = { ...owner, runtime: { ...owner.runtime, runtimeId: '6c3867c3-b44c-4c8a-b28d-f35f84bb8254' as RuntimeId } }
    const held = await coordinator.acquire(first, { ...desktop, requestId: 'same-request', runId: 'same-session' })
    expect(held.status).toBe('granted')
    if (held.status !== 'granted') throw new Error('Expected the physical desktop lease')
    expect((await coordinator.acquire(sibling, { ...desktop, requestId: 'same-request', runId: 'same-session' })).status).toBe('queued')
    expect((await coordinator.acquire(sibling, { ...desktop, node: 'node-b', requestId: 'same-request', runId: 'same-session' })).status).toBe('granted')
    await expect(coordinator.release(sibling, held.grantId, 'same-session')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(coordinator.confirmStopped(sibling, held.grantId, 'same-session')).rejects.toMatchObject({ code: 'forbidden' })
    expect(await coordinator.heartbeat(first, held.grantId, 'same-session')).toBe('held')
  })

  it('isolates grant retries, queue cancellation and lease operations by the exact driving Session', async () => {
    const { coordinator, db } = harness()
    onTestFinished(() => { db.close() })
    await coordinator.initialize()
    const c = claims(), resource = { node: 'node-a', desktop: 'seat-1' }
    const first = await coordinator.acquire(c, { ...resource, requestId: 'same-request', runId: 'session-a' })
    expect(first.status).toBe('granted')
    if (first.status !== 'granted') throw new Error('missing desktop grant')
    const second = await coordinator.acquire(c, { ...resource, requestId: 'same-request', runId: 'session-b' })
    expect(second.status).toBe('queued')
    expect(await coordinator.status(c, { ...resource, requestId: 'same-request' })).toEqual({ status: 'unknown' })
    expect(await coordinator.heartbeat(c, first.grantId, 'session-b')).toBe('lost')
    await expect(coordinator.release(c, first.grantId, 'session-b')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(coordinator.confirmStopped(c, first.grantId, 'session-b')).rejects.toMatchObject({ code: 'forbidden' })
    expect(await coordinator.cancel(c, { ...resource, requestId: 'same-request', runId: 'session-a' })).toBe(false)
    expect(await coordinator.heartbeat(c, first.grantId, 'session-a')).toBe('held')
    await coordinator.release(c, first.grantId, 'session-a')
    expect(await coordinator.status(c, { ...resource, requestId: 'same-request', runId: 'session-b' })).toMatchObject({ status: 'granted' })
  })

  it('grants one desktop and serializes a second holder into FIFO order', async () => {
    const { coordinator } = harness()
    await coordinator.initialize()
    const first = await coordinator.acquire(claims({ runtimeId: 7 }), { ...desktop, requestId: 'r1' })
    expect(first.status).toBe('granted')
    const second = await coordinator.acquire(claims({ runtimeKind: 'project', runtimeId: 3, projectScope: 3 }), { ...desktop, requestId: 'r2' })
    expect(second.status).toBe('queued')
    if (second.status === 'queued') expect(second.position).toBe(1)
    const third = await coordinator.acquire(claims({ runtimeId: 9, userId: 9 }), { ...desktop, requestId: 'r3' })
    if (third.status === 'queued') expect(third.position).toBe(2)
  })

  it('is idempotent per (holder, requestId) and shares a grant within one run', async () => {
    const { coordinator } = harness()
    await coordinator.initialize()
    const c = claims({ runtimeId: 7 })
    const first = await coordinator.acquire(c, { ...desktop, requestId: 'r1', runId: 'run-1' })
    expect(first.status).toBe('granted')
    const retry = await coordinator.acquire(c, { ...desktop, requestId: 'r1', runId: 'run-1' })
    expect(retry.status).toBe('held')
    if (first.status === 'granted' && retry.status === 'held') expect(retry.grantId).toBe(first.grantId)
    const sameRun = await coordinator.acquire(c, { ...desktop, requestId: 'r2', runId: 'run-1' })
    expect(sameRun.status).toBe('held')
    const otherRun = await coordinator.acquire(c, { ...desktop, requestId: 'r3', runId: 'run-2' })
    expect(otherRun.status).toBe('queued')
  })

  it('rejects a stale-generation caller', async () => {
    const { coordinator } = harness({ generations: { 'user:7': 5 } })
    await coordinator.initialize()
    await expect(coordinator.acquire(claims({ runtimeId: 7, generation: 4 }), { ...desktop, requestId: 'r1' }))
      .rejects.toMatchObject({ code: 'stale-generation' })
  })

  it('rejects acquisition while the resource is unavailable', async () => {
    const { coordinator, advance } = harness()
    await coordinator.initialize()
    const c = claims({ runtimeId: 7 })
    const grant = await coordinator.acquire(c, { ...desktop, requestId: 'r1' })
    if (grant.status !== 'granted') throw new Error('expected grant')
    advance(1_500)
    await coordinator.sweep()
    advance(2_500)
    await coordinator.sweep()
    await expect(coordinator.acquire(claims({ runtimeId: 9, userId: 9 }), { ...desktop, requestId: 'r9' }))
      .rejects.toMatchObject({ code: 'unavailable' })
  })

  it('caps the queue at the configured capacity', async () => {
    const { coordinator } = harness()
    await coordinator.initialize()
    await coordinator.acquire(claims({ runtimeId: 7 }), { ...desktop, requestId: 'r1' })
    await coordinator.acquire(claims({ runtimeId: 8, userId: 8 }), { ...desktop, requestId: 'r2' })
    await coordinator.acquire(claims({ runtimeId: 9, userId: 9 }), { ...desktop, requestId: 'r3' })
    await expect(coordinator.acquire(claims({ runtimeId: 10, userId: 10 }), { ...desktop, requestId: 'r4' }))
      .rejects.toMatchObject({ code: 'queue-full' })
  })

  it('releases a grant that was promoted after the cancelled request last polled', async () => {
    const { coordinator } = harness()
    await coordinator.initialize()
    const at = (runId: string) => ({ ...desktop, requestId: runId, runId })
    const first = await coordinator.acquire(claims(), at('holder')) as { grantId: string }
    await coordinator.acquire(claims(), at('second'))
    await coordinator.acquire(claims(), at('third'))
    await coordinator.release(claims(), first.grantId, 'holder')
    expect(await coordinator.cancel(claims(), at('second'))).toBe(true)
    expect(await coordinator.status(claims(), at('second'))).toMatchObject({ status: 'released' })
    expect(await coordinator.status(claims(), at('third'))).toMatchObject({ status: 'granted' })
    expect(await coordinator.cancel(claims(), at('second'))).toBe(false)
  })

  it('reports the current place in line after earlier requests leave', async () => {
    const { coordinator } = harness()
    await coordinator.initialize()
    const at = (runId: string) => ({ ...desktop, requestId: runId, runId })
    await coordinator.acquire(claims(), at('holder'))
    expect(await coordinator.acquire(claims(), at('second'))).toMatchObject({ status: 'queued', position: 1 })
    expect(await coordinator.acquire(claims(), at('third'))).toMatchObject({ status: 'queued', position: 2 })
    await coordinator.cancel(claims(), at('second'))
    expect(await coordinator.status(claims(), at('third'))).toMatchObject({ status: 'queued', position: 1 })
    expect(await coordinator.acquire(claims(), at('third'))).toMatchObject({ status: 'queued', position: 1 })
  })

  it('audits who watched a held desktop without accepting another workflow or a released start', async () => {
    const write = vi.fn()
    const { repo } = harness()
    const coordinator = new DesktopCoordinator(repo, { generationOf: async () => 1 }, DEFAULT_DESKTOP_COORDINATOR_CONFIG, { write })
    await coordinator.initialize()
    const grant = await coordinator.acquire(claims(), { ...desktop, requestId: 'r', runId: 'root' }) as { grantId: string }
    write.mockClear()
    await coordinator.recordView(claims(), grant.grantId, { userId: 7, phase: 'start' }, 'root')
    await expect(coordinator.recordView(claims(), grant.grantId, { userId: 7, phase: 'start' }, 'other')).rejects.toMatchObject({ code: 'forbidden' })
    await coordinator.release(claims(), grant.grantId, 'root')
    await expect(coordinator.recordView(claims(), grant.grantId, { userId: 7, phase: 'start' }, 'root')).rejects.toMatchObject({ code: 'forbidden' })
    await coordinator.recordView(claims(), grant.grantId, { userId: 7, phase: 'end', frames: 3 }, 'root')
    expect(write.mock.calls.map(([entry]) => [entry.action, entry.userId, JSON.parse(entry.detail)])).toEqual([
      ['desktop.view.start', 7, { resourceKey: 'node-a/seat-1', grantId: grant.grantId }],
      ['desktop.view.end', 7, { resourceKey: 'node-a/seat-1', grantId: grant.grantId, frames: 3 }],
    ])
  })

  it('cancels a queued request and promotes the next in FIFO order', async () => {
    const { coordinator } = harness()
    await coordinator.initialize()
    const holder = claims({ runtimeId: 7 })
    const first = await coordinator.acquire(holder, { ...desktop, requestId: 'r1' })
    if (first.status !== 'granted') throw new Error('expected grant')
    const waiterA = claims({ runtimeId: 8, userId: 8 })
    const waiterB = claims({ runtimeId: 9, userId: 9 })
    await coordinator.acquire(waiterA, { ...desktop, requestId: 'ra' })
    await coordinator.acquire(waiterB, { ...desktop, requestId: 'rb' })
    expect(await coordinator.cancel(waiterA, { ...desktop, requestId: 'ra' })).toBe(true)
    await coordinator.release(holder, first.grantId)
    const promoted = await coordinator.status(waiterB, { ...desktop, requestId: 'rb' })
    expect(promoted.status).toBe('granted')
  })

  it.each([5_000, 5_001])('checks the queue deadline at %i ms on release before any sweep', async elapsed => {
    const { coordinator, advance, db } = harness()
    onTestFinished(() => { db.close() })
    await coordinator.initialize()
    const holder = claims()
    const first = await coordinator.acquire(holder, { ...desktop, requestId: 'active' })
    if (first.status !== 'granted') throw new Error('expected grant')
    const head = claims({ runtimeId: 8, userId: 8 })
    const next = claims({ runtimeId: 9, userId: 9 })
    const firstRequest = { ...desktop, requestId: 'head' }
    const nextRequest = { ...desktop, requestId: 'next' }
    expect(await coordinator.acquire(head, firstRequest)).toMatchObject({ status: 'queued' })
    advance(4_500)
    await coordinator.heartbeat(holder, first.grantId)
    expect(await coordinator.acquire(next, nextRequest)).toMatchObject({ status: 'queued' })
    advance(elapsed - 4_500)
    await coordinator.release(holder, first.grantId)
    expect(await coordinator.status(head, firstRequest)).toMatchObject({ status: elapsed === 5_000 ? 'granted' : 'expired' })
    expect(await coordinator.status(next, nextRequest)).toMatchObject({ status: elapsed === 5_000 ? 'queued' : 'granted' })
  })

  it.each(['revoked', 'timeout', 'query failure'])('handles a queued Runtime lookup on release: %s', async mode => {
    const runtimeId = '76c5b3ae-f5ca-4134-ae05-93b1ed362f32' as RuntimeId
    let now = 1_000_000
    let promoting = false
    const failure = new Error('generation query failed')
    const { coordinator, db } = harness({
      now: () => now,
      generationOf: async target => {
        if (promoting && target.runtimeId === runtimeId) {
          if (mode === 'revoked') throw new RuntimeAssignmentMissingError(target)
          if (mode === 'query failure') throw failure
          await Promise.resolve()
          now += 1
        }
        return 1
      },
    })
    onTestFinished(() => { db.close() })
    await coordinator.initialize()
    const holder = claims()
    const first = await coordinator.acquire(holder, { ...desktop, requestId: 'active' })
    if (first.status !== 'granted') throw new Error('expected grant')
    const owner = claims({ runtimeId: 8, userId: 8 })
    const head = { ...owner, runtime: { ...owner.runtime, runtimeId } }
    const next = { ...owner, runtime: { ...owner.runtime, runtimeId: '6c3867c3-b44c-4c8a-b28d-f35f84bb8254' as RuntimeId } }
    const firstRequest = { ...desktop, requestId: 'head' }
    const nextRequest = { ...desktop, requestId: 'next' }
    expect(await coordinator.acquire(head, firstRequest)).toMatchObject({ status: 'queued', position: 1 })
    now += 4_500
    await coordinator.heartbeat(holder, first.grantId)
    expect(await coordinator.acquire(next, nextRequest)).toMatchObject({ status: 'queued', position: 2 })
    now += 500
    promoting = true
    const release = coordinator.release(holder, first.grantId)
    if (mode === 'query failure') {
      await expect(release).rejects.toBe(failure)
      expect(await coordinator.status(head, firstRequest)).toMatchObject({ status: 'queued' })
      expect(await coordinator.status(next, nextRequest)).toMatchObject({ status: 'queued' })
      return
    }
    await release
    expect(await coordinator.status(head, firstRequest)).toMatchObject({ status: 'expired' })
    expect(await coordinator.status(next, nextRequest)).toMatchObject({ status: 'granted' })
  })

  it('promotes the FIFO head on release', async () => {
    const { coordinator } = harness()
    await coordinator.initialize()
    const holder = claims({ runtimeId: 7 })
    const first = await coordinator.acquire(holder, { ...desktop, requestId: 'r1' })
    if (first.status !== 'granted') throw new Error('expected grant')
    const waiter = claims({ runtimeKind: 'project', runtimeId: 3, projectScope: 3 })
    await coordinator.acquire(waiter, { ...desktop, requestId: 'r2' })
    await coordinator.release(holder, first.grantId)
    const promoted = await coordinator.status(waiter, { ...desktop, requestId: 'r2' })
    if (promoted.status !== 'granted') throw new Error('expected promotion')
    expect(promoted.fencing).toBe(first.fencing + 1)
  })

  it('drops a stale-generation queue entry at promotion instead of granting', async () => {
    const generations: Record<string, number> = { 'user:7': 1, 'user:8': 1 }
    const { coordinator } = harness({ generations })
    await coordinator.initialize()
    const holder = claims({ runtimeId: 7 })
    const first = await coordinator.acquire(holder, { ...desktop, requestId: 'r1' })
    if (first.status !== 'granted') throw new Error('expected grant')
    const waiter = claims({ runtimeId: 8, userId: 8, generation: 1 })
    await coordinator.acquire(waiter, { ...desktop, requestId: 'r2' })
    generations['user:8'] = 2
    await coordinator.release(holder, first.grantId)
    expect((await coordinator.status(waiter, { ...desktop, requestId: 'r2' })).status).toBe('expired')
    const fresh = await coordinator.acquire(claims({ runtimeId: 9, userId: 9 }), { ...desktop, requestId: 'r9' })
    expect(fresh.status).toBe('granted')
  })

  it('moves heartbeat loss to stopping, then pending-confirm with the resource unavailable', async () => {
    const { coordinator, repo, advance } = harness()
    await coordinator.initialize()
    const c = claims({ runtimeId: 7 })
    const grant = await coordinator.acquire(c, { ...desktop, requestId: 'r1' })
    if (grant.status !== 'granted') throw new Error('expected grant')
    expect(await coordinator.heartbeat(c, grant.grantId)).toBe('held')
    advance(1_500)
    await coordinator.sweep()
    expect((await repo.snapshot(desktopResourceKey(desktop))).grants[0]?.state).toBe('stopping')
    expect(await coordinator.heartbeat(c, grant.grantId)).toBe('stopping')
    advance(2_500)
    await coordinator.sweep()
    const snap = await repo.snapshot(desktopResourceKey(desktop))
    expect(snap.grants[0]?.state).toBe('pending-confirm')
    expect(snap.resource?.state).toBe('unavailable')
  })

  it('releases through confirm-stopped and promotes the queue head', async () => {
    const { coordinator, advance } = harness()
    await coordinator.initialize()
    const c = claims({ runtimeId: 7 })
    const grant = await coordinator.acquire(c, { ...desktop, requestId: 'r1' })
    if (grant.status !== 'granted') throw new Error('expected grant')
    const waiter = claims({ runtimeId: 8, userId: 8 })
    await coordinator.acquire(waiter, { ...desktop, requestId: 'r2' })
    advance(1_500)
    await coordinator.sweep()
    await coordinator.confirmStopped(c, grant.grantId)
    const promoted = await coordinator.status(waiter, { ...desktop, requestId: 'r2' })
    expect(promoted.status).toBe('granted')
  })

  it('keeps the resource blocked until an admin clears an unconfirmable stop', async () => {
    const { coordinator, repo, advance } = harness()
    await coordinator.initialize()
    const c = claims({ runtimeId: 7 })
    const grant = await coordinator.acquire(c, { ...desktop, requestId: 'r1' })
    if (grant.status !== 'granted') throw new Error('expected grant')
    advance(4_000)
    await coordinator.sweep()
    advance(2_500)
    await coordinator.sweep()
    await expect(coordinator.acquire(claims({ runtimeId: 9, userId: 9 }), { ...desktop, requestId: 'r9' }))
      .rejects.toMatchObject({ code: 'unavailable' })
    await coordinator.clearUnavailable(desktop, { userId: 1 })
    expect((await repo.snapshot(desktopResourceKey(desktop))).resource?.state).toBe('available')
    const fresh = await coordinator.acquire(claims({ runtimeId: 9, userId: 9 }), { ...desktop, requestId: 'r9' })
    expect(fresh.status).toBe('granted')
  })

  it('revokes a held grant and waits for confirmation before release', async () => {
    const { coordinator, repo } = harness()
    await coordinator.initialize()
    const c = claims({ runtimeId: 7 })
    const grant = await coordinator.acquire(c, { ...desktop, requestId: 'r1' })
    if (grant.status !== 'granted') throw new Error('expected grant')
    await coordinator.revoke(grant.grantId, { userId: 1 })
    expect(await coordinator.heartbeat(c, grant.grantId)).toBe('stopping')
    expect((await repo.snapshot(desktopResourceKey(desktop))).grants[0]?.reason).toBe('revoked')
    await coordinator.confirmStopped(c, grant.grantId)
    expect((await repo.snapshot(desktopResourceKey(desktop))).grants[0]?.state).toBe('released')
  })

  it('reconciles across a coordinator restart instead of clearing records', async () => {
    const db = new Database(':memory:')
    const repo = new SqliteDesktopCoordinatorRepository(db)
    const generations = { generationOf: async () => 1 }
    let now = 1_000_000
    const first = new DesktopCoordinator(repo, generations, DEFAULT_DESKTOP_COORDINATOR_CONFIG, undefined, () => now)
    await first.initialize()
    const c = claims({ runtimeId: 7 })
    const grant = await first.acquire(c, { ...desktop, requestId: 'r1' })
    if (grant.status !== 'granted') throw new Error('expected grant')
    now += DEFAULT_DESKTOP_COORDINATOR_CONFIG.grantTtlMs + 500
    const restarted = new DesktopCoordinator(repo, generations, DEFAULT_DESKTOP_COORDINATOR_CONFIG, undefined, () => now)
    await restarted.initialize()
    const snap = await repo.snapshot(desktopResourceKey(desktop))
    expect(snap.grants[0]?.state).toBe('stopping')
    const queued = await restarted.acquire(claims({ runtimeId: 8, userId: 8 }), { ...desktop, requestId: 'r2' })
    expect(queued.status).toBe('queued')
    await restarted.confirmStopped(c, grant.grantId)
    expect((await restarted.status(claims({ runtimeId: 8, userId: 8 }), { ...desktop, requestId: 'r2' })).status).toBe('granted')
  })

  it('expires queue entries past the wait TTL', async () => {
    const { coordinator, advance } = harness()
    await coordinator.initialize()
    await coordinator.acquire(claims({ runtimeId: 7 }), { ...desktop, requestId: 'r1' })
    const waiter = claims({ runtimeId: 8, userId: 8 })
    await coordinator.acquire(waiter, { ...desktop, requestId: 'r2' })
    advance(6_000)
    await coordinator.sweep()
    expect((await coordinator.status(waiter, { ...desktop, requestId: 'r2' })).status).toBe('expired')
  })

  it('forbids release and confirm-stopped from a different holder', async () => {
    const { coordinator } = harness()
    await coordinator.initialize()
    const grant = await coordinator.acquire(claims({ runtimeId: 7 }), { ...desktop, requestId: 'r1' })
    if (grant.status !== 'granted') throw new Error('expected grant')
    const other = claims({ runtimeId: 8, userId: 8 })
    await expect(coordinator.release(other, grant.grantId)).rejects.toBeInstanceOf(DesktopCoordinationError)
    await expect(coordinator.confirmStopped(other, grant.grantId)).rejects.toBeInstanceOf(DesktopCoordinationError)
  })

  it('refuses to clear an available resource and keeps its grant and queue intact', async () => {
    const { coordinator } = harness()
    await coordinator.initialize()
    const holder = claims({ runtimeId: 7 })
    const waiter = claims({ runtimeId: 8, userId: 8 })
    const grant = await coordinator.acquire(holder, { ...desktop, requestId: 'r1' })
    if (grant.status !== 'granted') throw new Error('expected grant')
    await coordinator.acquire(waiter, { ...desktop, requestId: 'r2' })
    await expect(coordinator.clearUnavailable(desktop, { userId: 1 }))
      .rejects.toMatchObject({ code: 'conflict' })
    expect(await coordinator.heartbeat(holder, grant.grantId)).toBe('held')
    expect(await coordinator.status(waiter, { ...desktop, requestId: 'r2' })).toMatchObject({ status: 'queued' })
    await expect(coordinator.clearUnavailable({ node: 'node-a', desktop: 'absent' }, { userId: 1 }))
      .rejects.toMatchObject({ code: 'not-found' })
  })

  it('looks up a queued Runtime on the desktop node during a remote administrator clear', async () => {
    const { coordinator, repo, db, advance } = harness()
    onTestFinished(() => { db.close() })
    await coordinator.initialize()
    const user = claims({ userId: 8, runtimeId: 8 })
    const runtimeId = '76c5b3ae-f5ca-4134-ae05-93b1ed362f32' as RuntimeId
    const waiter = { ...user, runtime: { ...user.runtime, runtimeId } }
    const resource = { node: 'node-b', desktop: desktop.desktop }
    const request = { ...resource, requestId: 'waiter' }
    expect(await coordinator.acquire(claims(), { ...resource, requestId: 'holder' })).toMatchObject({ status: 'granted' })
    expect(await coordinator.acquire(waiter, request)).toMatchObject({ status: 'queued' })
    advance(1_500)
    await coordinator.sweep()
    advance(2_500)
    await coordinator.sweep()
    const remote = new DesktopCoordinator(repo, {
      async generationOf(target: RuntimeTarget, node = 'node-a') {
        if (node !== resource.node || target.runtimeId !== runtimeId) throw new RuntimeAssignmentMissingError(target)
        return waiter.runtime.generation
      },
    }, DEFAULT_DESKTOP_COORDINATOR_CONFIG, undefined, () => 1_004_000)
    await remote.clearUnavailable(resource, { userId: 1 })
    expect(await coordinator.status(waiter, request)).toMatchObject({ status: 'granted' })
  })

  it('still clears an unavailable resource and promotes the queue head', async () => {
    const { coordinator, advance } = harness()
    await coordinator.initialize()
    const holder = claims({ runtimeId: 7 })
    const waiter = claims({ runtimeId: 8, userId: 8 })
    const grant = await coordinator.acquire(holder, { ...desktop, requestId: 'r1' })
    if (grant.status !== 'granted') throw new Error('expected grant')
    await coordinator.acquire(waiter, { ...desktop, requestId: 'r2' })
    advance(1_500)
    await coordinator.sweep()
    advance(2_500)
    await coordinator.sweep()
    await coordinator.clearUnavailable(desktop, { userId: 1 })
    expect(await coordinator.status(waiter, { ...desktop, requestId: 'r2' })).toMatchObject({ status: 'granted' })
  })

  it('keeps a still-valid held grant when an expiring queue entry settles in the same sweep', async () => {
    const { coordinator, advance } = harness()
    await coordinator.initialize()
    const holder = claims({ runtimeId: 7 })
    const waiter = claims({ runtimeId: 8, userId: 8 })
    const grant = await coordinator.acquire(holder, { ...desktop, requestId: 'r1' })
    if (grant.status !== 'granted') throw new Error('expected grant')
    await coordinator.acquire(waiter, { ...desktop, requestId: 'r2' })
    // Keep the grant's heartbeat inside its TTL while the queue entry crosses its own.
    advance(4_500)
    await coordinator.heartbeat(holder, grant.grantId)
    advance(501)
    await coordinator.sweep()
    expect(await coordinator.heartbeat(holder, grant.grantId)).toBe('held')
    expect(await coordinator.status(waiter, { ...desktop, requestId: 'r2' })).toMatchObject({ status: 'expired' })
  })
})
