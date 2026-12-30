import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { AgentResult } from '../src/protocol.ts'
import { ThreadWaits } from '../src/wait.ts'

const settings = { enabled: true, collaborators: false, crossWorkspace: false, crossProject: false, maxRounds: 3, allowExtension: true }
const running = { settings, progress: { status: 'running' as const, cursor: '1-running' } }
const completed = { settings, progress: { status: 'completed' as const, cursor: '9-completed' } }
const input = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'reply' }] })

async function setup() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  const observe = vi.fn<ConstructorParameters<typeof ThreadWaits>[1]>(async () => completed)
  const waits = new ThreadWaits(ctx, observe, 1000)
  const agents = ['a', 'b', 'c'].map((id) => {
    const inbox: Pick<Agent['inbox'], 'nextStep'> = { nextStep: [] }
    return { session: ctx.sessions.create(SessionId(id)), inbox } as Agent
  })
  const a = agents[0]!, b = agents[1]!, c = agents[2]!
  const abort = new AbortController()
  const exec = (agent: Agent) => ({ agent, signal: abort.signal } as ToolRunContext)
  const wait = (agent: Agent, ids: string[], ms = 10000) => waits.wait(ids.map(threadId => ({ threadId })), ms, exec(agent))
  const pending = (_request: unknown, _agent: Agent, signal: AbortSignal) =>
    new Promise<AgentResult>((_resolve, reject) => {
      signal.addEventListener('abort', () => { reject(new DOMException('Aborted', 'AbortError')) }, { once: true })
    })
  waits.remember(a, 'chat:Build', 'b', 'first')
  waits.remember(a, 'queue:Tests', 'c', 'second')
  return { ctx, a, b, c, abort, exec, waits, wait, observe, pending }
}

it('takes a single multi-target snapshot without listing, reuses reply routes and reports unchanged cursors', async () => {
  const { a, waits, observe, exec } = await setup()
  waits.remember(a, 'reply:1234567890abcdef', 'b', 'followup')
  observe.mockResolvedValueOnce(running)
  const result = await waits.wait([{ threadId: 'queue:Tests', afterCursor: '1-running' }, { threadId: 'chat:Build' }], 0, exec(a))
  expect(result).toEqual({ reason: 'snapshot', threads: [
    { threadId: 'queue:Tests', ...running.progress, changed: false },
    { threadId: 'chat:Build', ...completed.progress, changed: true },
  ] })
  expect(observe.mock.calls.map(([request]) => request)).toEqual([
    { action: 'wait', source: 'a', target: 'c', requestId: 'second', timeoutMs: 0, afterCursor: '1-running' },
    { action: 'wait', source: 'a', target: 'b', requestId: 'followup', timeoutMs: 0 },
  ])
  await waits.wait([{ threadId: 'reply:1234567890abcdef' }], 0, exec(a))
  expect(observe.mock.lastCall![0]).toMatchObject({ target: 'b', requestId: 'followup' })
  waits.remember(a, 'reply:fedcba0987654321', 'b', 'another')
  await expect(waits.wait([{ threadId: 'reply:1234567890abcdef' }], 0, exec(a))).rejects.toThrow('recent task')
})

it('waits on the sole current receipt across dispatch prefixes without guessing across inputs or cursors', async () => {
  const { a, waits, observe, exec, wait } = await setup()
  a.session.append('user/message', input, { surfaceOp: 'append' })
  waits.remember(a, 'Order API', 'd', 'current', input.id)
  await wait(a, ['chat:Order API'], 0)
  expect(observe.mock.lastCall![0]).toMatchObject({ target: 'd', requestId: 'current' })
  await expect(waits.wait([{ threadId: 'queue:Order API', afterCursor: 'old' }], 0, exec(a))).rejects.toThrow('recent task')
  await expect(wait(a, ['chat:Other'])).rejects.toThrow('recent task')
  waits.remember(a, 'queue:Another', 'e', 'parallel', input.id)
  await expect(wait(a, ['chat:Order API'])).rejects.toThrow('recent task')
  a.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Next' }] }), { surfaceOp: 'append' })
  await expect(wait(a, ['Another'])).rejects.toThrow('recent task')
  expect(observe).toHaveBeenCalledOnce()
})

it('expires an old follow-up alias even after losing the original contact on restart', async () => {
  const { a, waits, wait } = await setup()
  waits.remember(a, 'reply:1111111111111111', 'd', 'first')
  waits.remember(a, 'reply:2222222222222222', 'd', 'second')
  await expect(wait(a, ['reply:1111111111111111'])).rejects.toThrow('recent task')
  await expect(wait(a, ['reply:2222222222222222'])).resolves.toMatchObject({ reason: 'turnCompleted' })
})

it('wakes on the first action, aborts the remaining requests, then gathers the other result', async () => {
  const { a, wait, observe, pending } = await setup()
  observe.mockImplementationOnce(pending).mockResolvedValueOnce({ settings, progress: { status: 'approval', cursor: '3-approval' } })
  expect(await wait(a, ['b', 'c'])).toMatchObject({ reason: 'actionableStatus', threads: [{ threadId: 'c', status: 'approval' }] })
  expect(observe.mock.calls[0]![2].aborted).toBe(true)
  expect(await wait(a, ['b'])).toMatchObject({ reason: 'turnCompleted', threads: [{ threadId: 'b', status: 'completed' }] })
  observe.mockResolvedValueOnce({ settings }).mockResolvedValueOnce({ settings, progress: { status: 'input', cursor: '4-input' } })
  expect(await wait(a, ['c'])).toMatchObject({ reason: 'inactiveStatus' })
  expect(await wait(a, ['b'])).toMatchObject({ reason: 'actionableStatus' })
})

it('shares a deadline across authorization windows and suppresses a previously observed completion', async () => {
  const { a, wait, waits, exec, observe, pending } = await setup()
  observe.mockResolvedValueOnce(running).mockResolvedValueOnce({ settings, progress: { status: 'queued', cursor: '0-queued' } })
  expect(await wait(a, ['b'], 2300)).toMatchObject({ reason: 'turnCompleted' })
  expect(observe.mock.calls.map(([req]) => 'timeoutMs' in req && req.timeoutMs)).toEqual([1000, 1000, 300])
  expect(await waits.wait([{ threadId: 'b', afterCursor: '9-completed' }], 1000, exec(a))).toMatchObject({ reason: 'timeout' })
  observe.mockResolvedValueOnce(running).mockResolvedValueOnce({ settings, progress: { status: 'queued', cursor: '4-queued' } })
  for (const id of ['b', 'c']) expect(await wait(a, [id], 10)).toMatchObject({ reason: 'timeout' })
  observe.mockImplementationOnce(pending)
  await expect(wait(a, ['b'], 10)).resolves.toEqual({ reason: 'timeout', threads: [] })
  expect(observe.mock.lastCall![2].aborted).toBe(true)
})

it('rejects duplicate, unknown, evicted, oversized, subagent and indirect cyclic waits without new requests', async () => {
  const { ctx, a, b, c, waits, wait, observe, pending, abort, exec } = await setup()
  await expect(waits.wait([], 0, {} as ToolRunContext)).rejects.toThrow('root agent')
  const child = { session: ctx.sessions.create(SessionId('child'), { meta: { origin: 'subagent' } }) } as Agent
  const nested = { session: ctx.sessions.create(SessionId('nested'), { meta: { delegationDepth: 1 } }) } as Agent
  for (const agent of [child, nested]) await expect(wait(agent, ['c'])).rejects.toThrow('root agent')
  for (const ms of [120001, -1, 0.1]) await expect(wait(a, ['b'], ms)).rejects.toThrow('timeoutMs')
  for (const ids of [[], Array<string>(9).fill('b')]) await expect(wait(a, ids)).rejects.toThrow('targets')
  await expect(wait(b, ['a'])).rejects.toThrow('recent task')
  await expect(waits.wait([{ threadId: 'b', afterCursor: 'x'.repeat(129) }], 0, exec(a))).rejects.toThrow('recent task')
  await expect(wait(a, ['chat:Build', 'b'])).rejects.toThrow('Duplicate')
  waits.remember(b, 'chat:Tests', 'c', 'cycle2')
  waits.remember(c, 'chat:Origin', 'a', 'cycle3')
  observe.mockImplementation(pending)
  const first = wait(a, ['b']), second = wait(b, ['c'])
  await expect(wait(c, ['a'])).rejects.toThrow('circular')
  await expect(wait(a, ['c'])).rejects.toThrow('already active')
  expect(observe).toHaveBeenCalledTimes(2)
  abort.abort()
  const settled = await Promise.allSettled([first, second])
  expect(settled.every(result => result.status === 'rejected')).toBe(true)
  const fresh = new AbortController()
  const now = (id: string) => waits.wait([{ threadId: id }], 0, { agent: a, signal: fresh.signal } as ToolRunContext)
  for (let i = 0; i < 8; i++) waits.remember(a, 'chat:' + String(i), 'd' + String(i), String(i))
  waits.remember(a, 'chat:1', 'replacement', 'new')
  await expect(now('d1')).rejects.toThrow('recent task')
  await expect(now('b')).rejects.toThrow('recent task')
  observe.mockResolvedValueOnce(completed)
  expect(await now('chat:1')).toMatchObject({ reason: 'snapshot' })
})

it('shares one input listener across simultaneous waits and removes it when the last caller leaves', async () => {
  const { ctx, waits, wait, a, b, observe, pending } = await setup()
  const listen = vi.spyOn(ctx, 'on')
  const count = () => listen.mock.calls.filter(([name]) => name === 'session/event').length
  waits.remember(b, 'chat:Tests', 'c', 'extra')
  observe.mockImplementation(pending)
  const first = wait(a, ['c'])
  const second = wait(b, ['c'])
  const subscriptions = count()
  a.session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [input] })
  await expect(first).resolves.toMatchObject({ reason: 'input' })
  expect(observe.mock.lastCall![2].aborted).toBe(false)
  b.session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [input] })
  await expect(second).resolves.toMatchObject({ reason: 'input' })
  expect(subscriptions).toBe(1)
  observe.mockResolvedValueOnce(completed)
  expect((await wait(a, ['c'])).reason).toBe('turnCompleted')
  expect(count()).toBe(2)
})

it('releases a wait for a steering input, including a reply which arrived just before the tool call', async () => {
  const { a, b, wait, observe, pending } = await setup()
  observe.mockImplementationOnce(pending)
  const result = wait(a, ['b'])
  const insert = (agent: Agent, target: 'next-turn' | 'next-step') =>
    agent.session.append('agent/inbox/spliced', { target, start: 0, inserted: [input] })
  insert(b, 'next-step')
  insert(a, 'next-turn')
  insert(a, 'next-step')
  await expect(result).resolves.toEqual({ reason: 'input', threads: [] })
  expect(observe.mock.lastCall![2].aborted).toBe(true)
  Object.assign(a.inbox, { nextStep: [input] })
  await expect(wait(a, ['b'])).resolves.toMatchObject({ reason: 'input' })
  expect(observe).toHaveBeenCalledOnce()
  Object.assign(a.inbox, { nextStep: [] })
  expect((await wait(a, ['b'])).reason).toBe('turnCompleted')
})
