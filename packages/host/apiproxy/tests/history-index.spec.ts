import { Context } from '@deepseek-ai/cordis'
import { CollaborationError } from '@deepseek-ai/dsh-collaboration'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { type Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApiProxy } from '../src/api-proxy.ts'
import { RpcId } from '../src/api/rpc.ts'

async function navigation() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(UserQuestions)
  const api = createApiProxy(ctx, { cwd: '/tmp', defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }) })
  const read = async (session: Session, maxItems = 2_000) => {
    const { result } = await api.sessions.historyIndex({
      rpcId: RpcId('navigation'), payload: { sessionId: session.id, maxItems },
    })
    if (!result.ok) throw new Error(result.error.code)
    return result.value
  }
  return { ctx, read }
}

function open(session: Session, turn: number, question = String(turn)) {
  const start = session.append('turn/start', { turn })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: question }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  return start.seq
}

function close(session: Session, turn: number) {
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

it('reuses authorized marker data and rereads only the final turn and appended turns', async () => {
  const { ctx, read } = await navigation()
  const session = ctx.sessions.create()
  const snapshots = vi.spyOn(session, 'snapshotEvents')
  open(session, 1)
  close(session, 1)
  const start = open(session, 2)
  const first = await read(session)
  const expected = structuredClone(first)
  first.items[0]!.prompt = 'mutated'
  first.items.pop()
  first.asOfSeq = -1
  expect(await read(session)).toEqual(expected)
  expect(snapshots).toHaveBeenCalledTimes(1)

  session.append('assistant/message', {
    turn: 2, step: 1, stream: [], message: createAssistantMessage({
      content: [{ type: 'text', text: 'reply' }], source: { provider: 'test', model: 'test' },
    }),
  }, { surfaceOp: 'append' })
  close(session, 2)
  open(session, 3)
  expect(await read(session)).toEqual({
    asOfSeq: 8, totalTurns: 3, truncated: false,
    items: [
      { turn: 1, startSeq: 0, endSeq: 2, prompt: '1' },
      { turn: 2, startSeq: 3, endSeq: 6, prompt: '2', response: 'reply' },
      { turn: 3, startSeq: 7, endSeq: 8, prompt: '3' },
    ],
  })
  expect(snapshots).toHaveBeenLastCalledWith(SessionLogOffset(start))

  ctx.provide('collaboration', { capture: () => ({ authorize: () => { throw new CollaborationError('forbidden') } }) } as never)
  await expect(read(session)).rejects.toThrow('collaboration-forbidden')
  expect(snapshots).toHaveBeenCalledTimes(2)
})

it('resamples when a new turn exceeds capacity or the requested limit changes', async () => {
  const { ctx, read } = await navigation()
  const session = ctx.sessions.create()
  expect(await read(session, 3)).toEqual({ asOfSeq: -1, totalTurns: 0, items: [], truncated: false })
  await expect(read(session, 0)).rejects.toThrow('internal')
  for (let turn = 1; turn <= 3; turn++) {
    open(session, turn)
    close(session, turn)
  }
  const markers = async (limit: number) => (await read(session, limit)).items.map(item => item.turn)
  expect(await markers(3)).toEqual([1, 2, 3])
  open(session, 4)
  expect(await markers(3)).toEqual([1, 3, 4])
  expect(await markers(1)).toEqual([1])
  close(session, 4)
  open(session, 5)
  expect(await markers(1)).toEqual([1])
  expect(await markers(5)).toEqual([1, 2, 3, 4, 5])
})

it('reuses sealed previews even when sampling changes and refreshes the open turn', async () => {
  const { ctx, read } = await navigation()
  const session = ctx.sessions.create()
  for (let turn = 1; turn <= 4; turn++) {
    open(session, turn)
    if (turn < 4) close(session, turn)
  }
  const snapshots = session.snapshotEvents.bind(session)
  expect((await read(session, 3)).items.map(item => item.turn)).toEqual([1, 3, 4])
  const readQuestion = vi.fn<(seq: number) => void>()
  vi.spyOn(session, 'snapshotEvents').mockImplementation((from, to) => snapshots(from, to).map(event =>
    event.type === 'user/message'
      ? { ...event, get data() { readQuestion(event.seq); return event.data } }
      : event))
  session.append('assistant/message', {
    turn: 4, step: 1, stream: [], message: createAssistantMessage({
      content: [{ type: 'text', text: 'latest' }], source: { provider: 'test', model: 'test' },
    }),
  }, { surfaceOp: 'append' })
  expect((await read(session, 3)).items.at(-1)?.response).toBe('latest')
  expect(new Set(readQuestion.mock.calls.map(([seq]) => seq))).toEqual(new Set([10]))

  readQuestion.mockClear()
  close(session, 4)
  open(session, 5)
  close(session, 5)
  open(session, 6)
  expect((await read(session, 3)).items.map(item => item.turn)).toEqual([1, 4, 6])
  expect(new Set(readQuestion.mock.calls.map(([seq]) => seq))).toEqual(new Set([10, 17]))
})

it('retains a single resident index and separates identical IDs across Session lifetimes', async () => {
  const { ctx, read } = await navigation()
  const original = ctx.sessions.prepare(SessionId('same'))
  const detach = ctx.sessions.enter(original)
  ctx.sessions.announce(original)
  const snapshots = vi.spyOn(original, 'snapshotEvents')
  open(original, 1, '  original\u00a0text  with\r\nmixed\t spacing ')
  await read(original)
  await read(ctx.sessions.create())
  expect((await read(original)).items[0]?.prompt).toBe('original text with mixed spacing')
  expect(snapshots).toHaveBeenCalledTimes(2)
  await detach()
  const replacement = ctx.sessions.create(original.id)
  open(replacement, 1, 'replacement')
  expect((await read(replacement)).items[0]?.prompt).toBe('replacement')
})
