import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent, type PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { ExecutionAuthority, ExecutionInheritance, ExecutionInputId, ExecutionScopeId } from '@deepseek-ai/dsh-execution-authority'
import { JobId, type JobEventListener, type JobView } from '@deepseek-ai/dsh-jobs'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { SharedResourceLease, SharedResourceRequest } from '@deepseek-ai/dsh-resource-budget'
import { SessionId } from '@deepseek-ai/dsh-session'
import { agentFor, harness } from './harness.ts'
import { decodeScheduleRecord, ScheduleLogError } from '../src/domain.ts'
import { normalizeResources } from '../src/resource-names.ts'

const tests: Awaited<ReturnType<typeof harness>>[] = []
beforeEach(() => { vi.useFakeTimers() })
afterEach(async () => {
  await Promise.all(tests.splice(0).map(test => test.ctx.fiber.dispose()))
  vi.useRealTimers()
})

async function setup(options: Parameters<typeof harness>[0] = {}) {
  const test = await harness(options)
  tests.push(test)
  return test
}

function claim(ctx: Context, agent: Agent, message: UserMessage, step = 1, reject = false) {
  const controller = new AbortController()
  const next = vi.fn(async (): Promise<PreStepDecision> => reject ? { kind: 'reject' } : { kind: 'enter', messages: [message] })
  const decision = agentEvents(ctx, agent).waterfall('agent/pre-step', {
    turn: 1, step, signal: controller.signal, messages: [message],
  }, next)
  return { decision, controller, next }
}

function input(...sharedResources: string[]) {
  return createUserMessage({
    source: { kind: 'schedule', sharedResources },
    content: [{ type: 'text', text: 'Private task details' }],
  })
}

function finish(agent: Agent, turn = 1) {
  agent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

function execution(parentSessionId: ReturnType<typeof SessionId>, n: number): ExecutionInheritance {
  const id = '00000000-0000-4000-8000-00000000000' + String(n)
  return { parentSessionId, scopeId: id as ExecutionScopeId, inputs: [id as ExecutionInputId],
    primaryActorUserId: n, unverifiedHistory: false }
}

it('keeps independent execution references across restart and splits simultaneous recurring deliveries by scope', async () => {
  const sessionId = SessionId('scheduled')
  let caller: ExecutionInheritance | undefined = execution(sessionId, 1)
  const onContext = (ctx: Context) => {
    ctx.provide('executionAuthority', { current: () => caller } as ExecutionAuthority)
  }
  const one = await setup({ onContext })
  const args = { title: 'read', prompt: 'read', every_seconds: 60, resources: ['phone'] }
  await one.service.create(sessionId, args)
  caller = execution(sessionId, 2)
  await one.service.create(sessionId, args)
  expect(JSON.stringify(await one.service.catalog())).not.toContain('scopeId')
  await one.ctx.fiber.dispose()
  caller = undefined
  const two = await setup({ onContext, pool: one.pool })
  const agent = agentFor(two.ctx, sessionId)
  two.resolve.mockResolvedValue({ agent })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(agent.followup.mock.calls.map(([message]) => message.source)).toEqual([1, 2].map(n => ({
    kind: 'schedule', sharedResources: ['phone'], gatewayExecutionScope: execution(sessionId, n),
  })))
  await claim(two.ctx, agent, agent.followup.mock.calls[0]![0]).decision
  finish(agent)
})

it('refuses missing, foreign and legacy managed references without borrowing a live caller', async () => {
  const { ctx, service } = await setup()
  const agent = agentFor(ctx)
  const args = { title: 'legacy', prompt: 'legacy', after_seconds: 300 }
  const old = await service.create(agent.id, args)
  let caller: ExecutionInheritance | undefined
  ctx.provide('executionAuthority', { current: () => caller } as ExecutionAuthority)
  await expect(service.create(agent.id, args)).rejects.toThrow(/verified request/)
  caller = execution(SessionId('another'), 1)
  await expect(service.create(agent.id, args)).rejects.toThrow(/verified request/)
  caller = execution(agent.id, 1)
  await expect(claim(ctx, agent, input('phone')).decision).rejects.toThrow(/Recreate/)
  await expect(service.update({ sessionId: agent.id, id: old.id, expected: old, prompt: 'new' }))
    .resolves.toMatchObject({ code: 'invalid_rule' })
  const task = await service.create(agent.id, args)
  caller = execution(agent.id, 2)
  await expect(service.update({ sessionId: agent.id, id: task.id, expected: task, prompt: 'edited' }))
    .resolves.toMatchObject({ updated: true })
})

it('abandons creation when a replacement provider takes over during the Session lookup', async () => {
  const { ctx, service, readHeader } = await setup()
  const sessionId = SessionId('replaced')
  const current = () => execution(sessionId, 1)
  ctx.provide('executionAuthority', { current })
  readHeader.mockImplementationOnce(async () => {
    ctx.set('executionAuthority', { current })
    return undefined
  })
  await expect(service.create(sessionId, { title: 'read', prompt: 'read', after_seconds: 300 }))
    .rejects.toThrow('Reminder execution provider changed')
  expect(await service.list({ sessionId })).toEqual([])
})

it('attests the Web edit on its original Agent and delivers under the new editor only after a stable authorization', async () => {
  const { ctx, service, resolve } = await setup()
  const agent = agentFor(ctx, 'editor')
  let caller: ExecutionInheritance | undefined = execution(agent.id, 1)
  const editor = execution(agent.id, 2)
  const attest = vi.fn()
  const authority = {
    current: () => caller,
    async runRequest<T>(target: Agent, request: unknown, work: () => T): Promise<Awaited<T>> {
      attest(target, request)
      caller = editor
      try { return await work() } finally { caller = undefined }
    },
  } satisfies Pick<ExecutionAuthority, 'current' | 'runRequest'>
  ctx.provide('executionAuthority', authority)
  const original = await service.create(agent.id, { title: 'read', prompt: 'read', after_seconds: 300 })
  const edit = { id: original.id, sessionId: agent.id, expected: original, prompt: 'read again' }
  caller = undefined
  resolve.mockResolvedValueOnce({ error: { code: 'internal', message: 'Session offline', details: {} } })
    .mockImplementationOnce(async () => {
      ctx.set('executionAuthority', { ...authority })
      return { agent }
    })
    .mockResolvedValue({ agent })
  await expect(service.update(edit)).rejects.toThrow('Session offline')
  expect(attest).not.toHaveBeenCalled()
  await expect(service.update(edit)).rejects.toThrow('Reminder execution provider changed')
  expect(await service.list({ sessionId: agent.id })).toEqual([original])
  const updated = await service.update(edit)
  expect(updated).toMatchObject({ updated: true, record: { prompt: edit.prompt } })
  expect(attest).toHaveBeenLastCalledWith(agent, { action: 'schedule.update', record: { ...original, prompt: edit.prompt } })
  await vi.advanceTimersByTimeAsync(300_000)
  expect(agent.followup.mock.calls[0]?.[0].source).toMatchObject({ kind: 'schedule', gatewayExecutionScope: editor })
})

it('normalizes names before storage, preserves them across rule changes and refuses malformed replacements', async () => {
  const { service, pool } = await setup()
  const sessionId = SessionId('stored')
  const args = { title: 'Print', prompt: 'Print a receipt', after_seconds: 900 }
  for (const bad of [[''], ['bad name'], ['a'.repeat(129)], Array<string>(17).fill('a')]) {
    await expect(service.create(sessionId, { ...args, resources: bad })).rejects.toMatchObject({ code: 'invalid_rule' })
  }
  expect(normalizeResources(null)).toBeUndefined()
  expect(normalizeResources([3])).toBeUndefined()
  const original = await service.create(sessionId, { ...args, resources: [' 打印机:２ ', 'USB/B', 'usb/b'] })
  expect(original.resources).toEqual(['usb/b', '打印机:2'])
  expect(Object.isFrozen(original.resources)).toBe(true)
  expect(decodeScheduleRecord(original)).toEqual(original)
  for (const resources of [[], ['A'], ['p', 'p'], 'printer']) {
    expect(() => decodeScheduleRecord({ ...original, resources })).toThrow(ScheduleLogError)
  }
  const id = original.id
  const request = { sessionId, id, expected: original }
  expect(await service.update({ ...request, resources: ['usb/b', '打印机:2'] })).toMatchObject({ updated: false })
  expect(await service.update({ ...request, resources: ['[]'] })).toMatchObject({ code: 'invalid_rule' })
  expect(await service.update({ ...request, change: { kind: 'every', every_seconds: 300 } })).toMatchObject({
    updated: true, record: { resources: original.resources },
  })
  const restored = await setup({ pool })
  const [stored] = await restored.service.list({ sessionId })
  expect(stored?.resources).toEqual(original.resources)
  expect(await restored.service.update({ ...request, expected: stored!, resources: [] })).toMatchObject({ updated: true })
  expect((await restored.service.list({ sessionId }))[0]).not.toHaveProperty('resources')
})

it('admits disjoint devices on the same host and equal names on another target while preserving FIFO on each name', async () => {
  const { ctx } = await setup()
  const a = agentFor(ctx, 'a'), b = agentFor(ctx, 'b'), c = agentFor(ctx, 'c')
  const d = agentFor(ctx, 'd'), remote = agentFor(ctx, 'remote', { sshTarget: 1 })
  const inject = vi.spyOn(a, 'inject')
  const first = claim(ctx, a, input('phone:01'))
  await first.decision
  const second = claim(ctx, b, input('printer', 'phone:01'))
  const third = claim(ctx, c, input('printer'))
  const last = claim(ctx, agentFor(ctx, 'last'), input('phone:01'))
  await claim(ctx, d, input('phone:02')).decision
  await claim(ctx, remote, input('phone:01')).decision
  expect(second.next).not.toHaveBeenCalled()
  expect(third.next).not.toHaveBeenCalled()
  expect(inject).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(inject.mock.calls)).not.toContain('Private')
  expect(JSON.stringify(inject.mock.calls)).not.toContain('printer')
  finish(a, 2)
  first.controller.abort()
  expect(second.next).not.toHaveBeenCalled()
  finish(a)
  expect(await second.decision).toMatchObject({ messages: [
    {}, { source: { summary: 'Shared resources acquired after waiting' } }, { source: { summary: 'Shared resource requested' } },
  ] })
  expect(third.next).not.toHaveBeenCalled()
  expect(last.next).not.toHaveBeenCalled()
  finish(b)
  await Promise.all([third.decision, last.decision])
  expect(third.next).toHaveBeenCalledOnce()
  expect(last.next).toHaveBeenCalledOnce()
})

it('removes a cancelled multi-resource request from all queues and waits for turn close even after owner cancellation', async () => {
  const { ctx, fiber } = await setup()
  const a = agentFor(ctx, 'a')
  const first = claim(ctx, a, input('display'))
  await first.decision
  vi.spyOn(a, 'inject').mockImplementation(() => { throw new Error('inbox full') })
  const waiting = claim(ctx, agentFor(ctx, 'waiting'), input('display', 'camera'))
  const camera = claim(ctx, agentFor(ctx, 'camera'), input('camera'))
  expect(camera.next).not.toHaveBeenCalled()
  waiting.controller.abort(new Error('cancelled'))
  await expect(waiting.decision).rejects.toThrow('cancelled')
  await camera.decision
  expect(waiting.next).not.toHaveBeenCalled()
  first.controller.abort()
  const another = claim(ctx, agentFor(ctx, 'another'), input('display'))
  expect(another.next).not.toHaveBeenCalled()
  agentEvents(ctx, a).emit('agent/status', { status: 'idle' })
  await another.decision
  const pending = claim(ctx, agentFor(ctx, 'pending'), input('display'))
  const stopped = expect(pending.decision).rejects.toThrow('coordination stopped')
  await fiber.dispose()
  await stopped
  expect(pending.next).not.toHaveBeenCalled()
  const after = claim(ctx, a, input('display'))
  expect(await after.decision).toMatchObject({ messages: [{}] })
})

it('holds a grant cancelled in the handoff microtask until the new owner closes its turn', async () => {
  const { ctx } = await setup()
  const a = agentFor(ctx, 'a'), b = agentFor(ctx, 'b')
  await claim(ctx, a, input('screen')).decision
  const second = claim(ctx, b, input('screen'))
  const third = claim(ctx, agentFor(ctx, 'c'), input('screen'))
  finish(a)
  second.controller.abort(new Error('stopped during handoff'))
  await expect(second.decision).rejects.toThrow('stopped during handoff')
  expect(second.next).not.toHaveBeenCalled()
  expect(third.next).not.toHaveBeenCalled()
  finish(b)
  await third.decision
})

it('keeps resources until all background jobs started by that turn settle', async () => {
  let observe!: JobEventListener
  const { ctx } = await setup({ onContext: (context) => {
    context.provide('jobs', { events: { subscribe: (_: unknown, fn: JobEventListener) => { observe = fn } } } as never)
  } })
  const owner = agentFor(ctx, 'owner')
  await ctx.agents.register(owner)
  const job = (id: string) => ({ id: JobId(id), owner: owner.id }) as JobView
  const settle = (id: string) => { observe({ type: 'settled', job: job(id), cause: 'producer', awaited: false }) }
  observe({ type: 'registered', job: job('prior') })
  await claim(ctx, owner, input('usb')).decision
  for (const id of ['one', 'two', 'three']) observe({ type: 'registered', job: job(id) })
  settle('one')
  finish(owner)
  const next = claim(ctx, agentFor(ctx, 'peer'), input('usb'))
  observe({ type: 'stopping', job: job('two') })
  settle('prior')
  settle('two')
  expect(next.next).not.toHaveBeenCalled()
  settle('three')
  await next.decision
})

it('checks restored declarations before model admission and leaves subsequent steps and independent inputs alone', async () => {
  const { ctx } = await setup()
  const agent = agentFor(ctx)
  await expect(claim(ctx, agent, input('bad name')).decision).rejects.toThrow('Invalid shared resource')
  expect(await claim(ctx, agent, input('printer'), 1, true).decision).toEqual({ kind: 'reject' })
  finish(agent)
  const step = await claim(ctx, agent, input('printer'), 2).decision
  expect(step).toMatchObject({ messages: [{}] })
  const ordinary = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'phone:01' }] })
  expect(await claim(ctx, agent, ordinary).decision).toEqual({ kind: 'enter', messages: [ordinary] })
  const simple = createUserMessage({ source: { kind: 'schedule' }, content: ordinary.content })
  expect(await claim(ctx, agent, simple).decision).toEqual({ kind: 'enter', messages: [simple] })
})

it('snapshots the recurring union and tracks only the admitted inbox delivery through edits, work and release', async () => {
  const { ctx, service, resolve } = await setup()
  const owner = agentFor(ctx, 'work')
  resolve.mockResolvedValue({ agent: owner })
  const a = await service.create(owner.id, { title: 'A', prompt: 'A', every_seconds: 60, resources: ['mouse', 'phone'] })
  await service.create(owner.id, { title: 'B', prompt: 'B', every_seconds: 60, resources: ['phone', 'camera'] })
  await vi.advanceTimersByTimeAsync(60_000)
  const delivered = owner.followup.mock.calls[0]![0]
  expect(delivered.source).toEqual({ kind: 'schedule', sharedResources: ['camera', 'mouse', 'phone'] })
  const blocker = agentFor(ctx, 'blocker')
  await claim(ctx, blocker, input('phone')).decision
  const proposed = claim(ctx, owner, delivered)
  const [stored] = (await service.list({ sessionId: owner.id })).filter(item => item.id === a.id)
  await service.update({ sessionId: owner.id, id: a.id, expected: stored!, resources: ['second'] })
  expect((await service.catalog()).map(item => item.resourceActivity?.state)).toEqual(['waiting', 'waiting'])
  finish(blocker)
  await proposed.decision
  expect((await service.catalog()).find(item => item.id === a.id)).toMatchObject({
    resources: ['second'], resourceActivity: { state: 'held', resources: ['camera', 'mouse', 'phone'] },
  })
  finish(owner)
  expect((await service.catalog()).every(item => item.resourceActivity === undefined)).toBe(true)
  const source = await service.create(owner.id, { title: 'Source', prompt: 'Check', after_seconds: 900, resources: ['second'] })
  await service.submit(source.id, { text: 'camera' })
  expect(owner.followup.mock.calls.at(-1)?.[0].source).toEqual({ kind: 'schedule', sharedResources: ['second'] })
})

it('never falls back to a private queue if the managed node provider is absent', async () => {
  const { ctx } = await setup({ onContext: (context) => { context.provide('resourceBudgetRequired', true) } })
  const pending = claim(ctx, agentFor(ctx, 'missing'), input('phone'))
  await expect(pending.decision).rejects.toThrow(/resource admission provider/)
  expect(pending.next).not.toHaveBeenCalled()
})

it('rejects managed requests when the budget provider lacks shared reservations', async () => {
  const { ctx } = await setup()
  ctx.provide('resourceBudgetRequired', true)
  ctx.provide('resourceBudget', { acquire: vi.fn() })
  const attempt = claim(ctx, agentFor(ctx), input('phone'))
  await expect(attempt.decision).rejects.toThrow('Shared resources require the managed Gateway')
  expect(attempt.next).not.toHaveBeenCalled()
  expect(ctx.bail('runtime/idle-release-check')).toBeUndefined()
})

it.each([true, false])('binds a managed lease to its SSH target and reports contention once (initially contended %s)', async (contended) => {
  const { ctx } = await setup()
  const agent = agentFor(ctx, 'managed', { sshTarget: 1 })
  const inject = vi.spyOn(agent, 'inject')
  const release = vi.fn()
  const watch = vi.fn<SharedResourceLease['watch']>().mockResolvedValue(undefined)
  const reserveShared = vi.fn<(request: SharedResourceRequest) => Promise<SharedResourceLease>>()
    .mockResolvedValue({ release, watch, waited: true, contended })
  ctx.provide('resourceBudget', { reserveShared })
  const invalid = claim(ctx, agent, input('phone'))
  await expect(invalid.decision).rejects.toThrow('Missing scheduled resource authority')
  expect(invalid.next).not.toHaveBeenCalled()
  expect(reserveShared).not.toHaveBeenCalled()
  expect(ctx.bail('runtime/idle-release-check')).toBeUndefined()
  const scope = execution(agent.id, 1)
  const message = createUserMessage({
    source: { kind: 'schedule', sharedResources: ['phone'], gatewayExecutionScope: scope },
    content: [{ type: 'text', text: 'Task' }],
  })
  const decision = await claim(ctx, agent, message).decision
  const signal: unknown = expect.any(AbortSignal)
  expect(reserveShared).toHaveBeenCalledExactlyOnceWith({
    sessionId: agent.id, scopeId: scope.scopeId, resources: ['phone'], signal, sshTarget: 1,
  })
  const notice = { source: { summary: 'Shared resource requested' } }
  expect(decision).toMatchObject({ messages: [
    message, { source: { summary: 'Shared resources acquired after waiting' } }, ...contended ? [notice] : [],
  ] })
  if (contended) {
    expect(watch).not.toHaveBeenCalled()
  } else {
    const notify = watch.mock.calls[0]![0]
    notify()
    notify()
    expect(inject).toHaveBeenCalledOnce()
    expect(inject.mock.calls[0]?.[0]).toMatchObject(notice)
  }
  finish(agent)
  expect(release).toHaveBeenCalledOnce()
  expect(ctx.bail('runtime/idle-release-check')).toBeUndefined()
})

it('retains the node lease through schedule plugin disposal and outstanding job settlement', async () => {
  let observe!: JobEventListener
  const release = vi.fn()
  const { ctx, fiber } = await setup({ onContext: (context) => {
    context.provide('resourceBudget', {
      reserveShared: async () => ({ release, watch: async () => {}, waited: false, contended: false }),
    } as never)
    context.provide('jobs', { events: { subscribe: (_: unknown, fn: JobEventListener) => { observe = fn } } } as never)
  } })
  const agent = agentFor(ctx, 'holder')
  await ctx.agents.register(agent)
  const message = createUserMessage({
    source: { kind: 'schedule', sharedResources: ['phone'], gatewayExecutionScope: execution(agent.id, 1) },
    content: [{ type: 'text', text: 'Task' }],
  })
  await claim(ctx, agent, message).decision
  const job = { id: JobId('process'), owner: agent.id } as JobView
  observe({ type: 'registered', job })
  await fiber.dispose()
  finish(agent)
  expect(release).not.toHaveBeenCalled()
  observe({ type: 'settled', job, cause: 'producer', awaited: false })
  expect(release).toHaveBeenCalledOnce()
})
