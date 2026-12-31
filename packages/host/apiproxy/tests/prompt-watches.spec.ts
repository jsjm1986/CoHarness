import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq, type TurnEndReason, type UserMessage } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished } from 'vitest'
import { RpcId } from '../src/api/rpc.ts'
import { sessionPromptStatusRequestSchema } from '../src/api/sessions.schema.ts'
import { PromptWatches } from '../src/prompt-watches.ts'

const id = RpcId('thread-message-NEW_TASK-' + 'a'.repeat(64))
const key = 'actor-bound'
const options = { timeoutMs: 2000 }

it('allows results to wake their own sender but queues them during inbound tasks and changes of operator', async () => {
  const { session, task, watches, end } = await setup()
  const prompt = (userId: number) => createUserMessage({
    source: { kind: 'user', rpcId: RpcId('direct'), participant: {
      userId, username: 'operator', displayName: 'Operator', role: 'user',
      scope: { kind: 'project', projectId: 1, projectName: 'Release', mode: 'rw' },
    } },
    content: [{ type: 'text', text: 'Review' }],
  })
  const accept = (data: UserMessage) => {
    watches.accept(session, session.append('user/message', data, { surfaceOp: 'append' }))
  }
  expect(watches.canSteerResult(session, [], 1)).toBe(false)
  accept(prompt(1))
  expect(watches.canSteerResult(session, [], 1)).toBe(true)
  expect(watches.canSteerResult(session, [], 2)).toBe(false)
  expect(watches.canSteerResult(session, [prompt(2)], 1)).toBe(false)
  accept(prompt(2))
  expect(watches.canSteerResult(session, [], 1)).toBe(false)
  expect(watches.canSteerResult(session, [], 2)).toBe(false)
  end()
  accept(task)
  expect(watches.canSteerResult(session, [], undefined)).toBe(false)
  end()
  accept(createUserMessage({ source: { kind: 'user', rpcId: RpcId('personal') }, content: [{ type: 'text', text: 'Ask' }] }))
  expect(watches.canSteerResult(session, [], undefined)).toBe(true)
  end()
  expect(watches.canSteerResult(session, [], undefined)).toBe(false)
})

async function setup() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId('watched'))
  const approvals = new Map<RpcId, { sessionId: SessionId; userId?: number }>()
  const questions = new Map<RpcId, { sessionId: SessionId }>()
  const lifetime = new AbortController()
  const controller = new AbortController()
  const watches = new PromptWatches(approvals, questions, lifetime.signal)
  const wait = (ms = options.timeoutMs, afterCursor?: string) =>
    watches.wait(session, key, { timeoutMs: ms, ...afterCursor ? { afterCursor } : {} }, controller.signal)
  const end = (reason: TurnEndReason = { kind: 'completed' }) => {
    watches.accept(session, { type: 'turn/end', seq: SessionSeq(4), time: 100, data: { turn: 1, reason } })
  }
  const message = (receipt: string, rpcId = id) => createUserMessage({
    source: { kind: 'user', rpcId, admission: { key: receipt, digest: 'c'.repeat(64) } },
    content: [{ type: 'text', text: 'request' }],
  })
  const enqueue = (receipt = key, rpcId = id) => {
    const input = message(receipt, rpcId)
    watches.accept(session, {
      type: 'agent/inbox/spliced', seq: SessionSeq(0), time: 95,
      data: { target: 'next-turn', start: 0, inserted: [input] },
    })
    return input
  }
  const task = enqueue()
  const start = (receipt = key) => {
    watches.accept(session, {
      type: 'user/message', seq: SessionSeq(3), time: 99, surfaceOp: 'append',
      data: receipt === key ? task : message(receipt),
    })
  }
  return { session, start, end, lifetime, controller, approvals, questions, watches, wait, enqueue, task }
}

it('does not wake on an earlier turn, exposes no message contents and never observes another actor’s receipt', async () => {
  const { session, watches, start, end, wait, enqueue } = await setup()
  watches.remove(session)
  end()
  expect(await wait(0)).toBeUndefined()
  start('ordinary')
  enqueue('ordinary', RpcId('plain'))
  enqueue()
  enqueue()
  expect(await wait(0)).toBeUndefined()
  watches.confirm(session, key)
  expect(await watches.wait(session, 'another', options)).toBeUndefined()
  const done = wait()
  end()
  expect(await wait(0)).toMatchObject({ status: 'queued' })
  start()
  watches.accept(session, { type: 'turn/start', seq: SessionSeq(1), time: 99, data: { turn: 1 } })
  expect(await wait(0)).toEqual({ status: 'running', cursor: '3-running' })
  end()
  const last = await done
  expect(last).toEqual({ status: 'completed', cursor: '4-completed' })
  expect(await wait(0, last?.cursor)).toEqual(last)
  const same = wait(2000, last?.cursor)
  watches.remove(session)
  expect(await same).toBeUndefined()
})

it.each(['error', 'interrupted', 'aborted', 'blocked'] as const)('reports a %s ending even if the receipt flush finishes later', async (kind) => {
  const { session, watches, start, end, wait } = await setup()
  start()
  end({ kind } as TurnEndReason)
  watches.confirm(session, key)
  expect(await wait()).toMatchObject({ status: kind === 'error' || kind === 'blocked' ? 'failed' : 'interrupted' })
})

it('observes actionable inputs for the exact recipient only, without returning prompts or approval data', async () => {
  const { wait, watches, session, approvals, questions } = await setup()
  watches.confirm(session, key)
  const result = wait()
  questions.set(id, { sessionId: SessionId('another') })
  approvals.set(RpcId('elsewhere'), { sessionId: SessionId('another') })
  approvals.set(id, { sessionId: session.id })
  watches.notify(session.id)
  expect(await result).toEqual({ status: 'approval', cursor: '0-approval' })
  questions.set(id, { sessionId: session.id })
  expect(await wait()).toEqual({ status: 'input', cursor: '0-input' })
})

it('reports a private approval only to the project operator who can answer it', async () => {
  const { wait, watches, session, approvals } = await setup()
  watches.confirm(session, key)
  approvals.set(id, { sessionId: session.id, userId: 7 })
  expect(await wait(0)).toEqual({ status: 'queued', cursor: '0-queued' })
  expect(await watches.wait(session, key, { timeoutMs: 0 }, undefined, 8)).toEqual({ status: 'queued', cursor: '0-queued' })
  expect(await watches.wait(session, key, { timeoutMs: 0 }, undefined, 7)).toEqual({ status: 'approval', cursor: '0-approval' })
})

it('returns a fresh snapshot at the deadline and releases every subscriber on cancellation and eviction', async () => {
  const { session, watches, wait, lifetime, controller } = await setup()
  watches.confirm(session, key)
  await expect(wait(5)).resolves.toMatchObject({ status: 'queued' })
  const first = wait()
  const second = watches.wait(session, key, options)
  controller.abort()
  expect(await first).toBeUndefined()
  lifetime.abort()
  expect(await second).toBeUndefined()
  const fresh = await setup()
  fresh.watches.confirm(fresh.session, key)
  const oldest = fresh.wait()
  for (let n = 0; n < 8; n++) fresh.enqueue('task-' + String(n))
  expect(await oldest).toBeUndefined()
})

it('accepts a bounded chat task watch separately from ordinary receipt reconciliation', () => {
  const input = { sessionId: 'target', requestId: id, watch: { timeoutMs: 0 } }
  expect(sessionPromptStatusRequestSchema.safeParse(input).success).toBe(true)
  expect(sessionPromptStatusRequestSchema.safeParse({ ...input, watch: { timeoutMs: 120000 } }).success).toBe(true)
  for (const overrides of [{ requestId: 'normal' }, { confirmInput: true }, { watch: { timeoutMs: -1 } },
    { watch: { timeoutMs: 120001 } }, { watch: { timeoutMs: 1.5 } }, { watch: { timeoutMs: 1, afterCursor: 'x'.repeat(129) } }]) {
    expect(sessionPromptStatusRequestSchema.safeParse({ ...input, ...overrides }).success).toBe(false)
  }
})

it('withdraws only the task canceled before consumption', async () => {
  const { watches, session, wait, start, task } = await setup()
  const other = await setup()
  watches.cancelMissing(other.session, [])
  watches.confirm(session, key)
  start('other-participant')
  const outcome = wait()
  watches.cancelMissing(session, [task])
  expect(await wait(0)).toMatchObject({ status: 'queued' })
  watches.cancelMissing(session, [])
  expect(await outcome).toMatchObject({ status: 'interrupted' })
})
