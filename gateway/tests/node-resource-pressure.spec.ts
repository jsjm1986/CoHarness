/** Pressure pacing and completion of owned native observations. @module */
import type { Pool, PoolClient } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { NodeResourceBudget, type NodeResourceBudgetConfig } from '../src/node-resource-budget.ts'
import {
  darwinMemoryPressure, NodeResourcePressure, pressureCredits, type NodePressureConfig, type NodePressureSample, type NodePressureObservation,
} from '../src/node-resource-pressure.ts'

const interval = vi.hoisted((): { times?: { user: number; idle: number } } => ({}))

// Fake timers advance instantly while the sampler derives CPU utilization from
// real os.cpus() jiffies; on fast Linux CI hosts consecutive samples can total
// zero jiffies and the observation never completes. Pin deterministic, strictly
// increasing jiffies so the sensor math sees a healthy advance every sample.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  let tick = 0
  return {
    ...actual,
    cpus: () => interval.times ? [{ model: 'interval', speed: 1000, times: { ...interval.times, nice: 0, sys: 0, irq: 0 } }]
      : actual.cpus().map(cpu => ({
        ...cpu,
        times: { ...cpu.times, user: ++tick * 100, sys: tick * 50, idle: tick * 1000 },
      })),
  }
})

const config: NodePressureConfig = {
  sampleMs: 80, staleMs: 500, cpuTarget: 0.85, eventLoopTargetMs: 100, linuxMemoryReserveRatio: 0.1,
}
const healthy: NodePressureSample = { cpu: 0.25, memory: 'normal', eventLoopMs: 10, parallelism: 8 }

it.each([['1', 'normal'], ['2', 'warning'], ['4', 'critical']] as const)(
  'reads the operating system dispatch-pressure flag %s as %s', (input, expected) => {
    expect(darwinMemoryPressure(` ${input}\n`)).toBe(expected)
  },
)

it('refuses unsupported memory pressure observations', () => {
  expect(() => darwinMemoryPressure('0')).toThrow('unsupported macOS memory pressure value')
  expect(() => darwinMemoryPressure('3')).toThrow('unsupported macOS memory pressure value')
})

it('paces starts by current CPU headroom without accumulating credits', () => {
  expect(pressureCredits(healthy, config)).toBe(6)
  expect(pressureCredits({ ...healthy, parallelism: 1 }, config)).toBe(1)
  for (const pressure of [{ cpu: 0.85 }, { memory: 'warning' as const }, { memory: 'critical' as const },
    { eventLoopMs: 100 }, { memoryAvailableRatio: 0.1 }]) {
    expect(pressureCredits({ ...healthy, ...pressure }, config)).toBe(0)
  }
  expect(pressureCredits({ ...healthy, memoryAvailableRatio: 0.15 }, config)).toBe(6)
  expect(pressureCredits({ ...healthy, memoryAvailableRatio: 0.15 }, { ...config, linuxMemoryReserveRatio: 0.2 })).toBe(0)
})

it('classifies every local queueDiagnostic reason, records observation failures, and resets on configure()', async () => {
  const budgetConfig: NodeResourceBudgetConfig = {
    ...config, maxQueued: 16, maxQueuedPerUser: 8, maxQueuedPerProject: 8, maxQueuedBytes: 64 * 1024, maxWaitMs: 30_000,
  }
  let applied = true
  let failObserve = false
  const client = Object.assign({} as PoolClient, {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM harness.cluster_control')) return { rows: [{ mode: 'serving', write_epoch: '1', maintenance_epoch: '0' }] }
      if (sql.includes('lock_node_resources')) return { rows: [{ limits: budgetConfig }] }
      return { rows: [] }
    }),
    release: vi.fn(),
  })
  const pool = Object.assign({} as Pool, {
    query: vi.fn(async () => {
      if (failObserve) throw Object.assign(new Error('db busy'), { code: '55P03' })
      return { rows: [{ observed: { applied } }] }
    }),
    connect: vi.fn(async () => client),
  })
  const budget = new NodeResourceBudget(pool, 'org-1', 'node-1', budgetConfig)
  expect(budget.queueDiagnostic()).toEqual({ reason: 'no-local-observation' })

  failObserve = true
  await expect(budget.observe({ ...healthy, maintenanceEpoch: 0n, capturedAt: performance.now() })).rejects.toThrow(/busy/u)
  expect(budget.queueDiagnostic()).toMatchObject({ reason: 'observation-failed', lastErrorAgeMs: expect.any(Number) })

  failObserve = false
  await budget.observe({ ...healthy, maintenanceEpoch: 0n, memory: 'warning', capturedAt: performance.now() })
  expect(budget.queueDiagnostic()).toMatchObject({ reason: 'pressure-memory', memory: 'warning', sampleCredits: 0 })

  await budget.observe({ ...healthy, maintenanceEpoch: 0n, memoryAvailableRatio: 0.05, capturedAt: performance.now() })
  expect(budget.queueDiagnostic()).toMatchObject({ reason: 'pressure-memory', memoryAvailableRatio: 0.05, sampleCredits: 0 })

  await budget.observe({ ...healthy, maintenanceEpoch: 0n, cpu: 0.9, capturedAt: performance.now() })
  expect(budget.queueDiagnostic()).toMatchObject({ reason: 'pressure-cpu', cpu: 0.9, sampleCredits: 0 })

  await budget.observe({ ...healthy, maintenanceEpoch: 0n, eventLoopMs: 120, capturedAt: performance.now() })
  expect(budget.queueDiagnostic()).toMatchObject({ reason: 'pressure-event-loop', eventLoopMs: 120, sampleCredits: 0 })

  applied = false
  await budget.observe({ ...healthy, maintenanceEpoch: 0n, capturedAt: performance.now() })
  expect(budget.queueDiagnostic()).toMatchObject({ reason: 'observation-unapplied', sampleApplied: false, sampleCredits: 6 })

  applied = true
  await budget.observe({ ...healthy, maintenanceEpoch: 0n, capturedAt: performance.now() })
  expect(budget.queueDiagnostic()).toMatchObject({ reason: 'credits-or-unregistered', sampleApplied: true, sampleCredits: 6 })

  await budget.observe({ ...healthy, maintenanceEpoch: 0n, capturedAt: performance.now() - budgetConfig.staleMs - 50 })
  expect(budget.queueDiagnostic()).toMatchObject({ reason: 'observation-stale' })

  failObserve = true
  await expect(budget.observe({ ...healthy, maintenanceEpoch: 0n, capturedAt: performance.now() })).rejects.toThrow(/busy/u)
  expect(budget.queueDiagnostic()).toMatchObject({ reason: 'observation-failed', lastErrorAgeMs: expect.any(Number) })

  await budget.configure()
  expect(budget.queueDiagnostic()).toEqual({ reason: 'no-local-observation' })
})

describe.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')('native node pressure observations', () => {
  it.each(['observed', 'between ticks'] as const)('discards idle CPU time from maintenance %s', async mode => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const times = { user: 0, idle: 0 }
    interval.times = times
    let epoch: bigint | undefined = 0n
    const samples: NodePressureObservation[] = []
    const errors: unknown[] = []
    const sampler = new NodeResourcePressure(config, async sample => { samples.push(sample) }, error => { errors.push(error) }, () => epoch)
    try {
      sampler.start()
      if (mode === 'observed') {
        epoch = undefined
        await vi.advanceTimersByTimeAsync(config.sampleMs)
      }
      times.idle = 10_000
      epoch = 1n
      await vi.advanceTimersByTimeAsync(config.sampleMs)
      times.user = 100
      await vi.advanceTimersByTimeAsync(config.sampleMs)
    } finally {
      try { await sampler.dispose() } finally { interval.times = undefined; vi.useRealTimers() }
    }
    expect(errors).toEqual([])
    expect(samples).toMatchObject([{ maintenanceEpoch: 1n, cpu: 1 }])
  })

  it('pauses captures while maintenance is closed and resumes after reopening', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let epoch: bigint | undefined
    const permission = vi.fn(() => epoch)
    let published!: () => void, failed!: (error: unknown) => void
    const publication = new Promise<void>((resolve, reject) => { published = resolve; failed = reject })
    const publish = vi.fn(async () => { published() })
    const sampler = new NodeResourcePressure(config, publish, failed, permission)
    try {
      sampler.start()
      await vi.advanceTimersByTimeAsync(config.sampleMs * 3)
      expect(permission).toHaveBeenCalledTimes(4)
      expect(publish).not.toHaveBeenCalled()
      epoch = 0n
      await vi.advanceTimersByTimeAsync(config.sampleMs)
      expect(publish).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(config.sampleMs)
      await publication
      expect(publish).toHaveBeenCalledTimes(1)
      expect(publish).toHaveBeenCalledWith(expect.objectContaining({ maintenanceEpoch: 0n }))
    } finally {
      await sampler.dispose()
      vi.useRealTimers()
    }
  })

  it('joins an in-flight sensor publication before disposal completes', async () => {
    let started!: (sample: NodePressureObservation) => void, failed!: (error: unknown) => void, finish!: () => void
    const observing = new Promise<NodePressureObservation>((resolve, reject) => { started = resolve; failed = reject })
    const publication = new Promise<void>(resolve => { finish = resolve })
    let publications = 0
    const sampler = new NodeResourcePressure(config, async sample => {
      publications += 1
      started(sample)
      await publication
    }, failed, () => 6n)
    const startedAt = performance.now()
    sampler.start()
    try {
      const sample = await observing
      expect(sample.maintenanceEpoch).toBe(6n)
      expect(sample.capturedAt).toBeGreaterThanOrEqual(startedAt)
      expect(sample.capturedAt).toBeLessThanOrEqual(performance.now())
      expect(Number.isFinite(sample.cpu)).toBe(true)
      expect(sample.cpu).toBeGreaterThanOrEqual(0)
      expect(sample.cpu).toBeLessThanOrEqual(1)
      expect(sample.parallelism).toBeGreaterThan(0)
      if (process.platform === 'linux') expect(sample.memoryAvailableRatio).toBeGreaterThan(0)
      else expect(sample.memoryAvailableRatio).toBeUndefined()
      let closed = false
      const closing = sampler.dispose().then(() => { closed = true })
      try {
        await Promise.resolve()
        expect(closed).toBe(false)
      } finally { finish() }
      await closing
      expect(publications).toBe(1)
      expect(() => sampler.start()).toThrow('already started or closed')
    } finally { finish(); await sampler.dispose() }
  })
})
