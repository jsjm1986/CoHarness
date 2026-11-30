/** Route committed account changes across distinct PostgreSQL connections into the original Runtime HTTP watch. */
import { randomUUID } from 'node:crypto'
import { expect, vi } from 'vitest'
import {
  notifyProjectQuestions,
  type PostgresAccessMonitor,
  type ProjectQuestionWatch,
} from '../src/access-invalidation.ts'
import type { Queryable } from '../src/postgres/database.ts'
import type { ProjectDecisionReceipt } from '../src/project-decisions.ts'
import type { RuntimeId } from '../src/runtime-catalog.ts'
import { barrier } from './barrier.ts'

async function openWatch(endpoint: URL, headers: HeadersInit) {
  const response = await fetch(endpoint, { headers, signal: AbortSignal.timeout(10_000) })
  expect(response.status).toBe(200)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  return {
    async next() {
      while (!pending.includes('\n')) {
        const { done, value } = await reader.read()
        if (done) throw new Error('Execution watch ended before the next frame')
        pending += decoder.decode(value, { stream: true })
      }
      const newline = pending.indexOf('\n'),
        line = pending.slice(0, newline)
      pending = pending.slice(newline + 1)
      const frame: unknown = JSON.parse(line)
      return frame
    },
    async close() {
      try {
        await reader.cancel()
      } finally {
        reader.releaseLock()
      }
    },
  }
}

/** @param database - the account writer's independent database connection. @param monitor - Gateway LISTEN owner.
 * @param endpoint - authenticated Runtime GET watch. @param headers - current node Runtime bearer.
 * @param address - the actual project allocation. @returns checks around one real first submission and its replay.
 */
export function projectQuestionWatchProbe(
  database: Queryable,
  monitor: PostgresAccessMonitor,
  endpoint: URL,
  headers: HeadersInit,
  address: ProjectQuestionWatch,
) {
  return async (submit: () => Promise<ProjectDecisionReceipt>, refuse: () => Promise<ProjectDecisionReceipt>) => {
    await monitor.synchronize()
    const subscribe = monitor.subscribeProjectQuestions.bind(monitor)
    const counters = { opened: 0, delivered: 0, closed: 0 }
    let shutdown = barrier()
    const origin = vi.spyOn(monitor, 'subscribeProjectQuestions').mockImplementation((scope, listener) => {
      counters.opened++
      const stop = subscribe(scope, () => {
        counters.delivered++
        listener()
      })
      return () => {
        stop()
        counters.closed++
        shutdown.resolve()
      }
    })
    const emit = (scope: ProjectQuestionWatch) =>
      database.query('SELECT pg_notify($1,$2)', [
        'harness_project_questions',
        JSON.stringify([scope.organizationId, scope.projectId, scope.runtimeId]) + '@' + String(scope.generation),
      ])
    // Each marker is received by this same PG listener after all earlier committed NOTIFYs.
    const drain = async () => {
      const observed = barrier(),
        marker = { ...address, runtimeId: randomUUID() as RuntimeId },
        stop = subscribe(marker, observed.resolve)
      try {
        await emit(marker)
        await observed.promise
      } finally {
        stop()
      }
    }
    const selected = new URL(endpoint)
    selected.searchParams.set('projectQuestions', '1')
    const watches: Array<Awaited<ReturnType<typeof openWatch>>> = []
    try {
      const legacy = await openWatch(endpoint, headers)
      watches.push(legacy)
      const current = await openWatch(selected, headers)
      watches.push(current)
      expect(await legacy.next()).toEqual({ type: 'ready' })
      expect(await current.next()).toEqual({ type: 'ready' })
      expect(counters.opened).toBe(1)
      await emit({ ...address, organizationId: randomUUID() })
      await emit({ ...address, projectId: address.projectId + 1 })
      await emit({ ...address, generation: address.generation + 1 })
      await emit({ ...address, runtimeId: randomUUID() as RuntimeId })
      await expect(refuse()).rejects.toThrow('conflict')
      await drain()
      expect(counters.delivered).toBe(0)
      const receipt = await submit()
      expect(await current.next()).toEqual({ type: 'project-questions/changed' })
      expect(await submit()).toEqual(receipt)
      await drain()
      expect(counters.delivered).toBe(1)
      await current.close()
      watches.pop()
      await shutdown.promise
      await notifyProjectQuestions(database, address)
      await drain()
      expect(counters).toEqual({ opened: 1, delivered: 1, closed: 1 })
      shutdown = barrier()
      const reconnected = await openWatch(selected, headers)
      watches.push(reconnected)
      expect(await reconnected.next()).toEqual({ type: 'ready' })
      await drain()
      expect(counters).toEqual({ opened: 2, delivered: 1, closed: 1 })
      await reconnected.close()
      watches.pop()
      await shutdown.promise
      expect(counters.closed).toBe(2)
      return receipt
    } finally {
      try {
        await Promise.all(watches.map(watch => watch.close()))
      } finally {
        origin.mockRestore()
      }
    }
  }
}
