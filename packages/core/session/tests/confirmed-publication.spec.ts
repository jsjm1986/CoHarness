/** A conditional writer publishes only a durable immutable candidate. */
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it, onTestFinished } from 'vitest'
import SessionStore, { SessionId, SessionPublicationUncertainError, type SessionEvent } from '../src/index.ts'

it('keeps an unconfirmed reply outside the log, surface and observers until the writer accepts its exact event', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId('question-publication'))
  const reply = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'an accepted answer' }] })
  const started = Promise.withResolvers<SessionEvent>()
  const release = Promise.withResolvers<undefined>()
  const observed: SessionEvent[] = []
  ctx.on('session/event', (_session, event) => { observed.push(event) })
  const publication = session.appendConfirmed(['user/message', reply, { surfaceOp: 'append' }], async (event) => {
    started.resolve(event)
    await release.promise
  })
  const candidate = await started.promise
  try {
    expect(session.writeBarrier).toBeDefined()
    expect(session.seq).toBe(0)
    expect(session.deriveMessages()).toEqual([])
    expect(observed).toEqual([])
    expect(() => session.append('turn/start', { turn: 1 })).toThrow('being published')
  } finally { release.resolve(undefined) }
  expect(await publication).toBe(candidate)
  expect(session.eventAt(candidate.seq)).toBe(candidate)
  expect(observed).toEqual([candidate])
  expect(session.deriveMessages()).toEqual([reply])
  expect(session.writeBarrier).toBeUndefined()
})

it('releases a rejected version and fences the original writer when confirmation becomes unknowable', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId('withdrawn-decision'))
  const rolledBack: number[] = []
  ctx.sessions.registerAppendAdmission((_session, event) => () => { rolledBack.push(event.seq) })
  const failure = new Error('answer version was withdrawn')
  await expect(session.appendConfirmed(['turn/start', { turn: 1 }], () => Promise.reject(failure))).rejects.toBe(failure)
  expect(rolledBack).toEqual([0])
  expect(session.append('turn/start', { turn: 1 }).seq).toBe(0)
  const unknown = new SessionPublicationUncertainError('reload the original work')
  await expect(session.appendConfirmed(['step/start', { turn: 1, step: 1 }], () => Promise.reject(unknown))).rejects.toBe(unknown)
  expect(rolledBack).toEqual([0, 1])
  expect(() => session.append('step/start', { turn: 1, step: 1 })).toThrow(unknown)
  expect(() => ctx.sessions.sealForShutdown(session)).toThrow(unknown)
  expect(session.seq).toBe(1)
})

it('drains a durable confirmation before detach and refuses later publications', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.prepare(SessionId('confirmed-before-detach'))
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const order: string[] = []
  ctx.on('session/event', () => { order.push('confirmed') })
  ctx.on('session/disposed', () => { order.push('detached') })
  const publication = session.appendConfirmed(['turn/start', { turn: 1 }], async () => {
    started.resolve(undefined)
    await release.promise
  })
  await started.promise
  const drained = detach()
  try {
    expect(drained).toBeDefined()
    expect(detach()).toBe(drained)
    expect(ctx.sessions.get(session.id)).toBe(session)
    expect(() => session.append('turn/start', { turn: 2 })).toThrow('detaching')
    expect(order).toEqual([])
  } finally { release.resolve(undefined) }
  await Promise.all([publication, drained])
  expect(ctx.sessions.get(session.id)).toBeUndefined()
  expect(order).toEqual(['confirmed', 'detached'])
})
