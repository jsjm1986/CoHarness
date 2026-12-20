import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import SessionStore, { Session, SessionId, SessionLogOffset, SessionSeq, SessionStateRegistry } from '@deepseek-ai/dsh-session'

async function harness() {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const store = await ctx.plugin(SessionStore)
  return { ctx, store }
}

describe('Session data and publication ownership', () => {
  it('separates creation, publication, immutable history and restore', async () => {
    const { ctx } = await harness()
    const id = SessionId('parent')
    const data = ctx.sessionData.create(id, { meta: { cwd: '/project', agentPreset: 'custom', sshTarget: 17 } })
    const prepared = ctx.sessions.prepare(data)
    expect(ctx.sessions.get(id)).toBeUndefined()
    expect(prepared.header).toMatchObject({ cwd: '/project', agentPreset: 'custom', sshTarget: 17 })
    const view = prepared.readonlyView()
    expect(view).toBe(prepared.readonlyView())
    expect(view).not.toHaveProperty('append')
    expect(view.isEmpty).toBe(true)
    const detach = ctx.sessions.enter(prepared)
    ctx.sessions.announce(prepared)
    expect(() => ctx.sessions.prepare(data)).toThrow('already exists')
    prepared.append('turn/start', { turn: 1 })
    const stable = prepared.snapshotData()
    prepared.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(stable.seq).toBe(1)
    expect(view.seq).toBe(2)
    expect(stable.eventAt(SessionSeq(1))).toBeUndefined()
    expect(await stable.readEvents()).toEqual([view.eventAt(SessionSeq(0))])
    expect(() => prepared.snapshotData(SessionLogOffset(3))).toThrow('available prefix')
    expect(() => prepared.snapshotData(SessionLogOffset(1), SessionLogOffset(2))).toThrow('available prefix')
    const child = view.fork(SessionId('child'), { at: SessionSeq(1) })
    expect(child.parentSource).toEqual({ sessionId: id, endSeq: 2 })
    expect(child.header).toMatchObject({ parentSession: id, isSeeded: true, cwd: '/project' })
    expect(child.header.sshTarget).toBeUndefined()
    expect(child.seed?.at(-1)).toMatchObject({ type: 'session/end-seed', data: { inherited: true } })
    prepared.append('turn/start', { turn: 2 })
    expect(ctx.sessions.prepare(child).seq).toBe(3)
    expect(() => stable.fork(SessionId('later'), { at: SessionSeq(1) })).toThrow(/fork boundary/)
    const balanced = prepared.snapshotData(SessionLogOffset(2), SessionLogOffset(1))
    const fork = balanced.fork(SessionId('with-repair'), { at: SessionSeq(1) })
    expect(fork.parentSource?.endSeq).toBe(1)
    expect(fork.inheritedEventCount).toBe(2)
    await detach()
    const saved = structuredClone(view.header)
    const restore = ctx.sessionData.restore(id, {
      seed: [...stable.snapshotEvents()], meta: saved, eventState: 'shared-frozen', inheritedEventCount: SessionLogOffset(0),
    })
    expect(ctx.sessions.prepare(restore).firstLiveSeq).toBe(1)
    expect(Object.isFrozen(saved)).toBe(true)
    expect(() => prepared.append('session/end-seed', {})).toThrow(/outside a SessionStore/)
  })

  it('fences another owner and retired data before publishing a Session', async () => {
    const { ctx, store } = await harness()
    const id = SessionId('stale')
    const service = ctx.sessionData
    const data = service.create(id)
    const session = ctx.sessions.prepare(data)
    const other = await harness()
    expect(() => other.ctx.sessions.prepare(data)).toThrow(/another store/)
    await store.dispose()
    expect(() => service.create(id)).toThrow(/no longer available/)
    expect(() => Session.fromData(data)).toThrow(/no longer available/)
    expect(() => session.readonlyView().fork(id, { at: SessionSeq(0) })).toThrow(/no longer available/)
    expect(() => Session.create(id).readonlyView().fork(id, { at: SessionSeq(0) })).toThrow(/unavailable/)
  })

  it('freezes withdrawn state until re-registration and validates checkpoint declarations', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create()
    const view = session.readonlyView()
    const counter = { key: 'test/count', init: () => 0, apply: (n: number) => n + 1 }
    expect(() => ctx.sessionData.register({ ...counter, stateVersion: 1 })).toThrow('both')
    expect(() => ctx.sessionData.register({ ...counter, stateVersion: -1, stateSchema: { parse: Number } })).toThrow('non-negative')
    const release = ctx.sessionData.register(counter)
    session.append('session/end-seed', {})
    await release()
    session.append('session/end-seed', {})
    expect(view.getState(counter.key)).toEqual({
      value: 1, meta: { seq: 0, stateVersion: undefined, registered: false, error: false },
    })
    expect(session.snapshotData().getState(counter.key)).toBeUndefined()
    expect(() => ctx.sessionData.states.restore(counter.key, undefined, view.header,
      view.inheritedEventCount, view.snapshotEvents(), SessionLogOffset(0))).toThrow('unregistered session state')
    ctx.sessionData.register(counter)
    expect(view.getState(counter.key)?.value).toBe(2)
    expect(view.getStates(['other']).states).toEqual({})
  })

  it('advances a detached projection to a newer cut without replacing it with an older one', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create()
    const view = session.readonlyView()
    session.append('session/end-seed', {})
    session.append('turn/start', { turn: 1 })
    const key = 'test/restore'
    const registry = new SessionStateRegistry()
    registry.register(ctx, { key, init: () => 0, apply: (count: number) => count + 1 })
    const restore = (end: number) => registry.restore(key, undefined, view.header, view.inheritedEventCount,
      view.snapshotEvents(SessionLogOffset(0), SessionLogOffset(end)), SessionLogOffset(0), view)
    expect(restore(1).value).toBe(1)
    expect(restore(2).value).toBe(2)
    expect(restore(1).value).toBe(1)
    expect(registry.getState(view, key)).toMatchObject({ value: 2, meta: { seq: 1 } })
  })

  it('keeps a cell read from the log during batch validation and reuses it on later attempts', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create()
    session.append('session/end-seed', {})
    const view = session.readonlyView()
    const registry = new SessionStateRegistry()
    const key = 'test/hydration'
    registry.register(ctx, {
      key, init: () => 0, apply: (count: number) => count + 1,
      stateVersion: 1, stateSchema: { parse: Number },
    })
    const checkpoint = { [key]: { ver: 1, seq: SessionSeq(0), val: 99 } }
    const values: unknown[] = []
    registry.restoreBatch(checkpoint, view.header, view.inheritedEventCount, view.snapshotEvents(), SessionLogOffset(0), view,
      (_key, _version, entry) => {
        values.push(entry.value)
        expect(registry.getState(view, key)?.value).toBe(1)
      })
    expect(values).toEqual([99])
    expect(registry.restore(key, checkpoint[key], view.header, view.inheritedEventCount,
      view.snapshotEvents(), SessionLogOffset(0), view).value).toBe(1)
  })

  it('refuses to advance live and restored folds across a missing event', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create()
    session.append('session/end-seed', {})
    session.append('turn/start', { turn: 1 })
    const view = session.readonlyView()
    const key = 'test/continuity'
    ctx.sessionData.register({ key, init: () => 0, apply: (count: number) => count + 1 })
    const registry = ctx.sessionData.states
    const suffix = view.snapshotEvents(SessionLogOffset(1))
    for (const event of [undefined, suffix[0]]) {
      expect(() => registry.getState({ ...view, eventAt: () => event }, key)).toThrow('cannot advance across missing seq 0')
    }
    expect(() => registry.restore(key, undefined, view.header, view.inheritedEventCount, suffix, SessionLogOffset(0)))
      .toThrow('cannot restore across missing seq 0')
    expect(view.getState(key)).toMatchObject({ value: 2, meta: { seq: 1, error: false } })
  })

  it('reports the first stopped fold while a separate unit continues to the end of the log', async () => {
    const { ctx } = await harness()
    const session = ctx.sessions.create()
    const view = session.readonlyView()
    const error = new Error('test fold refused the event')
    const key = 'test/stopped'
    ctx.sessionData.register({ key, init: () => 0, apply: () => { throw error } })
    ctx.sessionData.register({ key: 'test/live', init: () => 0, apply: (n: number) => n + 1 })
    session.append('session/end-seed', {})
    session.append('turn/start', { turn: 1 })
    expect(view.getStates()).toMatchObject({
      asOfSeq: 1, error, states: { [key]: 0, 'test/live': 2 },
      meta: { [key]: { seq: -1, error: true }, 'test/live': { seq: 1, error: false } },
    })
  })
})
