import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { describe, expect, it, vi } from 'vitest'
import { inboxProjectionDefinition, ReactLoopInbox } from '../src/inbox.ts'

function unsupportedInbox(): Agent['inbox'] {
  const rejectMutation = (): never => {
    throw new Error('this test Agent does not support Inbox mutations')
  }
  return {
    nextTurn: [], nextStep: [], clear: rejectMutation, append: rejectMutation,
    prepend: rejectMutation, replace: rejectMutation, remove: rejectMutation, splice: rejectMutation,
  }
}

function stubAgent(rawId: string, overrides: Partial<Agent> = {}): Agent {
  const id = SessionId(rawId)
  const session = overrides.session ?? Session.create(id)
  const ctx = overrides.ctx ?? new Context()
  return {
    id,
    options: {},
    session,
    inbox: unsupportedInbox(),
    status: 'idle',
    ctx,
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
    ...overrides,
  }
}

async function inboxAgent(rawId: string, limits?: { maxMessages?: number; maxBytes?: number }): Promise<{
  ctx: Context
  session: Session
  agent: Agent
  inbox: ReactLoopInbox
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  ctx.sessionProjections.register(inboxProjectionDefinition)
  const session = ctx.sessions.create(SessionId(rawId))
  const agent = stubAgent(rawId, { ctx, session })
  const inbox = new ReactLoopInbox(ctx.sessionProjections, session, agentEvents(ctx, agent), limits)
  Object.assign(agent, { inbox })
  return { ctx, session, agent, inbox }
}

async function reconstructPersistedInbox(
  rawId: string,
  populate: (session: Session) => void,
): Promise<Error> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId(rawId))
  populate(session)
  await ctx.plugin(SessionProjectionRegistry)
  ctx.sessionProjections.register(inboxProjectionDefinition)
  const agent = stubAgent(rawId, { ctx, session })
  const inbox = new ReactLoopInbox(ctx.sessionProjections, session, agentEvents(ctx, agent))
  try {
    void inbox.nextTurn
  } catch (error: unknown) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('persisted inbox reconstruction unexpectedly succeeded')
}

describe('ReactLoopInbox', () => {
  it.each(['claim', 'clear'] as const)('preserves both queues when admission rejects the second %s splice', async (operation) => {
    const { ctx, inbox, session } = await inboxAgent('atomic-inbox')
    const message = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const step = message('step')
    const turn = message('turn')
    inbox.append('next-step', step)
    inbox.append('next-turn', turn)
    const before = session.snapshotEvents()
    const dispose = ctx.sessions.registerAppendAdmission((_session, event) => {
      if (event.type === 'agent/inbox/spliced' && event.data.target === 'next-turn') throw new Error('storage full')
      return undefined
    })
    expect(() => {
      if (operation === 'claim') inbox.claim('next-turn', 1)
      else inbox.clear()
    }).toThrow('storage full')
    expect(inbox.nextStep).toEqual([step])
    expect(inbox.nextTurn).toEqual([turn])
    expect(session.snapshotEvents()).toEqual(before)
    await dispose()
    expect(inbox.claim('next-turn', 1)).toEqual([step, turn])
    expect(inbox.hasPending).toBe(false)
  })

  it('rejects non-positive or non-integer admission limits at construction', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    ctx.sessionProjections.register(inboxProjectionDefinition)
    const session = ctx.sessions.create(SessionId('inbox-limits'))
    const agent = stubAgent('inbox-limits', { ctx, session })
    const dispatch = agentEvents(ctx, agent)
    const build = (limits: { maxMessages?: number; maxBytes?: number }): ReactLoopInbox =>
      new ReactLoopInbox(ctx.sessionProjections, session, dispatch, limits)

    for (const limits of [
      { maxMessages: 0 }, { maxMessages: -1 }, { maxMessages: 1.5 }, { maxMessages: Number.NaN },
      { maxBytes: 0 }, { maxBytes: -2 }, { maxBytes: 0.5 },
    ]) {
      expect(() => build(limits)).toThrow('must be a positive safe integer')
    }
  })

  it('reads the shared projection without owning its registration', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const unregister = ctx.sessionProjections.register(inboxProjectionDefinition)
    const session = ctx.sessions.create(SessionId('inbox-projection'))
    const pending = createUserMessage({
      content: [{ type: 'text', text: 'pending' }],
      source: { kind: 'user' },
    })
    session.append('agent/inbox/spliced', {
      target: 'next-turn', start: 0, inserted: [pending],
    })
    const agent = stubAgent('inbox-projection', { ctx, session })
    const dispatch = agentEvents(ctx, agent)
    const first = new ReactLoopInbox(ctx.sessionProjections, session, dispatch)
    const second = new ReactLoopInbox(ctx.sessionProjections, session, dispatch)

    expect(first.nextTurn).toEqual([pending])
    expect(second.nextTurn).toEqual([pending])
    expect(ctx.sessionProjections.stateOf(session, 'inbox')).toEqual({
      'next-turn': [pending],
      'next-step': [],
    })

    unregister()
    expect(ctx.sessionProjections.stateOf(session, 'inbox')).toBeUndefined()
    expect(() => first.nextTurn).toThrow('its projection registration is not active')
  })

  it('rejects invalid durable coordinates and duplicate identities during reconstruction', async () => {
    const outOfRange = await reconstructPersistedInbox('invalid-inbox-range', (session) => {
      session.append('agent/inbox/spliced', {
        target: 'next-turn', start: 0, removedCount: 1, inserted: [],
      })
    })
    expect(outOfRange.message).toBe('invalid persisted inbox splice at session seq 0')
    expect((outOfRange.cause as Error).message).toBe('invalid inbox splice')

    const pending = createUserMessage({
      content: [{ type: 'text', text: 'duplicate' }],
      source: { kind: 'user' },
    })
    const duplicate = await reconstructPersistedInbox('invalid-inbox-duplicate', (session) => {
      session.append('agent/inbox/spliced', {
        target: 'next-turn', start: 0, inserted: [pending],
      })
      session.append('agent/inbox/spliced', {
        target: 'next-step', start: 0, inserted: [pending],
      })
    })
    expect(duplicate.message).toBe('invalid persisted inbox splice at session seq 1')
    expect((duplicate.cause as Error).message).toBe(`message "${pending.id}" is already pending`)
  })

  it('projects inherited inbox events in a forked session', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    ctx.sessionProjections.register(inboxProjectionDefinition)
    const parent = ctx.sessions.create(SessionId('inbox-fork-parent'))
    const parentAgent = stubAgent('inbox-fork-parent', { ctx, session: parent })
    const parentInbox = new ReactLoopInbox(ctx.sessionProjections, parent, agentEvents(ctx, parentAgent))
    const inherited = createUserMessage({
      content: [{ type: 'text', text: 'parent pending' }],
      source: { kind: 'user' },
    })
    parentInbox.append('next-turn', inherited)
    const child = ctx.sessions.fork(parent, undefined, SessionId('inbox-fork-child'))
    const childAgent = stubAgent('inbox-fork-child', { ctx, session: child })
    const childInbox = new ReactLoopInbox(ctx.sessionProjections, child, agentEvents(ctx, childAgent))

    expect(child.inheritedEventCount).toBe(parent.snapshotEvents().length)
    expect(childInbox.nextTurn).toEqual([inherited])

    const own = createUserMessage({
      content: [{ type: 'text', text: 'child pending' }],
      source: { kind: 'user' },
    })
    childInbox.append('next-turn', own)
    expect(childInbox.nextTurn).toEqual([inherited, own])
  })

  it('updates the projection cell before session observers run', async () => {
    const { ctx, session, inbox } = await inboxAgent('inbox-live-projection')
    const pending = createUserMessage({
      content: [{ type: 'text', text: 'direct' }],
      source: { kind: 'user' },
    })
    let observed: readonly UserMessage[] | undefined
    ctx.on('session/event', (subject, event) => {
      if (subject === session && event.type === 'agent/inbox/spliced') {
        observed = ctx.sessionProjections.stateOf(session, 'inbox')?.['next-turn']
      }
    })

    inbox.append('next-turn', pending)

    expect(observed).toEqual([pending])
    expect(ctx.sessionProjections.stateOf(session, 'inbox')).toEqual({
      'next-turn': [pending], 'next-step': [],
    })
  })

  it('replaces a pending message by identity across both lists', async () => {
    const { ctx, agent } = await inboxAgent('replace-inbox')
    const inserted: UserMessage[] = []
    const discarded: UserMessage[] = []
    ctx.on('agent/inbox/inserted', ({ message }) => void inserted.push(message))
    ctx.on('agent/inbox/discarded', ({ message }) => void discarded.push(message))
    const original = createUserMessage({
      content: [{ type: 'text', text: 'original' }],
      source: { kind: 'user' },
    })
    const nextStep = createUserMessage({
      content: [{ type: 'text', text: 'step' }],
      source: { kind: 'user' },
    })
    const replacement = createUserMessage({
      content: [{ type: 'text', text: 'replacement' }],
      source: { kind: 'user' },
    })
    const editedStep = freezeMessage({
      ...nextStep,
      content: [{ type: 'text', text: 'edited step' }],
    })
    agent.inbox.append('next-turn', original)
    agent.inbox.append('next-step', nextStep)

    expect(agent.inbox.replace(createUserMessage({
      content: [{ type: 'text', text: 'missing' }],
      source: { kind: 'user' },
    }).id, replacement)).toBe(false)
    expect(agent.inbox.replace(original.id, replacement)).toBe(true)
    expect(agent.inbox.replace(nextStep.id, editedStep)).toBe(true)
    expect(agent.inbox.nextTurn).toEqual([replacement])
    expect(agent.inbox.nextStep).toEqual([editedStep])
    expect(discarded).toEqual([original, nextStep])
    expect(inserted).toEqual([original, nextStep, replacement, editedStep])
    expect(() => { agent.inbox.replace(editedStep.id, replacement) })
      .toThrow(`message "${replacement.id}" is already pending`)
  })

  it('normalizes splice coordinates, rejects duplicate identities, and reports missing removals', async () => {
    const { agent } = await inboxAgent('splice-inbox')
    const first = createUserMessage({
      content: [{ type: 'text', text: 'first' }],
      source: { kind: 'user' },
    })
    const second = createUserMessage({
      content: [{ type: 'text', text: 'second' }],
      source: { kind: 'user' },
    })
    const prefixed = createUserMessage({
      content: [{ type: 'text', text: 'prefixed' }],
      source: { kind: 'user' },
    })

    agent.inbox.splice('next-turn', Number.NaN, Number.NaN, [first, second])
    expect(agent.inbox.nextTurn).toEqual([first, second])
    expect(agent.inbox.splice('next-turn', -1, 1, [])).toEqual([second])
    agent.inbox.prepend('next-turn', prefixed)
    expect(agent.inbox.nextTurn).toEqual([prefixed, first])
    expect(agent.inbox.remove(second.id)).toBe(false)
    expect(() => { agent.inbox.append('next-step', first) }).toThrow(`message "${first.id}" is already pending`)
  })

  it('clears both pending lists as durable cancellations', async () => {
    const { ctx, session, agent, inbox } = await inboxAgent('clear-inbox')
    const discarded: UserMessage[] = []
    ctx.on('agent/inbox/discarded', ({ message }) => void discarded.push(message))
    const nextTurn = createUserMessage({ content: [{ type: 'text', text: 'turn' }], source: { kind: 'user' } })
    const nextStep = createUserMessage({ content: [{ type: 'text', text: 'step' }], source: { kind: 'user' } })
    agent.inbox.append('next-turn', nextTurn)
    agent.inbox.append('next-step', nextStep)
    const beforeClear = session.snapshotEvents().length

    agent.inbox.clear()

    expect(inbox.hasPending).toBe(false)
    expect(discarded).toEqual([nextStep, nextTurn])
    expect(session.snapshotEvents().slice(beforeClear).map(event => event.type === 'agent/inbox/spliced'
      ? event.data
      : event.type)).toEqual([
      { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
      { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
    ])

    agent.inbox.clear()
    expect(session.snapshotEvents()).toHaveLength(beforeClear + 2)
  })

  it.each([{ maxMessages: 1 }, { maxBytes: 1 }])('drains restored messages over tighter limits %j', async (limits) => {
    const { ctx, session, inbox } = await inboxAgent('bounded-inbox-recovery', limits)
    const messages = ['first', 'second', 'third', 'fourth'].map(text =>
      createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    try {
      session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: messages })
      expect(inbox.claim('next-turn', 1)).toEqual(messages.slice(0, 1))
      expect(inbox.remove(messages[1]!.id)).toBe(true)
      expect(inbox.nextTurn).toEqual(messages.slice(2))
      expect(() => { inbox.append('next-step', messages[0]!) }).toThrow(/limit reached/)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('enforces count and UTF-8 byte quotas across both targets', async () => {
    const { agent } = await inboxAgent('bounded-inbox', { maxMessages: 2, maxBytes: 300 })
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
    const third = createUserMessage({ content: [{ type: 'text', text: 'third' }], source: { kind: 'user' } })

    agent.inbox.append('next-turn', first)
    agent.inbox.append('next-step', second)
    expect(() => { agent.inbox.append('next-turn', third) }).toThrow('inbox message limit reached')
    expect(agent.inbox.nextTurn).toEqual([first])
    expect(agent.inbox.nextStep).toEqual([second])

    const { agent: tiny } = await inboxAgent('tiny-inbox', { maxBytes: 1 })
    expect(() => { tiny.inbox.append('next-turn', first) }).toThrow('inbox byte limit reached')
  })

  it('applies the UTF-8 quota to a replacement committed by another inbox writer', async () => {
    const original = createUserMessage({ content: [{ type: 'text', text: '原文' }], source: { kind: 'user' } })
    const extra = createUserMessage({ content: [{ type: 'text', text: '附录' }], source: { kind: 'user' } })
    const replacement = freezeMessage({ ...original, content: [{ type: 'text', text: '替换后的原文' }] })
    const maxBytes = Buffer.byteLength(JSON.stringify(original)) + Buffer.byteLength(JSON.stringify(extra))
    const { ctx, session, inbox } = await inboxAgent('bounded-inbox-after-replacement', { maxBytes })
    try {
      inbox.append('next-turn', original)
      inbox.append('next-step', extra)
      inbox.remove(extra.id)
      session.append('agent/inbox/spliced', {
        target: 'next-turn', start: 0, removedCount: 1, inserted: [replacement],
      })

      expect(() => { inbox.append('next-step', extra) }).toThrow('inbox byte limit reached')
      expect(inbox.nextTurn).toEqual([replacement])
      expect(inbox.nextStep).toEqual([])
      inbox.remove(replacement.id)
      inbox.append('next-step', extra)
      expect(inbox.nextStep).toEqual([extra])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps identity lookup correct after prepend, remove, and replacement', async () => {
    const { agent, inbox } = await inboxAgent('indexed-inbox')
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
    const third = createUserMessage({ content: [{ type: 'text', text: 'third' }], source: { kind: 'user' } })
    agent.inbox.append('next-turn', first)
    agent.inbox.append('next-turn', second)
    agent.inbox.prepend('next-turn', third)
    expect(agent.inbox.remove(first.id)).toBe(true)
    expect(agent.inbox.replace(second.id, first)).toBe(true)
    expect(agent.inbox.nextTurn.map(message => message.id)).toEqual([third.id, first.id])
    expect(agent.inbox.remove(third.id)).toBe(true)
    expect(agent.inbox.remove(first.id)).toBe(true)
    expect(inbox.hasPending).toBe(false)
  })

  it('caches newly inserted message sizes on their committed snapshots', async () => {
    const { agent } = await inboxAgent('cached-inbox-sizes', { maxBytes: 10_000 })
    const first = createUserMessage({ content: [{ type: 'text', text: 'first-cached' }], source: { kind: 'user' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'second-cached' }], source: { kind: 'user' } })
    const stringify = vi.spyOn(JSON, 'stringify')
    try {
      agent.inbox.append('next-turn', first)
      const callsAfterFirst = stringify.mock.calls.length
      agent.inbox.append('next-turn', second)
      const callsOnSecond = stringify.mock.calls.length - callsAfterFirst
      expect(callsAfterFirst).toBe(1)
      expect(callsOnSecond).toBe(1)
    } finally {
      stringify.mockRestore()
    }
  })
})
