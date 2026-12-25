import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import AgentRegistry, { agentCarrier } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import TerminalSessionService, { TerminalBackendCleanupError, TerminalError, TerminalSessionId } from '@deepseek-ai/dsh-terminal'
import type {
  TerminalBackend,
  TerminalBackendSession,
  TerminalReadRequest,
  TerminalSendOperation,
  TerminalSendRequest,
  TerminalSessionId as TerminalSessionIdType,
  TerminalSessionStatus,
  TerminalSignal,
} from '@deepseek-ai/dsh-terminal'
import { unsupportedInbox } from '@deepseek-ai/dsh-agent-loop-testkit'

const agentScopeDisposers = new WeakMap<Agent, () => Promise<void>>()
const ptyServiceDisposers = new WeakMap<Context, () => Promise<void>>()

function stubAgent(ctx: Context, rawId: string): Agent {
  const id = SessionId(rawId)
  const scopeFiber = ctx.plugin(() => {})
  const session = Session.create(id)
  const agent: Agent = {
    id,
    options: {},
    session,
    inbox: unsupportedInbox(),
    status: 'idle',
    ctx: scopeFiber.ctx,
    send: () => {},
    followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {},
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  agentScopeDisposers.set(agent, async () => { await scopeFiber.dispose() })
  return agent
}

async function disposeAgentScope(agent: Agent): Promise<void> {
  const dispose = agentScopeDisposers.get(agent)
  if (dispose === undefined) throw new Error('missing agent scope')
  await dispose()
}

class StubSession implements TerminalBackendSession {
  readonly motd = 'stub ready'
  readonly pid = 123
  closed: string[] = []
  statusValue: TerminalSessionStatus = { kind: 'running' }
  operation: TerminalSendOperation | undefined
  rejectSend = false
  rejectClose = false
  closeGate: PromiseWithResolvers<undefined> | undefined

  startSend(_request: TerminalSendRequest): TerminalSendOperation {
    if (this.rejectSend) {
      return { done: Promise.reject(new Error('send failed')), readOutput: () => ({ delta: '', truncated: false }), cancel: () => false }
    }
    let settle!: () => void
    let settled = false
    const done = new Promise<void>((resolve) => { settle = resolve }).then(() => ({
      viewport: 'done',
      waitReason: 'stdin_read' as const,
      sessionStatus: this.statusValue,
      truncated: false,
    }))
    const operation: TerminalSendOperation = {
      done,
      readOutput: () => ({ delta: 'delta', truncated: false }),
      cancel: () => {
        if (settled) return false
        settled = true
        settle()
        return true
      },
    }
    this.operation = operation
    return operation
  }

  read(request: TerminalReadRequest) {
    return { text: `${request.offset ?? 0}:${request.count ?? 0}`, totalLines: 1, lineBegin: 0, lineEnd: 1, truncated: false }
  }

  async signal(signal: TerminalSignal) {
    return { delivered: true as const, targetPgid: signal === 'SIGINT' ? 12 : 13 }
  }

  status(): TerminalSessionStatus {
    return this.statusValue
  }

  async close(reason: string): Promise<void> {
    this.closed.push(reason)
    if (this.rejectClose) throw new Error('close failed')
    if (this.closeGate !== undefined) await this.closeGate.promise
    this.statusValue = { kind: 'exited', exitCode: 0, signal: null }
    this.operation?.cancel()
  }
}

function backend(type = 'stub') {
  const sessions: StubSession[] = []
  const provider: TerminalBackend = {
    type,
    async spawn() {
      const session = new StubSession()
      sessions.push(session)
      return session
    },
  }
  return { provider, sessions }
}

async function harness() {
  const ctx = new Context()
  await ctx.plugin(AgentRegistry)
  const fiber = await ctx.plugin(TerminalSessionService)
  ptyServiceDisposers.set(ctx, async () => { await fiber.dispose() })
  return ctx
}

async function disposeTerminalSessionService(ctx: Context): Promise<void> {
  const dispose = ptyServiceDisposers.get(ctx)
  if (dispose === undefined) throw new Error('missing PTY service fiber')
  await dispose()
}

describe('TerminalSessionService backend registry', () => {
  it('withdraws pending setup and joins rollback when its backend plugin leaves', async () => {
    const ctx = await harness(), owner = stubAgent(ctx, 'withdrawn-terminal-backend')
    await ctx.agents.register(owner)
    const entered = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<StubSession>()
    const session = new StubSession()
    const backendOwner = await ctx.plugin({ inject: ['terminals'], apply(scope: Context) {
      scope.terminals.registerBackend({ type: 'withdrawn', async spawn(spec) {
        if (spec.signal === undefined) throw new Error('Terminal setup has no lifetime signal')
        entered.resolve(spec.signal)
        return release.promise
      } })
    } })
    const pending = ctx.terminals.spawn(owner, { type: 'withdrawn', name: 'pending' })
    const outcome = Promise.allSettled([pending])
    const signal = await entered.promise
    let stopped = false
    const stopping = backendOwner.dispose().then(() => { stopped = true })
    try {
      await setImmediate()
      expect(signal.aborted).toBe(true)
      expect(stopped).toBe(false)
      release.resolve(session)
      await expect(pending).rejects.toMatchObject({ code: 'NO_BACKEND' })
      await stopping
      expect(session.closed).toHaveLength(1)
      expect(ctx.terminals.list(owner)).toEqual([])
    } finally { release.resolve(session); await outcome; await stopping; await ctx.fiber.dispose() }
  })

  it('preserves the id brand and disposes exact backend contributions', async () => {
    expectTypeOf(TerminalSessionId('pty-1')).toEqualTypeOf<TerminalSessionIdType>()
    const ctx = await harness()
    const first = backend()
    const dispose = ctx.terminals.registerBackend(first.provider)
    expect(ctx.terminals.listBackends()).toEqual(['stub'])
    expect(() => ctx.terminals.registerBackend(backend().provider)).toThrow(TerminalError)
    const internal = ctx.terminals as unknown as { backends: Map<string, { backend: TerminalBackend }> }
    internal.backends.set('stub', { backend: backend('replacement').provider })
    await dispose()
    expect(ctx.terminals.listBackends()).toEqual(['stub'])
    internal.backends.clear()
  })

  it('reports withdrawal rollback failure while retaining the exact owner activity', async () => {
    const ctx = await harness(), owner = stubAgent(ctx, 'failed-backend-rollback')
    await ctx.agents.register(owner)
    const ready = [Promise.withResolvers<StubSession>(), Promise.withResolvers<StubSession>()]
    const good = new StubSession(), failed = new StubSession()
    failed.rejectClose = true
    let count = 0
    const withdraw = ctx.terminals.registerBackend({ type: 'withdrawn', spawn: () => ready[count++]!.promise })
    const pending = [ctx.terminals.spawn(owner, { type: 'withdrawn' }), ctx.terminals.spawn(owner, { type: 'withdrawn' })]
    const outcomes = Promise.allSettled(pending)
    const stopping = expect(withdraw()).rejects.toMatchObject({
      message: 'failed to roll back withdrawn PTY backend setup',
      errors: [expect.objectContaining({ message: 'close failed' })],
    })
    ready[0]!.resolve(good)
    ready[1]!.resolve(failed)
    await stopping
    await expect(withdraw()).rejects.toThrow('failed to roll back withdrawn PTY backend setup')
    const results = await outcomes
    expect(results[0]).toMatchObject({ status: 'rejected', reason: { code: 'NO_BACKEND' } })
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { message: 'PTY spawn and rollback both failed' } })
    expect(ctx.terminals.list(owner)).toEqual([])
    expect(ctx.terminals.hasOwnerActivity(owner)).toBe(true)
    const internal = ctx.terminals as unknown as { disposeOwned(owner: Agent): Promise<void> }
    await expect(internal.disposeOwned(owner)).rejects.toThrow('failed to clean up PTY lifecycle')
    await ctx.fiber.dispose()
  })

  it('joins backend withdrawal already started by its owning plugin', async () => {
    const ctx = await harness(), owner = stubAgent(ctx, 'concurrent-backend-withdrawal')
    await ctx.agents.register(owner)
    const ready = Promise.withResolvers<StubSession>(), session = new StubSession()
    const aborted = Promise.withResolvers<undefined>()
    let withdraw!: () => Promise<void>
    const backendOwner = await ctx.plugin({ inject: ['terminals'], apply(scope: Context) {
      withdraw = scope.terminals.registerBackend({ type: 'held', spawn: ({ signal }) => {
        if (signal === undefined) throw new Error('Terminal setup has no lifetime signal')
        signal.addEventListener('abort', () => { aborted.resolve(undefined) }, { once: true })
        return ready.promise
      } })
    } })
    const pending = ctx.terminals.spawn(owner, { type: 'held' })
    const outcome = Promise.allSettled([pending])
    const stopping = backendOwner.dispose()
    await aborted.promise
    let joined = false
    const concurrent = withdraw().then(() => { joined = true })
    try {
      await setImmediate()
      expect(joined).toBe(false)
      ready.resolve(session)
      await expect(pending).rejects.toMatchObject({ code: 'NO_BACKEND' })
      await Promise.all([stopping, concurrent])
      expect(joined).toBe(true)
      expect(session.closed).toHaveLength(1)
    } finally { ready.resolve(session); await outcome; await Promise.allSettled([stopping, concurrent]); await ctx.fiber.dispose() }
  })

  it('admits the replacement backend without releasing a draining owner name early', async () => {
    const ctx = await harness(), owner = stubAgent(ctx, 'replacement-backend')
    await ctx.agents.register(owner)
    const ready = Promise.withResolvers<StubSession>(), previous = new StubSession()
    const withdraw = ctx.terminals.registerBackend({ type: 'replaceable', spawn: () => ready.promise })
    const pending = ctx.terminals.spawn(owner, { type: 'replaceable', name: 'main' })
    const rejection = expect(pending).rejects.toMatchObject({ code: 'NO_BACKEND' })
    const stopping = withdraw()
    const replacement = backend('replaceable')
    ctx.terminals.registerBackend(replacement.provider)
    try {
      await expect(ctx.terminals.spawn(owner, { type: 'replaceable', name: 'main' })).rejects.toMatchObject({ code: 'DUPLICATE_NAME' })
      const other = await ctx.terminals.spawn(owner, { type: 'replaceable', name: 'other' })
      ready.resolve(previous)
      await rejection
      await stopping
      expect(ctx.terminals.list(owner).map(session => session.sessionId)).toEqual([other.sessionId])
      const next = await ctx.terminals.spawn(owner, { type: 'replaceable', name: 'main' })
      expect(next.sessionId).not.toBe(other.sessionId)
      expect(previous.closed).toHaveLength(1)
      expect(replacement.sessions.every(session => session.closed.length === 0)).toBe(true)
    } finally { ready.resolve(previous); await rejection; await stopping; await ctx.fiber.dispose() }
  })

  it('rejects empty backend types', async () => {
    const ctx = await harness()
    expect(() => ctx.terminals.registerBackend(backend('').provider)).toThrow('must be non-empty')
  })
})

describe('TerminalSessionService ownership and lifecycle', () => {
  it.each(['motd', 'pid', 'status'] as const)('rolls back an unreadable initial %s before reusing the owner name', async (field) => {
    const ctx = await harness(), owner = stubAgent(ctx, 'unreadable-initial-session')
    await ctx.agents.register(owner)
    const session = new StubSession()
    const gate = Promise.withResolvers<undefined>()
    session.closeGate = gate
    const fault = new Error(`unable to read initial ${field}`)
    const fail = (): never => { throw fault }
    if (field === 'status') session.status = fail
    else Object.defineProperty(session, field, { get: fail })
    const request = { type: 'extension', name: 'main' }
    let attempts = 0
    ctx.terminals.registerBackend({ type: request.type, spawn: () => Promise.resolve(++attempts === 1 ? session : new StubSession()) })
    let settled = false
    const outcome = Promise.allSettled([ctx.terminals.spawn(owner, request)]).finally(() => { settled = true })
    try {
      await setImmediate()
      expect(session.closed).toEqual(['PTY spawn rolled back'])
      expect(settled).toBe(false)
      expect(ctx.terminals.list(owner)).toEqual([])
      expect(ctx.bail(agentCarrier(owner), 'agent/idle-release-check', { agent: owner })).toBe('busy')
      await expect(ctx.terminals.spawn(owner, request)).rejects.toMatchObject({ code: 'DUPLICATE_NAME' })
      gate.resolve(undefined)
      expect(await outcome).toEqual([{ status: 'rejected', reason: fault }])
      expect(ctx.terminals.hasOwnerActivity(owner)).toBe(false)
      expect(ctx.bail(agentCarrier(owner), 'agent/idle-release-check', { agent: owner })).toBeUndefined()
      const retry = await ctx.terminals.spawn(owner, request)
      expect(retry).toMatchObject({ name: 'main', pid: 123, motd: 'stub ready', status: { kind: 'running' } })
      expect(ctx.terminals.list(owner).map(row => row.sessionId)).toEqual([retry.sessionId])
      await ctx.terminals.kill(owner, retry.sessionId)
      expect(session.closed).toHaveLength(1)
    } finally {
      gate.resolve(undefined)
      await outcome
      await ctx.fiber.dispose()
    }
  })

  it('honors cancellation during the initial status read without publishing the session', async () => {
    const ctx = await harness(), owner = stubAgent(ctx, 'cancel-initial-status')
    await ctx.agents.register(owner)
    const controller = new AbortController(), reason = new Error('open cancelled')
    const session = new StubSession()
    session.status = () => { controller.abort(reason); return session.statusValue }
    ctx.terminals.registerBackend({ type: 'extension', spawn: () => Promise.resolve(session) })
    try {
      await expect(ctx.terminals.spawn(owner, { type: 'extension' }, controller.signal)).rejects.toBe(reason)
      expect(ctx.terminals.list(owner)).toEqual([])
      expect(session.closed).toEqual(['PTY spawn rolled back'])
      expect(ctx.terminals.hasOwnerActivity(owner)).toBe(false)
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps a failed initial observation and failed rollback visible to their owners', async () => {
    const ctx = await harness(), owner = stubAgent(ctx, 'initial-status-and-rollback')
    await ctx.agents.register(owner)
    const session = new StubSession(), fault = new Error('initial status unavailable')
    session.status = () => { throw fault }
    session.rejectClose = true
    const withdraw = ctx.terminals.registerBackend({ type: 'extension', spawn: () => Promise.resolve(session) })
    try {
      await expect(ctx.terminals.spawn(owner, { type: 'extension' })).rejects.toMatchObject({
        message: 'PTY spawn and rollback both failed',
        errors: [fault, expect.objectContaining({ message: 'close failed' })],
      })
      expect(ctx.terminals.list(owner)).toEqual([])
      expect(ctx.terminals.hasOwnerActivity(owner)).toBe(true)
      await expect(withdraw()).rejects.toThrow('failed to roll back withdrawn PTY backend setup')
      const internal = ctx.terminals as unknown as { disposeOwned(owner: Agent): Promise<void> }
      await expect(internal.disposeOwned(owner)).rejects.toThrow('failed to clean up PTY lifecycle')
      expect(session.closed).toEqual(['PTY spawn rolled back'])
    } finally { await ctx.fiber.dispose() }
  })

  it('rolls back setup when Session removal reserves its owner before publication', async () => {
    const ctx = await harness(), owner = stubAgent(ctx, 'reserved-during-startup')
    await ctx.agents.register(owner)
    const ready = Promise.withResolvers<StubSession>(), session = new StubSession()
    ctx.terminals.registerBackend({ type: 'deferred', spawn: () => ready.promise })
    const pending = ctx.terminals.spawn(owner, { type: 'deferred' })
    try {
      using _removal = ctx.agents.reserveRemoval([owner.id])
      ready.resolve(session)
      await expect(pending).rejects.toMatchObject({ code: 'OWNER_NOT_LIVE' })
      expect(session.closed).toEqual(['PTY spawn rolled back'])
      expect(ctx.terminals.hasOwnerActivity(owner)).toBe(false)
    } finally { ready.resolve(session); await ctx.fiber.dispose() }
  })
  it('vetoes idle release from allocation through close and refuses a new terminal during removal', async () => {
    const ctx = await harness(), owner = stubAgent(ctx, 'purge-terminal')
    await ctx.agents.register(owner)
    const ready = Promise.withResolvers<TerminalBackendSession>(), session = new StubSession()
    ctx.terminals.registerBackend({ type: 'deferred', spawn: () => ready.promise })
    try {
      const spawning = ctx.terminals.spawn(owner, { type: 'deferred' })
      expect(ctx.bail(agentCarrier(owner), 'agent/idle-release-check', { agent: owner })).toBe('busy')
      ready.resolve(session)
      const created = await spawning
      expect(ctx.bail(agentCarrier(owner), 'agent/idle-release-check', { agent: owner })).toBe('busy')
      await ctx.terminals.kill(owner, created.sessionId)
      expect(ctx.bail(agentCarrier(owner), 'agent/idle-release-check', { agent: owner })).toBeUndefined()
      using _removal = ctx.agents.reserveRemoval([owner.id])
      await expect(ctx.terminals.spawn(owner, { type: 'deferred' })).rejects.toMatchObject({ code: 'OWNER_NOT_LIVE' })
    } finally { ready.resolve(session); await ctx.fiber.dispose() }
  })

  it('suspends access to published terminals during removal and resumes it when the reservation is released', async () => {
    const ctx = await harness(), owner = stubAgent(ctx, 'reserved-terminal')
    await ctx.agents.register(owner)
    const b = backend()
    ctx.terminals.registerBackend(b.provider)
    try {
      const { sessionId } = await ctx.terminals.spawn(owner, { type: 'stub' })
      {
        using _removal = ctx.agents.reserveRemoval([owner.id])
        expect(() => ctx.terminals.startSend(owner, sessionId, { text: 'pwd', submit: true })).toThrow(expect.objectContaining({ code: 'OWNER_NOT_LIVE' }))
        expect(() => ctx.terminals.read(owner, sessionId)).toThrow(expect.objectContaining({ code: 'OWNER_NOT_LIVE' }))
        expect(() => ctx.terminals.signal(owner, sessionId, 'SIGINT')).toThrow(expect.objectContaining({ code: 'OWNER_NOT_LIVE' }))
        await expect(ctx.terminals.kill(owner, sessionId)).rejects.toMatchObject({ code: 'OWNER_NOT_LIVE' })
        expect(ctx.terminals.list(owner)).toEqual([])
        expect(ctx.terminals.hasOwnerActivity(owner)).toBe(true)
        expect(b.sessions[0]?.operation).toBeUndefined()
        expect(b.sessions[0]?.closed).toEqual([])
      }
      expect(ctx.terminals.read(owner, sessionId).text).toBe('0:0')
      expect(ctx.terminals.list(owner)).toHaveLength(1)
    } finally { await ctx.fiber.dispose() }
  })

  it('publishes only after spawn and fences every operation to the exact owner', async () => {
    const ctx = await harness()
    const b = backend()
    ctx.terminals.registerBackend(b.provider)
    const owner = stubAgent(ctx, 'owner')
    const foreign = stubAgent(ctx, 'foreign')
    await ctx.agents.register(owner)
    await ctx.agents.register(foreign)

    const created = await ctx.terminals.spawn(owner, { type: 'stub', name: 'main', cwd: '/tmp' })
    expect(created).toMatchObject({ sessionId: 'pty-1', name: 'main', type: 'stub', pid: 123, motd: 'stub ready', status: { kind: 'running' } })
    expect(ctx.terminals.hasOwnerActivity(owner)).toBe(true)
    expect(ctx.terminals.list(owner)).toHaveLength(1)
    expect(ctx.terminals.list(foreign)).toEqual([])
    expect(() => ctx.terminals.read(foreign, created.sessionId)).toThrow('belongs to another agent')
    expect(() => ctx.terminals.signal(foreign, created.sessionId, 'SIGINT')).toThrow('belongs to another agent')
    await expect(Promise.resolve().then(() => ctx.terminals.kill(foreign, created.sessionId))).rejects.toThrow('belongs to another agent')
  })

  it('rejects unknown backends, non-live owners, duplicate names, and active sends', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'owner')
    await expect(ctx.terminals.spawn(owner, { type: 'missing' })).rejects.toMatchObject({ code: 'OWNER_NOT_LIVE' })
    await ctx.agents.register(owner)
    await expect(ctx.terminals.spawn(owner, { type: 'missing' })).rejects.toMatchObject({ code: 'NO_BACKEND' })
    const b = backend()
    ctx.terminals.registerBackend(b.provider)
    const created = await ctx.terminals.spawn(owner, { type: 'stub', name: 'main' })
    await expect(ctx.terminals.spawn(owner, { type: 'stub', name: '' })).rejects.toThrow('must be non-empty')
    const aborted = new AbortController()
    const abortReason = new Error('spawn aborted')
    aborted.abort(abortReason)
    await expect(ctx.terminals.spawn(owner, { type: 'stub' }, aborted.signal)).rejects.toBe(abortReason)
    await expect(ctx.terminals.spawn(owner, { type: 'stub', name: 'main' })).rejects.toMatchObject({ code: 'DUPLICATE_NAME' })

    const operation = ctx.terminals.startSend(owner, created.sessionId, { text: 'echo hi', submit: true })
    expect(() => ctx.terminals.startSend(owner, created.sessionId, { text: 'pwd', submit: true })).toThrow(TerminalError)
    expect(operation.readOutput()).toEqual({ delta: 'delta', truncated: false })
    expect(operation.cancel()).toBe(true)
    await operation.done
    const next = ctx.terminals.startSend(owner, created.sessionId, { text: 'pwd', submit: true })
    next.cancel()
    await next.done

    b.sessions[0]!.rejectSend = true
    await expect(ctx.terminals.startSend(owner, created.sessionId, { text: 'bad', submit: true }).done).rejects.toThrow('send failed')
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  it('reserves concurrent names and rolls back a spawn whose owner disappears', async () => {
    const ctx = await harness()
    const gate = Promise.withResolvers<TerminalBackendSession>()
    const session = new StubSession()
    ctx.terminals.registerBackend({ type: 'slow', spawn: () => gate.promise })
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)
    const pending = ctx.terminals.spawn(owner, { type: 'slow', name: 'main' })
    await expect(ctx.terminals.spawn(owner, { type: 'slow', name: 'main' })).rejects.toMatchObject({ code: 'DUPLICATE_NAME' })
    const disposal = disposeAgentScope(owner)
    gate.resolve(session)
    await expect(pending).rejects.toMatchObject({ code: 'OWNER_NOT_LIVE' })
    await disposal
    expect(session.closed).toEqual(['PTY spawn rolled back'])
  })

  it('preserves caller cancellation when a pending backend spawn completes', async () => {
    const ctx = await harness()
    const gate = Promise.withResolvers<TerminalBackendSession>()
    const session = new StubSession()
    ctx.terminals.registerBackend({ type: 'slow', spawn: () => gate.promise })
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)
    const controller = new AbortController()
    const reason = new Error('cancelled by caller')

    const pending = ctx.terminals.spawn(owner, { type: 'slow' }, controller.signal)
    controller.abort(reason)
    gate.resolve(session)

    await expect(pending).rejects.toBe(reason)
    expect(session.closed).toEqual(['PTY spawn rolled back'])
    expect(ctx.agents.get(owner.id)).toBe(owner)
  })

  it('preserves caller cancellation when unpublished rollback fails', async () => {
    const ctx = await harness()
    const gate = Promise.withResolvers<TerminalBackendSession>()
    const session = new StubSession()
    session.rejectClose = true
    ctx.terminals.registerBackend({ type: 'slow', spawn: () => gate.promise })
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)
    const controller = new AbortController()
    const reason = new Error('cancelled by caller')

    const pending = ctx.terminals.spawn(owner, { type: 'slow' }, controller.signal)
    controller.abort(reason)
    gate.resolve(session)

    await expect(pending).rejects.toBe(reason)
    expect(ctx.terminals.hasOwnerActivity(owner)).toBe(true)
    const internal = ctx.terminals as unknown as { disposeAll(): Promise<void> }
    await expect(internal.disposeAll()).rejects.toThrow('failed to clean up PTY lifecycle')
    expect(ctx.terminals.hasOwnerActivity(owner)).toBe(false)
    expect(session.closed).toEqual(['PTY spawn rolled back'])
  })

  it('preserves caller cancellation when a backend rejects in response to it', async () => {
    const ctx = await harness()
    const started = Promise.withResolvers<undefined>()
    const backendFailure = new Error('backend observed cancellation')
    ctx.terminals.registerBackend({
      type: 'abortable',
      spawn: ({ signal }) => new Promise((_resolve, reject) => {
        if (signal === undefined) throw new Error('missing spawn signal')
        started.resolve(undefined)
        signal.addEventListener('abort', () => { reject(backendFailure) }, { once: true })
      }),
    })
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)
    const controller = new AbortController()
    const reason = new Error('cancelled by caller')

    const pending = ctx.terminals.spawn(owner, { type: 'abortable' }, controller.signal)
    await started.promise
    controller.abort(reason)

    await expect(pending).rejects.toBe(reason)
  })

  it.each(['owner', 'service'] as const)('retains caller-triggered backend cleanup failure until %s disposal', async (scope) => {
    const ctx = await harness()
    const started = Promise.withResolvers<undefined>()
    const cleanupFailure = new Error('backend cleanup failed')
    ctx.terminals.registerBackend({
      type: 'cleanup-failing',
      spawn: ({ signal }) => new Promise((_resolve, reject) => {
        if (signal === undefined) throw new Error('missing spawn signal')
        started.resolve(undefined)
        signal.addEventListener('abort', () => {
          reject(new TerminalBackendCleanupError(signal.reason, cleanupFailure))
        }, { once: true })
      }),
    })
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)
    const controller = new AbortController()
    const reason = new Error('cancelled by caller')

    const pending = ctx.terminals.spawn(owner, { type: 'cleanup-failing' }, controller.signal)
    await started.promise
    controller.abort(reason)

    await expect(pending).rejects.toBe(reason)
    expect(ctx.terminals.hasOwnerActivity(owner)).toBe(true)
    const internal = ctx.terminals as unknown as {
      disposeOwned(owner: Agent): Promise<void>
      disposeAll(): Promise<void>
    }
    const disposal = scope === 'owner' ? internal.disposeOwned(owner) : internal.disposeAll()
    await expect(disposal).rejects.toThrow('failed to clean up PTY lifecycle')
    expect(ctx.terminals.hasOwnerActivity(owner)).toBe(false)
  })

  it.each([
    { scope: 'owner', code: 'OWNER_NOT_LIVE' },
    { scope: 'service', code: 'SERVICE_DISPOSING' },
  ] as const)('$scope disposal aborts and awaits unpublished backend setup', async ({ scope, code }) => {
    const ctx = await harness()
    const gate = Promise.withResolvers<TerminalBackendSession>()
    const started = Promise.withResolvers<undefined>()
    const session = new StubSession()
    let backendSignal: AbortSignal | undefined
    ctx.terminals.registerBackend({
      type: 'slow',
      spawn: (spec) => {
        backendSignal = spec.signal
        started.resolve(undefined)
        return gate.promise
      },
    })
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)

    const service = ctx.terminals
    const published = backend()
    service.registerBackend(published.provider)
    const { sessionId } = await service.spawn(owner, { type: 'stub' })
    const pending = service.spawn(owner, { type: 'slow' })
    const pendingFailure = pending.then(
      () => { throw new Error('pending spawn unexpectedly succeeded') },
      (error: unknown) => error,
    )
    await started.promise
    let disposalSettled = false
    const disposal = (scope === 'owner' ? disposeAgentScope(owner) : disposeTerminalSessionService(ctx))
      .then(() => { disposalSettled = true })
    await new Promise(resolve => setTimeout(resolve, 0))
    const signalAbortedBeforeRelease = backendSignal?.aborted ?? false
    const signalReasonBeforeRelease = backendSignal?.reason as unknown
    const disposalSettledBeforeRelease = disposalSettled
    try {
      expect(() => service.startSend(owner, sessionId, { text: 'pwd', submit: true })).toThrow(expect.objectContaining({ code }))
      expect(service.list(owner)).toEqual([])
      expect(published.sessions[0]?.operation).toBeUndefined()
    } finally {
      gate.resolve(session)
      await disposal
    }

    expect(await pendingFailure).toMatchObject({ code })
    expect(published.sessions[0]?.closed).toHaveLength(1)
    expect(signalAbortedBeforeRelease).toBe(true)
    expect(signalReasonBeforeRelease).toMatchObject({ code })
    expect(disposalSettledBeforeRelease).toBe(false)
    expect(session.closed).toEqual(['PTY spawn rolled back'])
  })

  it('reports unpublished rollback failure through service disposal', async () => {
    const ctx = await harness()
    const gate = Promise.withResolvers<TerminalBackendSession>()
    const session = new StubSession()
    session.rejectClose = true
    ctx.terminals.registerBackend({ type: 'slow', spawn: () => gate.promise })
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)

    const pending = ctx.terminals.spawn(owner, { type: 'slow' })
    const pendingFailure = expect(pending).rejects.toThrow('PTY spawn and rollback both failed')
    const internal = ctx.terminals as unknown as { disposeAll(): Promise<void> }
    const disposalFailure = expect(internal.disposeAll()).rejects.toThrow('failed to clean up PTY lifecycle')
    gate.resolve(session)

    await pendingFailure
    await disposalFailure
    expect(session.closed).toEqual(['PTY spawn rolled back'])
  })

  it.each([
    { scope: 'owner', code: 'OWNER_NOT_LIVE' },
    { scope: 'service', code: 'SERVICE_DISPOSING' },
  ] as const)('$scope disposal retains backend-side startup cleanup failure', async ({ scope, code }) => {
    const ctx = await harness()
    const started = Promise.withResolvers<undefined>()
    const cleanupFailure = new Error('backend cleanup failed')
    let backendAbortReason: unknown
    ctx.terminals.registerBackend({
      type: 'cleanup-failing',
      spawn: ({ signal }) => new Promise((_resolve, reject) => {
        if (signal === undefined) throw new Error('missing spawn signal')
        started.resolve(undefined)
        signal.addEventListener('abort', () => {
          backendAbortReason = signal.reason
          reject(new TerminalBackendCleanupError(signal.reason, cleanupFailure))
        }, { once: true })
      }),
    })
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)

    const pending = ctx.terminals.spawn(owner, { type: 'cleanup-failing' })
    await started.promise
    const internal = ctx.terminals as unknown as {
      disposeOwned(owner: Agent): Promise<void>
      disposeAll(): Promise<void>
    }
    const disposal = scope === 'owner' ? internal.disposeOwned(owner) : internal.disposeAll()
    const pendingError = await pending.then(
      () => { throw new Error('pending spawn unexpectedly succeeded') },
      (error: unknown) => error,
    )

    expect(pendingError).toBe(backendAbortReason)
    expect(pendingError).toMatchObject({ code })
    const disposalError = await disposal.then(
      () => { throw new Error('disposal unexpectedly succeeded') },
      (error: unknown) => error,
    )
    expect(disposalError).toMatchObject({ message: 'failed to clean up PTY lifecycle' })
    const rollbackError = (disposalError as AggregateError).errors[0] as unknown
    const cleanupErrors = (rollbackError as AggregateError).errors as unknown[]
    expect(cleanupErrors).toEqual([cleanupFailure])
  })

  it('keeps independent reservations and handles provider failure before publication', async () => {
    const ctx = await harness()
    const firstGate = Promise.withResolvers<TerminalBackendSession>()
    const secondGate = Promise.withResolvers<TerminalBackendSession>()
    let count = 0
    ctx.terminals.registerBackend({
      type: 'slow',
      spawn: () => ++count === 1 ? firstGate.promise : secondGate.promise,
    })
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)
    const first = ctx.terminals.spawn(owner, { type: 'slow', name: 'one' })
    const second = ctx.terminals.spawn(owner, { type: 'slow', name: 'two' })
    firstGate.resolve(new StubSession())
    await first
    secondGate.resolve(new StubSession())
    await second

    ctx.terminals.registerBackend({ type: 'throwing', spawn: () => Promise.reject(new Error('provider failed')) })
    await expect(ctx.terminals.spawn(owner, { type: 'throwing' })).rejects.toThrow('provider failed')

    const controller = new AbortController()
    const b = backend('signaled')
    ctx.terminals.registerBackend(b.provider)
    await ctx.terminals.spawn(owner, { type: 'signaled' }, controller.signal)
  })

  it('omits optional pid metadata when a backend has no process id', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)
    const session = new StubSession()
    Object.defineProperty(session, 'pid', { value: undefined })
    ctx.terminals.registerBackend({ type: 'virtual', spawn: () => Promise.resolve(session) })
    expect(await ctx.terminals.spawn(owner, { type: 'virtual' })).not.toHaveProperty('pid')
  })

  it('reports rollback and close failures without publishing false success', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)
    const failedSpawn = new StubSession()
    failedSpawn.rejectClose = true
    let ownerDisposal = Promise.resolve()
    ctx.terminals.registerBackend({
      type: 'bad-spawn',
      async spawn({ signal }) {
        if (signal === undefined) throw new Error('missing spawn signal')
        ctx.terminals['disposedOwners'].add(owner)
        ownerDisposal = ctx.terminals['disposeOwned'](owner)
        if (!signal.aborted) {
          await new Promise<undefined>((resolve) => {
            signal.addEventListener('abort', () => { resolve(undefined) }, { once: true })
          })
        }
        return failedSpawn
      },
    })
    await expect(ctx.terminals.spawn(owner, { type: 'bad-spawn' })).rejects.toThrow('spawn and rollback both failed')
    await expect(ownerDisposal).rejects.toThrow('failed to clean up PTY lifecycle')

    const nextOwner = stubAgent(ctx, 'next')
    await ctx.agents.register(nextOwner)
    const b = backend('bad-close')
    ctx.terminals.registerBackend(b.provider)
    const created = await ctx.terminals.spawn(nextOwner, { type: 'bad-close' })
    b.sessions[0]!.rejectClose = true
    await expect(ctx.terminals.kill(nextOwner, created.sessionId)).rejects.toThrow('close failed')
    expect(ctx.terminals.list(nextOwner)).toHaveLength(1)
  })

  it('joins an already-running close and refuses new sends while closing', async () => {
    const ctx = await harness()
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)
    const b = backend()
    ctx.terminals.registerBackend(b.provider)
    const created = await ctx.terminals.spawn(owner, { type: 'stub' })
    b.sessions[0]!.closeGate = Promise.withResolvers<undefined>()
    const first = ctx.terminals.kill(owner, created.sessionId)
    expect(() => ctx.terminals.startSend(owner, created.sessionId, { text: '', submit: false })).toThrow('closing')
    const second = ctx.terminals.kill(owner, created.sessionId)
    b.sessions[0]!.closeGate?.resolve(undefined)
    expect(await first).toBe(true)
    expect(await second).toBe(false)
    expect(() => ctx.terminals.read(owner, created.sessionId)).toThrow('unknown PTY')
  })

  it('awaits owner cleanup and removes sessions while backend registration may reload', async () => {
    const ctx = await harness()
    const b = backend()
    const disposeBackend = ctx.terminals.registerBackend(b.provider)
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)
    const created = await ctx.terminals.spawn(owner, { type: 'stub' })
    await disposeBackend()
    expect(ctx.terminals.listBackends()).toEqual([])
    expect(ctx.terminals.read(owner, created.sessionId).text).toBe('0:0')

    await disposeAgentScope(owner)
    expect(b.sessions[0]?.closed).toEqual(['PTY owner disposed'])
    expect(ctx.terminals.list(owner)).toEqual([])
  })

  it('kills idempotently and service disposal closes all owners', async () => {
    const ctx = await harness()
    const b = backend()
    ctx.terminals.registerBackend(b.provider)
    const first = stubAgent(ctx, 'first')
    const second = stubAgent(ctx, 'second')
    await ctx.agents.register(first)
    await ctx.agents.register(second)
    const a = await ctx.terminals.spawn(first, { type: 'stub' })
    await ctx.terminals.spawn(second, { type: 'stub' })
    expect(await ctx.terminals.kill(first, a.sessionId)).toBe(true)
    expect(b.sessions[0]?.closed).toEqual(['model request'])

    const service = ctx.terminals
    await disposeTerminalSessionService(ctx)
    expect(b.sessions[1]?.closed).toEqual(['PTY service disposed'])
    await expect(service.spawn(first, { type: 'stub' })).rejects.toMatchObject({ code: 'SERVICE_DISPOSING' })
  })

  it('aggregates service-disposal close failures after attempting every record', async () => {
    const ctx = await harness()
    const service = ctx.terminals
    const b = backend()
    ctx.terminals.registerBackend(b.provider)
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)
    await ctx.terminals.spawn(owner, { type: 'stub' })
    b.sessions[0]!.rejectClose = true
    const internal = service as unknown as {
      sessions: Map<TerminalSessionIdType, unknown>
      closeRecords(records: unknown[], reason: string): Promise<void>
    }
    const records = [...internal.sessions.values()]
    const firstFailure = expect(internal.closeRecords(records, 'test failure')).rejects.toThrow('failed to close 1 PTY session')
    const joinedFailure = expect(internal.closeRecords(records, 'joined failure')).rejects.toThrow('failed to close 1 PTY session')
    await firstFailure
    await joinedFailure
    b.sessions[0]!.rejectClose = false
    await expect(internal.closeRecords([...internal.sessions.values()], 'retry')).resolves.toBeUndefined()
    expect(b.sessions[0]!.closed).toEqual(['test failure', 'retry'])
    expect(internal.sessions.size).toBe(0)
    await disposeTerminalSessionService(ctx)
    await expect(service.spawn(owner, { type: 'stub' })).rejects.toMatchObject({ code: 'SERVICE_DISPOSING' })
  })

  it('clears registries and runs owner cleanups even when a session close fails', async () => {
    const ctx = await harness()
    const service = ctx.terminals
    const b = backend()
    service.registerBackend(b.provider)
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)
    await service.spawn(owner, { type: 'stub' })
    b.sessions[0]!.rejectClose = true
    const internal = service as unknown as {
      disposeAll(): Promise<void>
      backends: Map<string, unknown>
      ownerCleanups: Map<Agent, unknown>
    }
    // A failed close must not leave registrations behind.
    await expect(internal.disposeAll()).rejects.toThrow('failed to clean up PTY lifecycle')
    expect(internal.backends.size).toBe(0)
    expect(internal.ownerCleanups.size).toBe(0)
  })

  it('runs every detacher and preserves both close and detachment failures', async () => {
    const ctx = await harness()
    const service = ctx.terminals
    const b = backend()
    service.registerBackend(b.provider)
    const owner = stubAgent(ctx, 'owner')
    await ctx.agents.register(owner)
    await service.spawn(owner, { type: 'stub' })
    b.sessions[0]!.rejectClose = true
    const failed = new Error('detach failed')
    const last = vi.fn()
    service['ownerCleanups'].set(stubAgent(ctx, 'first'), () => { throw failed })
    service['ownerCleanups'].set(stubAgent(ctx, 'last'), last)
    const error = await service['disposeAll']().catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors).toEqual(expect.arrayContaining([expect.any(AggregateError), failed]))
    expect(last).toHaveBeenCalledTimes(1)
  })
})

describe('explicit operator control', () => {
  it('refuses input without taking over a non-interactive, empty, exited or closing terminal', async () => {
    const ctx = await harness()
    try {
      const owner = stubAgent(ctx, 'operator-input')
      await ctx.agents.register(owner)
      const operator = 'session-operator' as import('@deepseek-ai/dsh-terminal').TerminalUserId
      const passive = backend()
      const input = vi.fn(async () => {})
      const stub = Object.assign(new StubSession(), { userInput: input })
      await ctx.plugin({ inject: ['terminals'], apply(scope: Context) {
        scope.terminals.registerBackend(passive.provider)
        scope.terminals.registerBackend({ type: 'interactive', async spawn() { return stub } })
      } })
      const plain = await ctx.terminals.spawn(owner, { type: 'stub' })
      await expect(ctx.terminals.userInput(owner, plain.sessionId, operator, 'text')).rejects.toMatchObject({ code: 'FOREIGN_SESSION' })
      const { sessionId } = await ctx.terminals.spawn(owner, { type: 'interactive' })
      await expect(ctx.terminals.userInput(owner, sessionId, operator, '')).rejects.toThrow('Empty terminal input')
      stub.statusValue = { kind: 'exited', exitCode: 0, signal: null }
      await expect(ctx.terminals.userInput(owner, sessionId, operator, 'late')).rejects.toMatchObject({ code: 'SESSION_EXITED' })
      expect(ctx.terminals.interactive(owner, operator)).toMatchObject([{ control: 'agent' }])
      const closing = ctx.terminals.kill(owner, sessionId)
      await expect(ctx.terminals.userInput(owner, sessionId, operator, 'late')).rejects.toMatchObject({ code: 'SESSION_CLOSING' })
      await closing
      expect(input).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('lets the owning Agent keep reading until the same user returns input, signals and closure', async () => {
    const ctx = await harness()
    try {
      const owner = stubAgent(ctx, 'interactive')
      const foreign = stubAgent(ctx, 'other')
      await ctx.agents.register(owner)
      await ctx.agents.register(foreign)
      const operator = 'session-operator' as import('@deepseek-ai/dsh-terminal').TerminalUserId
      const stranger = 'other-operator' as import('@deepseek-ai/dsh-terminal').TerminalUserId
      const stub = new StubSession()
      const gate = Promise.withResolvers<true>()
      const input = vi.fn(async (_text: string) => { await gate.promise })
      await ctx.plugin({ inject: ['terminals'], apply(scope: Context) {
        scope.terminals.registerBackend({ type: 'interactive', async spawn() { return Object.assign(stub, { userInput: input }) } })
      } })
      const { sessionId } = await ctx.terminals.spawn(owner, { type: 'interactive' })
      expect(ctx.terminals.interactive(foreign, operator)).toEqual([])
      expect(ctx.terminals.interactive(owner, operator)).toMatchObject([{ control: 'agent' }])
      expect(ctx.terminals.handBack(owner, sessionId, operator)).toBe(false)
      const sending = ctx.terminals.userInput(owner, sessionId, operator, 'hello\r')
      expect(input).toHaveBeenCalledExactlyOnceWith('hello\r')
      expect(ctx.terminals.list(owner)[0]?.control).toBe('user')
      expect(ctx.terminals.interactive(owner, stranger)).toEqual([])
      expect(() => ctx.terminals.handBack(owner, sessionId, stranger)).toThrow('not available')
      expect(() => ctx.terminals.handBack(owner, sessionId, operator)).toThrow('pending')
      expect(() => ctx.terminals.startSend(owner, sessionId, { text: 'next', submit: true })).toThrow('user control')
      expect(() => ctx.terminals.signal(owner, sessionId, 'SIGINT')).toThrow('user control')
      await expect(ctx.terminals.kill(owner, sessionId)).rejects.toMatchObject({ code: 'USER_CONTROL' })
      expect(ctx.terminals.read(owner, sessionId).text).toBe('0:0')
      gate.resolve(true)
      await sending
      expect(ctx.terminals.handBack(owner, sessionId, operator)).toBe(true)
      await expect(ctx.terminals.signal(owner, sessionId, 'SIGINT')).resolves.toMatchObject({ delivered: true })
      const running = ctx.terminals.startSend(owner, sessionId, { text: 'next', submit: true })
      await expect(ctx.terminals.userInput(owner, sessionId, operator, 'racing')).rejects.toMatchObject({ code: 'SEND_ACTIVE' })
      running.cancel()
      await running.done
      await expect(ctx.terminals.kill(owner, sessionId)).resolves.toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
