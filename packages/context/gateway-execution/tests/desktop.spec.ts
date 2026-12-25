/** Desktop workflow isolation, cancellation and external lease observations. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { DesktopActivity, DesktopConfirmation, DesktopConfirmationController } from '@deepseek-ai/dsh-computer-use'
import { DesktopApplicationRequiredError, GatewayDesktopPolicy, type DesktopExecutionHost, type DesktopTiming } from '../src/desktop.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function fixture(pollMs = 60_000, bind?: DesktopExecutionHost['bind'], timing: Partial<DesktopTiming> = {}) {
  const root = {} as Agent, child = {} as Agent
  let idle = false
  const calls: Array<{ agent: Agent; action: string; body: object }> = []
  const granted = { status: 'granted', grantId: 'grant-1', fencing: 1, grantTtlMs: 300_000 }
  const authorize = vi.fn<DesktopExecutionHost['authorize']>().mockResolvedValue()
  const request = vi.fn<DesktopExecutionHost['request']>(async (agent, action, body) => {
    calls.push({ agent, action, body })
    if (action === 'acquire' || action === 'status') return granted
    if (action === 'heartbeat') return { status: 'held' }
    return {}
  })
  const rootOf = vi.fn<DesktopExecutionHost['root']>(() => root)
  const phases: Array<DesktopActivity | undefined> = [], released = vi.fn(), background: Promise<unknown>[] = []
  const participates = vi.fn<DesktopExecutionHost['participates']>(() => true)
  const user = { userId: 7 } as DesktopConfirmation
  const confirmation = { read: vi.fn(async () => user), set: vi.fn(async () => user) } satisfies DesktopConfirmationController
  const policy = new GatewayDesktopPolicy({ root: rootOf, authorize, request, idle: () => idle, participates, released,
    changed: () => { phases.push(policy.activity(root, 7)) },
    background: (task) => { background.push(task.catch((error: unknown) => error)) },
    ...(bind === undefined ? {} : { bind }) }, { pollMs, cleanupMs: 1000, idleMs: 60_000, applicationWaitMs: 60_000, ...timing },
  confirmation)
  onTestFinished(async () => { await policy.dispose() })
  const execution = (agent = child, signal = new AbortController().signal) => ({ agent, signal }) as ToolExecution
  const signal = new AbortController().signal
  const save = (confirmed: boolean) => policy.confirmation!.set(child, user, confirmed, signal)
  return { policy, root, child, calls, request, authorize, granted, rootOf, execution, phases, released, background, participates,
    confirmation, user, signal, save, actions: () => calls.map(call => call.action).filter(action => action !== 'heartbeat'), setIdle: () => { idle = true } }
}

describe('Gateway desktop workflow', () => {
  it('shows frames only while the conversation holds the desktop, without requesting or extending its lease', async () => {
    const f = fixture(), frame = vi.fn(async () => 'frame')
    expect(await f.policy.preview(f.child, 7, f.signal, frame)).toBeUndefined()
    expect(frame).not.toHaveBeenCalled()
    await f.policy.run(f.execution(), async () => 1)
    f.calls.length = 0
    expect(await f.policy.preview(f.child, 7, f.signal, async (): Promise<string | undefined> => undefined)).toBeUndefined()
    expect(f.calls).toEqual([])
    expect(await Promise.all([f.policy.preview(f.child, 7, f.signal, frame), f.policy.preview(f.root, 7, f.signal, frame)])).toEqual(['frame', 'frame'])
    expect(f.calls).toEqual([{ agent: f.root, action: 'view-start', body: { grantId: 'grant-1' } }])
    f.setIdle()
    await f.policy.settled(f.root)
    expect(f.calls.slice(1)).toEqual([
      { agent: f.root, action: 'view-end', body: { grantId: 'grant-1', userId: 7, frames: 2 } },
      { agent: f.root, action: 'release', body: { grantId: 'grant-1' } },
    ])
    expect(await f.policy.preview(f.child, 7, f.signal, frame)).toBeUndefined()
  })

  it('keeps the conversation running when a viewer leaves during capture', async () => {
    const f = fixture(), viewer = new AbortController(), capturing = deferred<undefined>(), finish = deferred<undefined>()
    await f.policy.run(f.execution(), async () => 1)
    const view = f.policy.preview(f.child, 7, viewer.signal, async () => { capturing.resolve(undefined); await finish.promise; return 'late' })
    const refused = expect(view).rejects.toThrow('viewer closed')
    await capturing.promise
    const next = f.policy.run(f.execution(), async () => 'next operation')
    viewer.abort(new Error('viewer closed'))
    finish.resolve(undefined)
    await refused
    await expect(next).resolves.toBe('next operation')
    expect(f.actions()).toEqual(['acquire'])
  })

  it('withholds frames after a refused viewing record or a lost lease', async () => {
    const f = fixture(), entered = deferred<undefined>(), finish = deferred<undefined>()
    await f.policy.run(f.execution(), async () => 1)
    f.request.mockRejectedValueOnce(new Error('application withdrawn'))
    await expect(f.policy.preview(f.child, 7, f.signal, async () => 'frame')).rejects.toThrow('application withdrawn')
    expect(await f.policy.preview(f.child, 7, f.signal, async () => 'frame')).toBe('frame')
    const view = f.policy.preview(f.child, 7, f.signal, async () => { entered.resolve(undefined); await finish.promise; return 'late' })
    await entered.promise
    const closing = f.policy.dispose()
    finish.resolve(undefined)
    expect(await view).toBeUndefined()
    await closing
  })

  it('announces an unchanged queue position once and each advancement', async () => {
    const f = fixture(5), effect = vi.fn(async () => 'effect')
    f.request.mockImplementationOnce(async () => ({ status: 'queued', queueId: 'q', position: 2 }))
      .mockImplementationOnce(async () => ({ status: 'queued', queueId: 'q', position: 2 }))
      .mockImplementationOnce(async () => ({ status: 'queued', queueId: 'q', position: 1 }))
    await expect(f.policy.run(f.execution(), effect)).resolves.toBe('effect')
    expect(f.phases).toEqual([{ phase: 'waiting', position: 2 }, { phase: 'waiting', position: 1 }, { phase: 'held' }])
  })

  it('cleans up only once when concurrent viewings are refused', async () => {
    const f = fixture()
    await f.policy.run(f.execution(), async () => 1)
    f.request.mockRejectedValueOnce(new Error('application withdrawn'))
    const first = f.policy.preview(f.child, 7, f.signal, async () => 'frame')
    const second = f.policy.preview(f.child, 7, f.signal, async () => 'frame')
    await expect(first).rejects.toThrow('application withdrawn')
    await expect(second).rejects.toThrow('application withdrawn')
    expect(await f.policy.preview(f.child, 7, f.signal, async () => 'frame')).toBe('frame')
  })

  it('skips the viewing record of a viewer whose capture never completed', async () => {
    const f = fixture(), admitted = deferred<undefined>()
    await f.policy.run(f.execution(), async () => 1)
    f.request.mockImplementationOnce(async () => { await admitted.promise; return {} })
    const viewer = new AbortController()
    const view = f.policy.preview(f.child, 7, viewer.signal, async () => 'frame')
    await vi.waitFor(() => { expect(f.request.mock.calls.some(([, action]) => action === 'view-start')).toBe(true) })
    viewer.abort(new Error('viewer closed'))
    admitted.resolve(undefined)
    await expect(view).rejects.toThrow('viewer closed')
    f.calls.length = 0
    f.setIdle()
    await f.policy.settled(f.root)
    expect(f.calls.some(call => call.action === 'view-end')).toBe(false)
    expect(f.calls.some(call => call.action === 'release')).toBe(true)
  })

  it('keeps the lease when it was granted while the withdrawal was being read', async () => {
    const f = fixture(), acquireReply = deferred<typeof f.granted>()
    f.request.mockImplementationOnce(async () => acquireReply.promise)
    const run = f.policy.run(f.execution(), vi.fn(async () => 'effect'))
    await vi.waitFor(() => { expect(f.request.mock.calls.some(([, action]) => action === 'acquire')).toBe(true) })
    f.confirmation.read.mockImplementationOnce(async () => {
      acquireReply.resolve(f.granted)
      await new Promise(resolve => setTimeout(resolve, 0))
      return f.user
    })
    await f.save(false)
    await expect(run).resolves.toBe('effect')
    expect(f.actions()).not.toContain('cancel')
  })

  it('holds the first operation until a participant applies and reports each phase', async () => {
    const f = fixture(5), effect = vi.fn(async () => 'effect')
    f.authorize.mockRejectedValueOnce(new DesktopApplicationRequiredError())
    f.request.mockImplementationOnce(async () => ({ status: 'queued', queueId: 'q', position: 2 }))
    const run = f.policy.run(f.execution(), effect)
    await vi.waitFor(() => { expect(f.policy.activity(f.child, 7)).toEqual({ phase: 'applying' }) })
    f.participates.mockReturnValue(false)
    expect(f.policy.activity(f.child, 8)).toBeUndefined()
    f.participates.mockReturnValue(true)
    expect(effect).not.toHaveBeenCalled()
    expect(f.request).not.toHaveBeenCalled()
    await f.save(true)
    await expect(run).resolves.toBe('effect')
    f.setIdle()
    await f.policy.settled(f.root)
    expect(f.phases).toEqual([{ phase: 'applying' }, { phase: 'waiting', position: 2 }, { phase: 'held' }, undefined])
    expect(f.released).toHaveBeenCalledExactlyOnceWith(f.root)
  })

  it('refuses an operation whose application never arrives without contacting the coordinator', async () => {
    const f = fixture(5, undefined, { applicationWaitMs: 10 }), effect = vi.fn()
    f.authorize.mockRejectedValue(new DesktopApplicationRequiredError())
    await expect(f.policy.run(f.execution(), effect)).rejects.toThrow('has not applied')
    expect(effect).not.toHaveBeenCalled()
    expect(f.request).not.toHaveBeenCalled()
    expect(f.policy.activity(f.child, 7)).toBeUndefined()
  })

  it('reports caller cancellation instead of a missing application', async () => {
    const f = fixture(), abort = new AbortController()
    f.authorize.mockRejectedValue(new DesktopApplicationRequiredError())
    const run = f.policy.run(f.execution(f.child, abort.signal), vi.fn())
    const refused = expect(run).rejects.toThrow('stopped by user')
    await vi.waitFor(() => { expect(f.policy.activity(f.child, 7)).toEqual({ phase: 'applying' }) })
    abort.abort(new Error('stopped by user'))
    await refused
  })

  it.each(['applying', 'waiting'] as const)('lets a participant decline while %s, before the application is withdrawn', async (phase) => {
    const f = fixture()
    if (phase === 'applying') f.authorize.mockRejectedValue(new DesktopApplicationRequiredError())
    else f.request.mockImplementationOnce(async () => ({ status: 'queued', queueId: 'q', position: 1 }))
    f.confirmation.set.mockImplementation(async () => { expect(f.released).toHaveBeenCalledOnce(); return f.user })
    const run = f.policy.run(f.execution(), vi.fn())
    const refused = expect(run).rejects.toThrow('declined this desktop request')
    await vi.waitFor(() => { expect(f.policy.activity(f.child, 7)?.phase).toBe(phase) })
    await f.save(false)
    await refused
    expect(f.actions()).toEqual(phase === 'waiting' ? ['cancel'] : [])
  })

  it('keeps another participant’s request when an unrelated account withdraws', async () => {
    const f = fixture(5), effect = vi.fn(async () => 1)
    f.authorize.mockRejectedValueOnce(new DesktopApplicationRequiredError())
    const run = f.policy.run(f.execution(), effect)
    await vi.waitFor(() => { expect(f.policy.activity(f.child, 7)).toEqual({ phase: 'applying' }) })
    f.participates.mockReturnValue(false)
    await f.save(false)
    expect(f.confirmation.set).toHaveBeenCalledOnce()
    await f.save(true)
    await expect(run).resolves.toBe(1)
  })

  it('releases an unused lease while the conversation is still running and measures disuse from the last operation', async () => {
    const f = fixture(60_000, undefined, { idleMs: 40 })
    await f.policy.run(f.execution(), async () => 1)
    await new Promise((resolve) => { setTimeout(resolve, 25) })
    await f.policy.run(f.execution(), async () => 2)
    await new Promise((resolve) => { setTimeout(resolve, 25) })
    expect(f.actions()).toEqual(['acquire'])
    await vi.waitFor(() => { expect(f.actions()).toEqual(['acquire', 'release']) })
    await expect(f.policy.run(f.execution(), async () => 3)).resolves.toBe(3)
    expect(f.actions()).toEqual(['acquire', 'release', 'acquire'])
  })

  it('marks only driver activity as use when it renews the lease', async () => {
    const f = fixture(5), entered = deferred<undefined>(), finish = deferred<undefined>()
    const flags = () => f.calls.filter(call => call.action === 'heartbeat').map(call => (call.body as { active: boolean }).active)
    const run = f.policy.run(f.execution(), async () => { entered.resolve(undefined); await finish.promise })
    await entered.promise
    await vi.waitFor(() => { expect(flags().length).toBeGreaterThan(2) })
    expect(new Set(flags())).toEqual(new Set([true]))
    finish.resolve(undefined)
    await run
    f.calls.length = 0
    await vi.waitFor(() => { expect(flags()).toContain(false) })
    expect(flags()).not.toContain(true)
  })

  it('releases at once when an application expires between operations and asks again on the next one', async () => {
    const f = fixture(5)
    await f.policy.run(f.execution(), async () => 1)
    f.authorize.mockRejectedValueOnce(new DesktopApplicationRequiredError())
    await vi.waitFor(() => { expect(f.actions()).toEqual(['acquire', 'release']) })
    await expect(f.policy.run(f.execution(), async () => 2)).resolves.toBe(2)
  })

  it('exposes the root and reads an application through the deployment controller', async () => {
    const f = fixture()
    expect(f.policy.root(f.child)).toBe(f.root)
    expect(await f.policy.confirmation!.read(f.child, f.signal)).toEqual({ userId: 7 })
    const bare = new GatewayDesktopPolicy({ root: agent => agent, authorize: f.authorize, request: f.request, idle: () => true,
      participates: () => true, changed: () => {}, released: () => {}, background: () => {} },
    { pollMs: 1, cleanupMs: 1, idleMs: 1, applicationWaitMs: 1 })
    expect(bare.confirmation).toBeUndefined()
  })

  it.each(['cancelled', 'unknown'] as const)('explains a request that the coordinator no longer knows (%s)', async (status) => {
    const f = fixture()
    f.request.mockImplementationOnce(async () => ({ status }))
    await expect(f.policy.run(f.execution(), vi.fn())).rejects.toThrow('ended before it was granted')
  })

  it('explains a request that expired in the queue', async () => {
    const f = fixture(5)
    f.request.mockImplementationOnce(async () => ({ status: 'queued', queueId: 'q', position: 1 })).mockImplementationOnce(async () => ({ status: 'expired' }))
    await expect(f.policy.run(f.execution(), vi.fn())).rejects.toThrow('stayed in use by another conversation')
  })

  it.each(['allow', 'refuse'] as const)('renews with the active caller scope after a superseded actor response (%s)', async (response) => {
    const context = new AsyncLocalStorage<string>()
    let rootIdentity = 'A'
    const bindings: Array<{ source: 'caller' | 'root'; identity: string | undefined }> = []
    const bind: NonNullable<DesktopExecutionHost['bind']> = (_agent, source) => {
      const identity = source === 'caller' ? context.getStore() : rootIdentity
      bindings.push({ source, identity })
      return operation => context.run(identity ?? 'missing', operation)
    }
    const f = fixture(5, bind)
    const oldMonitor = Promise.withResolvers<undefined>(), oldReply = Promise.withResolvers<undefined>()
    const activeB = Promise.withResolvers<undefined>(), finishB = Promise.withResolvers<undefined>()
    const renewedB = Promise.withResolvers<undefined>()
    let delayOld = false, heldOld = false, refusedOld = false
    f.authorize.mockImplementation(async () => {
      const identity = context.getStore()
      if (identity === 'A' && delayOld && !heldOld) {
        heldOld = true
        oldMonitor.resolve(undefined)
        await oldReply.promise
        refusedOld = true
        if (response === 'refuse') throw new Error('A qualification was revoked')
      }
      if (identity === 'B' && refusedOld) renewedB.resolve(undefined)
    })
    await context.run('A', () => f.policy.run(f.execution(), async () => 'A result'))
    delayOld = true
    await oldMonitor.promise
    rootIdentity = 'B'
    let signalB: AbortSignal | undefined
    const next = context.run('B', () => f.policy.run(f.execution(), async (signal) => {
      signalB = signal
      activeB.resolve(undefined)
      await finishB.promise
      return context.getStore()
    }))
    try {
      await activeB.promise
      oldReply.resolve(undefined)
      await renewedB.promise
      expect(signalB?.aborted).toBe(false)
      finishB.resolve(undefined)
      expect(await next).toBe('B')
      expect(bindings).toEqual([
        { source: 'caller', identity: 'A' }, { source: 'root', identity: 'A' },
        { source: 'caller', identity: 'B' }, { source: 'root', identity: 'B' },
      ])
    } finally {
      oldReply.resolve(undefined)
      finishB.resolve(undefined)
      await next.catch(() => {})
      f.setIdle()
      await f.policy.settled(f.root)
    }
  })

  it('retains one grant across calls and releases only when the root settles', async () => {
    const f = fixture()
    await expect(f.policy.run(f.execution(), async () => 'first')).resolves.toBe('first')
    await f.policy.settled(f.root)
    expect(f.calls.map(call => call.action)).toEqual(['acquire', 'heartbeat', 'heartbeat'])
    await f.policy.run(f.execution(f.root), async () => 'second')
    expect(f.calls.filter(call => call.action === 'acquire')).toHaveLength(1)
    f.setIdle()
    await f.policy.settled(f.root)
    expect(f.calls.at(-1)).toMatchObject({ agent: f.root, action: 'release', body: { grantId: 'grant-1' } })
    await f.policy.settled(f.root)
    expect(f.calls.filter(call => call.action === 'release')).toHaveLength(1)
  })

  it('serializes concurrent child effects while sharing the root lease', async () => {
    const f = fixture(), entered = deferred<undefined>(), finish = deferred<undefined>()
    const first = f.policy.run(f.execution(), async () => { entered.resolve(undefined); await finish.promise; return 1 })
    await entered.promise
    const effect = vi.fn(async () => 2)
    const second = f.policy.run(f.execution(f.root), effect)
    f.setIdle()
    await f.policy.settled(f.root)
    expect(effect).not.toHaveBeenCalled()
    expect(f.calls.some(call => call.action === 'release')).toBe(false)
    finish.resolve(undefined)
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2])
    expect(f.calls.filter(call => call.action === 'acquire')).toHaveLength(1)
    expect(f.calls.at(-1)?.action).toBe('release')
  })

  it('waits for an earlier cleanup before reacquiring the same root', async () => {
    const f = fixture(), releasing = deferred<undefined>(), release = deferred<undefined>()
    await f.policy.run(f.execution(), async () => 1)
    f.setIdle()
    f.request.mockImplementationOnce(async () => { releasing.resolve(undefined); await release.promise; return {} })
    const closing = f.policy.settled(f.root)
    await releasing.promise
    const effect = vi.fn(async () => 2)
    const next = f.policy.run(f.execution(), effect)
    expect(effect).not.toHaveBeenCalled()
    release.resolve(undefined)
    await closing
    await expect(next).resolves.toBe(2)
    expect(f.calls.filter(call => call.action === 'acquire')).toHaveLength(2)
  })

  it('rejects ownership changed while waiting for the coordinator', async () => {
    const f = fixture(), effect = vi.fn()
    f.request.mockImplementationOnce(async () => { f.rootOf.mockReturnValue(f.child); return f.granted })
    await expect(f.policy.run(f.execution(), effect)).rejects.toThrow('ownership changed')
    expect(effect).not.toHaveBeenCalled()
    expect(f.calls.at(-1)?.action).toBe('release')
  })

  it('refuses further effects when renewal is lost between driver calls', async () => {
    const f = fixture(5), lost = deferred<undefined>()
    await f.policy.run(f.execution(), async () => 1)
    f.request.mockImplementationOnce(async () => { lost.resolve(undefined); return { status: 'lost' } })
    await lost.promise
    const effect = vi.fn()
    await vi.waitFor(() => { expect(f.actions()).toEqual(['acquire', 'release']) })
    await expect(f.policy.run(f.execution(), effect)).rejects.toThrow('stopping or lost')
    expect(effect).not.toHaveBeenCalled()
    await expect(f.policy.run(f.execution(), async () => 'recovered')).resolves.toBe('recovered')
  })

  it('waits for queue admission and rechecks authority before the effect', async () => {
    const f = fixture(5)
    f.request.mockImplementationOnce(async () => ({ status: 'queued', queueId: 'q1', position: 1 }))
    f.setIdle()
    const effect = vi.fn(async () => 'effect')
    await expect(f.policy.run(f.execution(), effect)).resolves.toBe('effect')
    expect(f.calls.some(call => call.action === 'status')).toBe(true)
    expect(f.authorize).toHaveBeenCalledTimes(3)
    expect(effect).toHaveBeenCalledOnce()
  })

  it('cancels a queued request without entering the driver', async () => {
    const f = fixture(60_000), entered = deferred<undefined>(), abort = new AbortController()
    f.request.mockImplementationOnce(async () => { entered.resolve(undefined); return { status: 'queued', queueId: 'q1', position: 1 } })
    const effect = vi.fn()
    const run = f.policy.run(f.execution(f.child, abort.signal), effect)
    const refused = expect(run).rejects.toThrow()
    await entered.promise
    abort.abort(new Error('request cancelled'))
    await refused
    expect(effect).not.toHaveBeenCalled()
    expect(f.calls.at(-1)).toMatchObject({ agent: f.root, action: 'cancel' })
  })

  it('keeps uncertain cancelled input stopping until the coordinator receives independent drainage proof', async () => {
    const f = fixture(), entered = deferred<undefined>(), finish = deferred<undefined>(), abort = new AbortController()
    const run = f.policy.run(f.execution(f.child, abort.signal), async (signal) => {
      entered.resolve(undefined)
      await finish.promise
      expect(signal.aborted).toBe(true)
      return 'late result'
    })
    const refused = expect(run).rejects.toThrow('cancelled')
    await entered.promise
    abort.abort(new Error('cancelled'))
    expect(f.calls.some(call => call.action === 'stop')).toBe(false)
    finish.resolve(undefined)
    await refused
    expect(f.calls.at(-1)?.action).toBe('stop')
    expect(f.calls.some(call => call.action === 'release' || call.action === 'confirm-stopped')).toBe(false)
  })

  it('does not publish output after permission is withdrawn during the effect', async () => {
    const f = fixture()
    await expect(f.policy.run(f.execution(), async () => {
      f.authorize.mockRejectedValue(new Error('permission revoked'))
      return 'sensitive output'
    })).rejects.toThrow('permission revoked')
    expect(f.calls.at(-1)?.action).toBe('stop')
  })

  it('rejects a revoked lease before entering the next effect', async () => {
    const f = fixture()
    await f.policy.run(f.execution(), async () => undefined)
    f.request.mockImplementationOnce(async () => ({ status: 'stopping' }))
    const effect = vi.fn()
    await expect(f.policy.run(f.execution(), effect)).rejects.toThrow('stopping or lost')
    expect(effect).not.toHaveBeenCalled()
  })

  it('renews long-running effects and propagates a lost lease to the driver signal', async () => {
    const f = fixture(5), entered = deferred<undefined>(), lost = deferred<undefined>()
    let heartbeats = 0
    f.request.mockImplementation(async (agent, action, body) => {
      f.calls.push({ agent, action, body })
      if (action === 'acquire') return f.granted
      if (action === 'heartbeat') return { status: ++heartbeats === 1 ? 'held' : 'lost' }
      return {}
    })
    const run = f.policy.run(f.execution(), async (signal) => {
      entered.resolve(undefined)
      signal.addEventListener('abort', () => { lost.resolve(undefined) }, { once: true })
      await lost.promise
      return 'late'
    })
    const refused = expect(run).rejects.toThrow('stopping or lost')
    await entered.promise
    await refused
    expect(f.calls.at(-1)?.action).toBe('stop')
  })

  it('refuses changed ownership and malformed admission without invoking the driver', async () => {
    const f = fixture(), effect = vi.fn()
    f.rootOf.mockReturnValueOnce(f.root).mockReturnValueOnce(f.child)
    await expect(f.policy.run(f.execution(), effect)).rejects.toThrow('ownership changed')
    expect(effect).not.toHaveBeenCalled()
    f.request.mockImplementationOnce(async () => ({ status: 'granted', grantId: 'g', fencing: 0, grantTtlMs: 0 }))
    await expect(f.policy.run(f.execution(), effect)).rejects.toThrow()
    expect(effect).not.toHaveBeenCalled()
    expect(f.calls.at(-1)?.action).toBe('cancel')
  })

  it('preserves admission failure without sending cleanup for an unrequested lease', async () => {
    const f = fixture(), effect = vi.fn()
    f.authorize.mockRejectedValueOnce(new Error('qualification denied'))
    f.request.mockRejectedValue(new Error('coordinator unavailable'))
    await expect(f.policy.run(f.execution(), effect)).rejects.toThrow('qualification denied')
    expect(effect).not.toHaveBeenCalled()
    expect(f.request).not.toHaveBeenCalled()
  })

  it('rejects missing callers and new work after disposal', async () => {
    const f = fixture(), effect = vi.fn()
    await expect(f.policy.run({ signal: new AbortController().signal } as ToolExecution, effect)).rejects.toThrow('unavailable')
    await expect(f.policy.run(f.execution(f.root, AbortSignal.abort()), effect)).rejects.toThrow()
    await f.policy.dispose()
    await expect(f.policy.run(f.execution(), effect)).rejects.toThrow('unavailable')
    expect(effect).not.toHaveBeenCalled()
  })

  it('waits for active driver settlement when the provider is disposed', async () => {
    const f = fixture(), entered = deferred<undefined>(), finish = deferred<undefined>()
    const run = f.policy.run(f.execution(), async () => { entered.resolve(undefined); await finish.promise })
    const refused = expect(run).rejects.toThrow('policy stopped')
    await entered.promise
    const dispose = f.policy.dispose()
    expect(f.calls.some(call => call.action === 'stop')).toBe(false)
    finish.resolve(undefined)
    await Promise.all([dispose, refused])
    expect(f.calls.filter(call => call.action === 'stop')).toHaveLength(1)
  })
})
