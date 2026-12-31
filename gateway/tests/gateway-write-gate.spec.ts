import { describe, expect, it } from 'vitest'

import { GatewayWriteGate } from '../src/gateway-write-gate.ts'

describe('Gateway write gate observations', () => {
  it('refuses a late open result without replacing the newer maintenance observation', () => {
    const gate = new GatewayWriteGate()
    expect(gate.observe('open', 0n, 10)).toBe('open')
    expect(gate.observe('maintenance', 1n, 20)).toBe('maintenance')
    expect(gate.observe('open', 0n, 15)).toBe('maintenance')
    expect(gate.epoch).toBe(1n)
    expect(gate.cached(25)).toBe('maintenance')
    expect(gate.confirmReopen(0n)).toBe(false)
    expect(gate.confirmReopen(1n)).toBe(false)
  })

  it('exposes a sampling window only for the latest confirmed open heartbeat', () => {
    const gate = new GatewayWriteGate()
    expect(gate.confirmedOpenEpoch).toBeUndefined()
    gate.observe('open', 0n, 10)
    expect(gate.confirmedOpenEpoch).toBeUndefined()
    gate.reportedHeartbeat('open', 0n)
    expect(gate.confirmedOpenEpoch).toBe(0n)
    gate.observe('open', 1n, 20)
    expect(gate.confirmedOpenEpoch).toBeUndefined()
    gate.reportedHeartbeat('open', 1n)
    expect(gate.confirmedOpenEpoch).toBe(1n)
    gate.observe('maintenance', 2n, 30)
    gate.reportedHeartbeat('open', 1n)
    expect(gate.confirmedOpenEpoch).toBeUndefined()
    gate.observe('open', 2n, 40)
    gate.reportedHeartbeat('maintenance', 2n)
    expect(gate.confirmedOpenEpoch).toBeUndefined()
    gate.reportedHeartbeat('open', 2n)
    expect(gate.confirmedOpenEpoch).toBe(2n)
    gate.observe('stale-epoch', 2n, 50)
    expect(gate.confirmedOpenEpoch).toBeUndefined()
  })

  it('requires an open heartbeat for the latest observed window and consumes it once', () => {
    const gate = new GatewayWriteGate()
    gate.observe('open', 0n, 0)
    expect(gate.confirmReopen(0n)).toBe(false)
    gate.observe('maintenance', 1n, 10)
    gate.observe('open', 1n, 20)
    gate.observe('maintenance', 2n, 30)
    gate.observe('open', 2n, 40)
    expect(gate.confirmReopen(1n)).toBe(false)
    expect(gate.confirmReopen(2n)).toBe(true)
    expect(gate.confirmReopen(2n)).toBe(false)
  })

  it('keeps the window open after an earlier maintenance read arrives late', () => {
    const gate = new GatewayWriteGate()
    gate.observe('maintenance', 1n, 10)
    gate.observe('open', 1n, 20)
    expect(gate.confirmReopen(1n)).toBe(true)
    expect(gate.observe('maintenance', 1n, 15)).toBe('maintenance')
    expect(gate.cached(30)).toBe('open')
    gate.observe('open', 1n, 35)
    expect(gate.confirmReopen(1n)).toBe(false)
  })

  it('uses the newer cache time for identical results delivered out of order', () => {
    const gate = new GatewayWriteGate()
    gate.observe('open', 3n, 20)
    gate.observe('open', 3n, 10)
    expect(gate.cached(315)).toBe('open')
    expect(gate.cached(320)).toBeUndefined()
  })

  it('keeps an obsolete process fenced after delayed reads and cache expiry', () => {
    const gate = new GatewayWriteGate()
    gate.observe('maintenance', 5n, 3)
    expect(gate.observe('stale-epoch', 2n, 5)).toBe('stale-epoch')
    expect(gate.observe('open', 5n, 4)).toBe('stale-epoch')
    expect(gate.observe('open', 6n, 7)).toBe('stale-epoch')
    expect(gate.epoch).toBe(5n)
    expect(gate.cached(3000)).toBe('stale-epoch')
    expect(gate.confirmReopen(5n)).toBe(false)
  })

  it('measures cache age from the start of the read and ignores superseded maintenance responses', () => {
    const gate = new GatewayWriteGate()
    expect(gate.cached(0)).toBeUndefined()
    gate.observe('open', 3n, 80)
    expect(gate.observe('maintenance', 2n, 60)).toBe('maintenance')
    expect(gate.cached(379)).toBe('open')
    expect(gate.cached(380)).toBeUndefined()
    expect(gate.epoch).toBe(3n)
    expect(gate.confirmReopen(3n)).toBe(false)
  })

  it.each(['open', 'maintenance', 'stale-epoch'] as const)('checks a superseded read again and follows %s', async decision => {
    const gate = new GatewayWriteGate()
    const old = Promise.withResolvers<{ verdict: 'open'; maintenanceEpoch: bigint }>()
    let reads = 0
    const pending = gate.refresh(async () => {
      reads += 1
      if (reads === 1) return old.promise
      return { verdict: decision, maintenanceEpoch: decision === 'maintenance' ? 2n : 1n }
    }, () => false)
    gate.observe('open', 1n, 20)
    old.resolve({ verdict: 'open', maintenanceEpoch: 0n })
    expect(await pending).toBe(decision)
    expect(reads).toBe(2)
    expect(gate.confirmReopen(1n)).toBe(false)
  })

  it('defers recovery to a current heartbeat if both reads have been superseded', async () => {
    const gate = new GatewayWriteGate()
    let reads = 0
    const verdict = await gate.refresh(async () => {
      gate.observe('open', BigInt(++reads), 20)
      return { verdict: 'open', maintenanceEpoch: BigInt(reads - 1) }
    }, () => false)
    expect(verdict).toBe('maintenance')
    expect(reads).toBe(2)
    expect(gate.confirmReopen(1n)).toBe(false)
    expect(gate.confirmReopen(2n)).toBe(true)
    expect(gate.confirmReopen(2n)).toBe(false)
  })

  it.each(['serving', 'stopping', 'obsolete'])('preserves a failed recheck while %s', async state => {
    const gate = new GatewayWriteGate()
    const old = Promise.withResolvers<{ verdict: 'maintenance'; maintenanceEpoch: bigint }>()
    const failure = new Error('business pool is full')
    let reads = 0
    let stopping = false
    const pending = gate.refresh(async () => {
      if (++reads === 1) return old.promise
      if (state === 'stopping') stopping = true
      if (state === 'obsolete') gate.observe('stale-epoch', 2n, 40)
      throw failure
    }, () => stopping)
    gate.observe('open', 2n, 20)
    old.resolve({ verdict: 'maintenance', maintenanceEpoch: 2n })
    await expect(pending).rejects.toBe(failure)
    expect(reads).toBe(2)
    expect(gate.cached(30)).toBe(state === 'obsolete' ? 'stale-epoch' : 'open')
    expect(gate.confirmReopen(1n)).toBe(false)
    gate.observe('open', 2n, 50)
    expect(gate.confirmReopen(2n)).toBe(state === 'serving')
    expect(gate.confirmReopen(2n)).toBe(false)
  })

  it('keeps a failed initial read from replaying an already admitted window', async () => {
    const gate = new GatewayWriteGate()
    gate.observe('open', 1n, 20)
    const failure = new Error('ordinary checkout failure')
    await expect(gate.refresh(async () => { throw failure }, () => false)).rejects.toBe(failure)
    expect(gate.confirmReopen(1n)).toBe(false)
  })

  it.each(['error', 'superseded'])('consumes recovery before a late %s only once per window', async outcome => {
    const gate = new GatewayWriteGate()
    gate.observe('maintenance', 2n, 10)
    const recheck = Promise.withResolvers<{ verdict: 'maintenance'; maintenanceEpoch: bigint }>()
    const started = Promise.withResolvers<void>()
    const failure = new Error('recheck failed')
    let reads = 0
    const pending = gate.refresh(async () => {
      if (++reads === 1) {
        gate.observe('open', 2n, 20)
        return { verdict: 'maintenance', maintenanceEpoch: 2n }
      }
      started.resolve()
      return recheck.promise
    }, () => false)
    await started.promise
    expect(gate.confirmReopen(2n)).toBe(true)
    if (outcome === 'error') {
      recheck.reject(failure)
      await expect(pending).rejects.toBe(failure)
    } else {
      gate.observe('maintenance', 3n, 30)
      gate.observe('open', 3n, 40)
      expect(gate.confirmReopen(3n)).toBe(true)
      recheck.resolve({ verdict: 'maintenance', maintenanceEpoch: 3n })
      expect(await pending).toBe('maintenance')
    }
    expect(reads).toBe(2)
    expect(gate.confirmReopen(2n)).toBe(false)
    if (outcome === 'error') {
      gate.observe('maintenance', 3n, 30)
      gate.observe('open', 3n, 40)
      expect(gate.confirmReopen(3n)).toBe(true)
    }
    expect(gate.confirmReopen(3n)).toBe(false)
  })

  it('does not admit or cache an open response after shutdown starts', async () => {
    const gate = new GatewayWriteGate()
    let stopping = false
    const result = await gate.refresh(async () => {
      stopping = true
      return { verdict: 'open', maintenanceEpoch: 1n }
    }, () => stopping)
    expect(result).toBe('maintenance')
    expect(gate.verdict).toBeUndefined()
  })

  it('recognizes a maintenance cycle missed between two open checks without repeating the initial recovery', () => {
    const gate = new GatewayWriteGate()
    gate.observe('open', 5n, 10)
    expect(gate.confirmReopen(5n)).toBe(false)
    gate.observe('open', 6n, 20)
    expect(gate.confirmReopen(5n)).toBe(false)
    expect(gate.confirmReopen(6n)).toBe(true)
    gate.observe('open', 6n, 30)
    expect(gate.confirmReopen(6n)).toBe(false)
  })

  it('defers Steward preparation through assignment refusal and the next open checkout', async () => {
    const gate = new GatewayWriteGate()
    const starts: bigint[] = []
    let assigned = false
    const ready = Promise.withResolvers<void>()
    let checks = 0
    const run = gate.heartbeatTask(async operation => {
      checks++
      await ready.promise
      await operation()
    }, gate.oncePerWindow(async () => { starts.push(gate.epoch) }, () => assigned))
    gate.observe('open', 2n, 10)
    gate.reportedHeartbeat('open', 2n)
    const pending = run()
    expect(checks).toBe(0)
    await pending
    gate.observe('maintenance', 3n, 20)
    expect(gate.cached(25)).toBe('maintenance')
    expect(gate.observe('open', 2n, 15)).toBe('maintenance')
    await run()
    gate.observe('open', 3n, 30)
    assigned = true
    await run()
    expect(checks).toBe(0)
    gate.reportedHeartbeat('open', 3n)
    const waiting = run()
    assigned = false
    ready.resolve()
    await waiting
    expect(starts).toEqual([])
    assigned = true
    await run()
    await run()
    expect(starts).toEqual([3n])
    expect(checks).toBe(2)
  })

  it('schedules Steward preparation only after a matching heartbeat and a same-window checkout', async () => {
    const gate = new GatewayWriteGate()
    const starts: bigint[] = []
    const checkout = Promise.withResolvers<{ verdict: 'open'; maintenanceEpoch: bigint }>()
    let requests = 0
    const prepare = gate.heartbeatTask(async operation => {
      requests++
      if (await gate.refresh(() => checkout.promise, () => false) === 'open') await operation()
    }, gate.oncePerWindow(async () => { starts.push(gate.epoch) }))
    gate.observe('open', 1n, 10)
    await prepare()
    expect(requests).toBe(0)
    gate.reportedHeartbeat('open', 1n)
    const pending = prepare()
    await prepare()
    expect(requests).toBe(1)
    gate.observe('maintenance', 2n, 20)
    checkout.resolve({ verdict: 'open', maintenanceEpoch: 2n })
    await pending
    await prepare()
    expect(requests).toBe(1)
    expect(starts).toEqual([])
    gate.reportedHeartbeat('open', 2n)
    await prepare()
    await prepare()
    expect(requests).toBe(2)
    expect(starts).toEqual([2n])
  })

  it('keeps startup pending through an admission failure and a pause in the same window', async () => {
    const gate = new GatewayWriteGate()
    const starts: bigint[] = []
    const failure = new Error('checkout failed')
    let first = true
    const run = gate.heartbeatTask(async operation => {
      if (first) { first = false; throw failure }
      await operation()
    }, { due: () => !starts.length, run: async epoch => { starts.push(epoch) } })
    gate.observe('open', 1n, 10)
    gate.reportedHeartbeat('open', 1n)
    await expect(run()).rejects.toBe(failure)
    gate.reportedHeartbeat('maintenance', 1n)
    await run()
    expect(starts).toEqual([])
    gate.reportedHeartbeat('open', 1n)
    await run()
    gate.observe('open', 2n, 20)
    gate.reportedHeartbeat('open', 2n)
    await run()
    expect(starts).toEqual([1n])
  })

  it('retains the scheduled window while a business checkout waits for the next window', async () => {
    const gate = new GatewayWriteGate()
    const starts: bigint[] = []
    const task = gate.oncePerWindow(async () => { starts.push(gate.epoch) })
    gate.observe('maintenance', 1n, 10)
    gate.observe('open', 1n, 20)
    const scheduled = gate.epoch
    expect(gate.confirmReopen(scheduled)).toBe(true)
    const checkout = Promise.withResolvers<{ verdict: 'open'; maintenanceEpoch: bigint }>()
    const waiting = gate.refresh(() => checkout.promise, () => false)
    gate.observe('maintenance', 2n, 30)
    checkout.resolve({ verdict: 'open', maintenanceEpoch: 2n })
    expect(await waiting).toBe('open')
    await task.run(scheduled)
    expect(starts).toEqual([])
    expect(task.due()).toBe(true)
    expect(gate.confirmReopen(2n)).toBe(true)
    await task.run(gate.epoch)
    expect(starts).toEqual([2n])
  })

  it('keeps unadmitted work due even after the heartbeat has consumed the window', async () => {
    const gate = new GatewayWriteGate()
    const starts: bigint[] = []
    const task = gate.oncePerWindow(async () => { starts.push(gate.epoch) })
    gate.observe('maintenance', 1n, 10)
    await task.run(gate.epoch)
    expect(starts).toEqual([])
    gate.observe('open', 1n, 20)
    expect(gate.confirmReopen(1n)).toBe(true)
    expect(gate.confirmReopen(1n)).toBe(false)
    expect(task.due()).toBe(true)
    await Promise.all([task.run(gate.epoch), task.run(gate.epoch)])
    expect(task.due()).toBe(false)
    gate.observe('maintenance', 2n, 30)
    expect(task.due()).toBe(false)
    gate.observe('open', 2n, 40)
    expect(task.due()).toBe(true)
    await task.run(gate.epoch)
    gate.observe('stale-epoch', 2n, 50)
    await task.run(gate.epoch)
    expect(starts).toEqual([1n, 2n])
  })

  it('propagates an admitted task failure without immediately starting it again', async () => {
    const gate = new GatewayWriteGate()
    const failure = new Error('task failed')
    const task = gate.oncePerWindow(async () => { throw failure })
    gate.observe('open', 0n, 10)
    await expect(task.run(gate.epoch)).rejects.toBe(failure)
    expect(task.due()).toBe(false)
    await task.run(gate.epoch)
  })
})
