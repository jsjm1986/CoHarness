/** Coordinator failures retain their scope, cancellation and ownership across retries. */
import { randomUUID } from 'node:crypto'
import type { SharedResourceRequest } from '@deepseek-ai/dsh-resource-budget'
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { RESOURCE_BLOCKER_HEADER, RESOURCE_PRESSURE_HEADER, RESOURCE_UNRESERVED_HEADER, sharedReservationSchema } from '@deepseek-ai/dsh-resource-budget/wire'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { GatewayRuntimeRequestInit } from '../src/index.ts'
import GatewayResourceBudget from '../src/resource-budget.ts'

const policy = { sampleMs: 2, staleMs: 1000, cpuTarget: 0.85, eventLoopTargetMs: 100, linuxMemoryReserveRatio: 0.1,
  maxQueued: 16, maxQueuedPerUser: 8, maxQueuedPerProject: 8, maxQueuedBytes: 64 * 1024, maxWaitMs: 1000 }
const model = { kind: 'model', origin: 'infrastructure' } as const
const busy = () => Response.json({ error: 'resource-db-timeout', message: 'private database name' }, { status: 503 })
type Call = { action: string; sequence?: number; requestId?: string; outcome?: string }
async function fixture(handle: (call: Call, body: string) => Response | Promise<Response> | undefined,
  options: { policy?: Partial<typeof policy>; modelTimings?: boolean } = {}) {
  const calls: Call[] = []
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  let nextSequence = 1
  ctx.provide('gatewayRuntime', {
    interactive: () => undefined,
    modelTimings: options.modelTimings ?? false,
    async request(pathname: string, init: GatewayRuntimeRequestInit) {
      const action = pathname.split('/').at(-1)!
      if (typeof init.body !== 'string') throw new Error('Expected a JSON resource request.')
      const call: Call = { ...JSON.parse(init.body) as Omit<Call, 'action'>, action }
      calls.push(call)
      if (action === 'finish') nextSequence = call.sequence! + 1
      const response = handle(call, init.body)
      if (response !== undefined) return response
      switch (action) {
        case 'register': return Response.json({ nextSequence, policy: { ...policy, ...options.policy } })
        case 'request': return Response.json({ state: 'active' })
        case 'statuses': return Response.json([{ state: 'active' }])
        case 'finish': return Response.json({})
        default: throw new Error('Unexpected coordinator route')
      }
    },
  })
  const fiber = await ctx.plugin(GatewayResourceBudget, { requestTimeoutMs: 50, cleanupTimeoutMs: 200 })
  return { provider: ctx.resourceBudget, calls, fiber }
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

it.each([
  ['queue-full', null, 'queue-full'], ['user-queue-full', null, 'user-queue-full'],
  ['project-queue-full', null, 'project-queue-full'], ['queue-bytes', null, 'queue-bytes'],
  ['nested-capacity', 'active', 'nested-capacity'], ['nested-capacity', 'unknown', 'nested-capacity'],
  ['nested-capacity', 'uncertain', 'previous-uncertain'], ['nested-capacity', 'both', 'previous-uncertain'],
  ['authority-unavailable', 'uncertain', 'authority-unavailable'],
] as const)('uses the exact refusal %s with blocker %s and skips only confirmed empty reservations', async (reason, blocker, detailReason) => {
  const { provider, calls } = await fixture(({ action }) => action === 'request'
    ? Response.json({ state: 'refused', reason }, { headers: {
      [RESOURCE_UNRESERVED_HEADER]: '1', ...(blocker === null ? {} : { [RESOURCE_BLOCKER_HEADER]: blocker }),
    } }) : undefined)
  const [outcome] = await Promise.allSettled([provider.acquire(model)])
  expect(outcome).toMatchObject({ status: 'rejected', reason: { reason: 'refused', detailReason, operationId: calls[1]!.requestId } })
  await setImmediate()
  expect(calls.map(c => c.action)).toEqual(reason === 'authority-unavailable' ? ['register', 'request', 'finish'] : ['register', 'request'])
})

it('withdraws a legacy refusal but never sends not-started for an uncertain permit', async () => {
  const { provider, calls } = await fixture(({ action, sequence }) => action === 'request'
    ? Response.json(sequence === 1 ? { state: 'refused', reason: 'nested-capacity' } : { state: 'uncertain' }) : undefined)
  await expect(provider.acquire(model)).rejects.toMatchObject({ detailReason: 'nested-capacity' })
  await expect(provider.acquire(model)).rejects.toMatchObject({ detailReason: 'uncertain', retryable: false })
  expect(calls.filter(c => c.action === 'finish')).toMatchObject([{ sequence: 1, outcome: 'not-started' }])
})

it.each([
  [503, 'resource-database-busy', 'database-busy'], [503, { code: 'DB_CHECKOUT_QUEUE_FULL' }, 'database-busy'],
  [403, 'execution-forbidden', 'authority-unavailable'], [404, 'execution-not-found', 'authority-unavailable'],
  [503, 'unknown', undefined],
] as const)('maps HTTP %s %j without forwarding server text', async (status, error, detailReason) => {
  const { provider } = await fixture(({ action }) => action === 'request'
    ? Response.json({ error, message: 'private host' }, { status }) : undefined)
  const pending = provider.acquire(model)
  await expect(pending).rejects.toMatchObject({ detailReason })
  await expect(pending).rejects.not.toThrow('private')
})

it.each(['network', 'malformed', 'unknown-status', 'oversize'] as const)('contains %s failures and retires one operation', async (mode) => {
  const { provider, calls } = await fixture(({ action }) => {
    if (action !== 'request') return
    if (mode === 'network') throw new TypeError('private connection')
    if (mode === 'malformed') return new Response('private response', { status: 503 })
    if (mode === 'oversize') return new Response('x'.repeat(65537))
    return Response.json({ state: 'refused', reason: 'private', more: true }, { headers: { [RESOURCE_UNRESERVED_HEADER]: '1' } })
  })
  const pending = provider.acquire(model)
  await expect(pending).rejects.toMatchObject({ reason: 'unavailable' })
  await expect(pending).rejects.not.toThrow('private')
  await setImmediate()
  expect(calls.map(c => c.action)).toEqual(['register', 'request', 'finish', 'register'])
})

it('retains the last measured queue pressure when the coordinator closes an expired request', async () => {
  const { provider } = await fixture(({ action }) => {
    if (action === 'request') return Response.json({ state: 'queued' }, { headers: { [RESOURCE_PRESSURE_HEADER]: 'memory' } })
    if (action === 'statuses') return Response.json([{ state: 'closed' }])
  })
  await expect(provider.acquire(model)).rejects.toMatchObject({ reason: 'expired', detailReason: 'host-pressure' })
})

it.each(['request', 'statuses'] as const)('bounds a stalled %s response body and records the failing phase', async (route) => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  const cancelled = vi.fn()
  const { provider, calls } = await fixture(({ action }) => action === route
    ? new Response(new ReadableStream({ cancel: cancelled })) : undefined, { modelTimings: true })
  await expect(provider.acquire(model)).rejects.toMatchObject({ reason: 'unavailable', detailReason: 'timeout', retryable: true })
  await setImmediate()
  expect(cancelled).toHaveBeenCalledOnce()
  expect(calls.find(c => c.action === 'finish')).toMatchObject({ sequence: 1, outcome: 'not-started', requestId: calls[1]!.requestId })
  expect(log).toHaveBeenCalledWith(expect.stringContaining('"phase":"' + (route === 'request' ? 'request' : 'confirmation') + '"'))
  expect(log).toHaveBeenCalledWith(expect.stringContaining('"detailReason":"timeout"'))
})

it('keeps an explicit caller cancellation distinct from a coordinator timeout', async () => {
  const caller = new AbortController()
  const { provider, calls } = await fixture(({ action }) => {
    if (action === 'request') caller.abort(new DOMException('caller timeout', 'TimeoutError'))
  })
  await expect(provider.acquire({ ...model, signal: caller.signal })).rejects.toMatchObject({ reason: 'cancelled', retryable: false })
  await setImmediate()
  expect(calls.at(-1)).toMatchObject({ action: 'finish', outcome: 'not-started' })
})

it.each(['memory', 'event-loop', 'cpu', 'exhausted', 'stale', 'unavailable', 'unknown', 'database'] as const)(
  'uses the last verified observation at queue expiry for %s', async (pressure) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { provider } = await fixture(({ action }) => {
      if (action === 'request') return Response.json({ state: 'queued' })
      if (action === 'statuses') return pressure === 'database' ? busy() : Response.json([{ state: 'queued' }], {
        headers: { [RESOURCE_PRESSURE_HEADER]: pressure },
      })
    }, { policy: { maxWaitMs: 10 } })
    const failed = expect(provider.acquire(model)).rejects.toMatchObject({
      reason: pressure === 'database' ? 'unavailable' : 'expired',
      detailReason: pressure === 'database' ? 'database-busy' : ['memory', 'event-loop', 'cpu'].includes(pressure) ? 'host-pressure' : undefined,
    })
    await vi.advanceTimersByTimeAsync(10)
    await failed
  })

it('denies later grants permanently when the coordinator disputes ownership', async () => {
  const { provider, calls } = await fixture(({ action }) => {
    if (action === 'request') return busy()
    if (action === 'finish') return Response.json({ error: 'resource-owner-mismatch' }, { status: 409 })
  })
  await expect(provider.acquire(model)).rejects.toMatchObject({ detailReason: 'database-busy' })
  await setImmediate()
  await expect(provider.acquire(model)).rejects.toMatchObject({ detailReason: 'accounting-failed', retryable: false })
  expect(calls.map(c => c.action)).toEqual(['register', 'request', 'finish'])
})

it('retries a lost sequence refresh without repeating a completed cancellation', async () => {
  let registrations = 0
  const { provider, calls } = await fixture(({ action, sequence }) => {
    if (action === 'request' && sequence === 1) return busy()
    if (action === 'register' && ++registrations === 2) throw new TypeError('network reset')
  })
  await expect(provider.acquire(model)).rejects.toMatchObject({ detailReason: 'database-busy' })
  await setImmediate()
  await expect(provider.acquire(model)).rejects.toMatchObject({ detailReason: 'accounting-unconfirmed' })
  await expect.poll(() => registrations).toBe(3)
  const next = await provider.acquire(model)
  await next.release()
  expect(calls.filter(c => c.action === 'request').map(c => c.sequence)).toEqual([1, 2])
  expect(calls.filter(c => c.action === 'finish').map(c => c.outcome)).toEqual(['not-started', 'quiescent'])
})

it('stops recovery during disposal and retries a lost cancellation once under shutdown ownership', async () => {
  let failed = false
  const { provider, calls, fiber } = await fixture(({ action }) => {
    if (action === 'request') return busy()
    if (action === 'finish' && !failed) { failed = true; return busy() }
  })
  await expect(provider.acquire(model)).rejects.toMatchObject({ detailReason: 'database-busy' })
  await setImmediate()
  await expect(provider.acquire(model)).rejects.toMatchObject({ detailReason: 'accounting-unconfirmed' })
  await fiber.dispose()
  const finishes = calls.filter(c => c.action === 'finish')
  expect(finishes).toHaveLength(2)
  expect(finishes[1]).toEqual(finishes[0])
})

it('retries an unacknowledged uncertain report and allows only a later exact quiescent release', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  let attempts = 0
  const { provider, calls } = await fixture(({ action }) => action === 'finish' && ++attempts === 1 ? busy() : undefined, { modelTimings: true })
  const lease = await provider.acquire(model)
  await lease.uncertain()
  await expect.poll(() => attempts).toBe(2)
  await lease.release()
  expect(calls.filter(c => c.action === 'finish').map(c => [c.requestId, c.outcome]))
    .toEqual([[lease.operationId, 'uncertain'], [lease.operationId, 'uncertain'], [lease.operationId, 'quiescent']])
  const failed = /model-resource-finish-timing.*"acknowledged":false.*"detailReason":"database-busy"/u
  expect(log).toHaveBeenCalledWith(expect.stringMatching(failed))
})

it('uses the shutdown budget for a lost release after uncertainty was acknowledged', async () => {
  let releases = 0
  const { provider, calls, fiber } = await fixture(({ outcome }) => outcome === 'quiescent' && ++releases === 1 ? busy() : undefined)
  const lease = await provider.acquire(model)
  await lease.uncertain()
  await lease.release()
  await fiber.dispose()
  expect(calls.filter(c => c.action === 'finish').map(c => [c.requestId, c.sequence, c.outcome]))
    .toEqual([[lease.operationId, 1, 'uncertain'], [lease.operationId, 1, 'quiescent'], [lease.operationId, 1, 'quiescent']])
})

it('does not resume admission on a successful HTTP response containing a cancellation error', async () => {
  const { provider, calls } = await fixture(({ action }) => {
    if (action === 'request') return busy()
    if (action === 'finish') return Response.json({ error: 'resource-owner-mismatch' })
  })
  await expect(provider.acquire(model)).rejects.toMatchObject({ detailReason: 'database-busy' })
  await setImmediate()
  await expect(provider.acquire(model)).rejects.toMatchObject({ detailReason: 'accounting-failed' })
  expect(calls.map(c => c.action)).toEqual(['register', 'request', 'finish'])
})

function namedRequest(signal: AbortSignal, sshTarget?: number): SharedResourceRequest {
  return { signal, resources: ['phone:usb'], sessionId: 'private' as SharedResourceRequest['sessionId'],
    scopeId: randomUUID() as SharedResourceRequest['scopeId'], ...(sshTarget !== undefined && { sshTarget }) }
}

it('keeps device names private, isolates SSH targets and retries observation and release without requeueing', async () => {
  const keys: string[] = []
  let observations = 0, releases = 0
  const { provider } = await fixture(({ action }, body) => {
    if (action === 'finish') return ++releases === 1 ? busy() : Response.json({ released: true })
    if (action !== 'shared-resources') return
    const input = sharedReservationSchema.parse(JSON.parse(body))
    expect(body).not.toContain('phone:usb')
    if (input.action === 'queue') {
      keys.push(input.keys[0]!)
      return Response.json({ id: randomUUID() })
    }
    if (++observations === 1) return busy()
    return Response.json({ held: true, contended: input.phase === 'held' })
  })
  for (const target of [undefined, undefined, 7]) {
    const lease = await provider.reserveShared!(namedRequest(new AbortController().signal, target))
    const notify = vi.fn()
    await lease.watch(notify)
    expect(notify).toHaveBeenCalledOnce()
    lease.release()
    lease.release()
  }
  await vi.waitFor(() => { expect(releases).toBe(4) })
  expect(keys).toHaveLength(3)
  expect(keys[0]).toBe(keys[1])
  expect(keys[0]).not.toBe(keys[2])
})

it('discards a contention reply when the lease is released after reading its body', async () => {
  let releases = 0
  const { provider } = await fixture(({ action }, body) => {
    if (action === 'finish') {
      releases++
      return Response.json({ released: true })
    }
    if (action !== 'shared-resources') return
    const input = sharedReservationSchema.parse(JSON.parse(body))
    if (input.action === 'queue') return Response.json({ id: randomUUID() })
    const response = Response.json({ held: true, contended: input.phase === 'held' })
    if (input.phase === 'held') {
      const ok = response.ok
      vi.spyOn(response, 'ok', 'get').mockImplementationOnce(() => {
        lease.release()
        return ok
      })
    }
    return response
  })
  const lease = await provider.reserveShared!(namedRequest(new AbortController().signal))
  const notify = vi.fn()
  await lease.watch(notify)
  expect(releases).toBe(1)
  expect(notify).not.toHaveBeenCalled()
})

it('withdraws an acknowledged waiter on cancellation and never retries a lost initial receipt', async () => {
  const controller = new AbortController()
  let queues = 0, releases = 0
  const { provider } = await fixture(({ action }, body) => {
    if (action === 'finish') {
      releases++
      return Response.json({ released: true })
    }
    if (action !== 'shared-resources') return
    const input = sharedReservationSchema.parse(JSON.parse(body))
    if (input.action === 'queue') return ++queues === 1 ? Response.json({ id: randomUUID() }) : busy()
    if (input.phase === 'waiting') controller.abort()
    return Response.json({ held: false, contended: false })
  })
  await expect(provider.reserveShared!(namedRequest(controller.signal))).rejects.toMatchObject({ reason: 'cancelled', retryable: false })
  expect(controller.signal.aborted).toBe(true)
  await expect(provider.reserveShared!(namedRequest(new AbortController().signal))).rejects.toMatchObject({
    status: 503, code: 'resource-db-timeout', detailReason: 'database-busy',
  })
  expect(queues).toBe(2)
  expect(releases).toBe(1)
})
