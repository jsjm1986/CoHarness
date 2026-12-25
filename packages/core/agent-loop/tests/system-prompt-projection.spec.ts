import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SurfaceIntent } from '@deepseek-ai/dsh-session'
import { SystemPromptProjection } from '../src/runtime-context.ts'
import type { SystemPromptCommit, SystemPromptDecisionInput } from '../src/runtime-context.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test-compaction': { kind: 'test-compaction' } & import('@deepseek-ai/dsh-llm').ContextFormed
  }
}

const REPLACING: SystemPromptDecisionInput = { inHistory: false, startsSeries: false }
const CONTINUING: SystemPromptDecisionInput = { inHistory: true, startsSeries: false }
const NEW_SERIES: SystemPromptDecisionInput = { inHistory: true, startsSeries: true }

async function sessionStore(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  return ctx
}

function appendUser(session: Session, text: string) {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

function commit(session: Session, turn: number, decision: SystemPromptCommit | undefined) {
  if (decision === undefined) throw new Error('expected a system prompt commit')
  return session.append('system/message', { turn, step: 1, message: decision.message }, decision.intent)
}

function replaceOf(seq: number): SurfaceIntent {
  const at = SessionSeq(seq)
  return { surfaceOp: { op: 'replace', startSeq: at, endSeq: at }, sourceEventSeqs: [at] }
}

describe('SystemPromptProjection', () => {
  it('adopts an unchanged legacy head and uses attributed deltas for subsequent changes', async (test) => {
    const ctx = await sessionStore()
    test.onTestFinished(() => ctx.fiber.dispose())
    const session = ctx.sessions.create(SessionId('legacy-head'))
    const first = { name: 'policy', order: 0, text: 'Read only.' }
    const other = { name: 'mode', order: 1, text: 'Plan.' }
    const text = 'Read only.\n\nPlan.'
    commit(session, 1, new SystemPromptProjection(session).reserve(text)[0])
    const restored = new SystemPromptProjection(session)
    expect(restored.project(text, CONTINUING, [first, other])).toEqual([])
    const [delta] = restored.project('Read only.\n\nReview.', CONTINUING, [first, { ...other, text: 'Review.' }])
    expect(delta).toMatchObject({
      intent: { surfaceOp: 'append' },
      message: { content: [{ text: 'The following replaces the earlier instructions from mode.' }, { text: 'Review.' }] },
    })
  })

  it('rebuilds changed legacy instructions at the head and retires the older tail', async (test) => {
    const ctx = await sessionStore()
    test.onTestFinished(() => ctx.fiber.dispose())
    const session = ctx.sessions.create(SessionId('legacy-tail'))
    const existing = new SystemPromptProjection(session)
    const head = commit(session, 1, existing.reserve('Legacy instructions.')[0])
    appendUser(session, 'start')
    const tail = commit(session, 2, existing.project('Revised instructions.', CONTINUING)[0])
    const sections = [{ name: 'policy', order: 0, text: 'Read only.' }, { name: 'mode', order: 1, text: 'Plan.' }]
    const text = 'Read only.\n\nPlan.'
    const changes = new SystemPromptProjection(session).project(text, CONTINUING, sections)
    expect(changes.map(change => change.intent)).toEqual([replaceOf(tail.seq), replaceOf(head.seq)])
    for (const change of changes) commit(session, 3, change)
    expect(session.deriveMessages().map(message => message.content)).toEqual([
      [{ type: 'text', text: 'Read only.' }, { type: 'text', text: 'Plan.' }], [{ type: 'text', text: 'start' }],
    ])
    expect(new SystemPromptProjection(session).project(text, CONTINUING, sections)).toEqual([])
  })

  it('clears multiblock and nontext system nodes rather than treating them as dormant', async () => {
    const ctx = await sessionStore()
    try {
      const session = ctx.sessions.create(SessionId('system-prompt-multiblock'))
      const base = createSystemMessage('old')
      session.append('system/message', { turn: 1, step: 1, message: {
        ...base, content: [{ type: 'text', text: 'old ' }, { type: 'text', text: 'instructions' }],
      } }, { surfaceOp: 'append' })
      appendUser(session, 'hello')
      session.append('system/message', { turn: 1, step: 1, message: {
        ...createSystemMessage('tail'), content: [{ type: 'reasoning', text: 'retained content' }],
      } }, { surfaceOp: 'append' })
      const projection = new SystemPromptProjection(session)
      for (const update of projection.project('', CONTINUING)) commit(session, 2, update)
      expect(session.deriveMessages().map(message => message.role)).toEqual(['user'])
      expect(projection.project('', CONTINUING)).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('appends the first rendered prompt, skips an unchanged one, and replaces the retained node on change', async () => {
    const ctx = await sessionStore()
    const session = ctx.sessions.create(SessionId('system-prompt-fresh'))
    const projection = new SystemPromptProjection(session)

    const first = projection.project('v1', REPLACING)[0]
    expect(first?.intent).toEqual({ surfaceOp: 'append' })
    expect(first?.message.role).toBe('system')
    expect(first?.message.source).toEqual({ kind: 'system-prompt' })
    const head = commit(session, 1, first)
    appendUser(session, 'hello')

    expect(projection.project('v1', REPLACING)[0]).toBeUndefined()
    const second = projection.project('v2', REPLACING)[0]
    expect(second?.intent).toEqual(replaceOf(head.seq))
    const replaced = commit(session, 2, second)
    expect(session.surface.nodes[0]).toBe(replaced.seq)
    expect(projection.project('v2', REPLACING)[0]).toBeUndefined()

    // An emptied prompt keeps the head node with empty content, which projects to no wire message.
    const emptied = projection.project('', REPLACING)[0]
    expect(emptied?.message.content).toEqual([])
    commit(session, 3, emptied)
    expect(session.deriveMessages().map(message => message.role)).toEqual(['user'])
    expect(projection.project('', REPLACING)[0]).toBeUndefined()
    expect(projection.project('v3', REPLACING)[0]?.intent).toMatchObject({ surfaceOp: { op: 'replace' } })
  })

  it('reserves an empty head before user history and replaces it when a prompt appears', async () => {
    const ctx = await sessionStore()
    try {
      const session = ctx.sessions.create(SessionId('system-prompt-empty-head'))
      const projection = new SystemPromptProjection(session)
      const first = projection.project('', REPLACING)[0]
      expect(first?.intent).toEqual({ surfaceOp: 'append' })
      expect(first?.message.content).toEqual([])
      const head = session.append('system/message', { turn: 1, step: 1, message: first!.message }, first!.intent)
      const user = appendUser(session, 'hello')
      expect(session.surface.nodes).toEqual([head.seq, user.seq])
      expect(session.deriveMessages().map(message => message.role)).toEqual(['user'])
      expect(projection.project('', REPLACING)).toEqual([])

      const next = projection.project('Follow this guidance.', REPLACING)[0]
      expect(next?.intent).toEqual({
        surfaceOp: { op: 'replace', startSeq: head.seq, endSeq: head.seq },
        sourceEventSeqs: [head.seq],
      })
      const replacement = session.append('system/message', { turn: 2, step: 1, message: next!.message }, next!.intent)
      expect(session.surface.nodes).toEqual([replacement.seq, user.seq])
      expect(session.deriveMessages()).toEqual([next!.message, user.data])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reads the surviving system node from the log, including one restored as "no prompt"', async () => {
    const ctx = await sessionStore()
    const session = ctx.sessions.create(SessionId('system-prompt-replay'))
    const stale = session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('stale') }, { surfaceOp: 'append' })
    appendUser(session, 'hello')
    const current = session.append('system/message', { turn: 2, step: 1, message: createSystemMessage('current') }, replaceOf(stale.seq))

    const projection = new SystemPromptProjection(session)
    expect(projection.project('current', REPLACING)[0]).toBeUndefined()
    expect(projection.project('next', REPLACING)[0]?.intent).toEqual(replaceOf(current.seq))

    const emptySession = ctx.sessions.create(SessionId('system-prompt-empty-replay'))
    const empty = emptySession.append('system/message', { turn: 1, step: 1, message: createSystemMessage('') }, { surfaceOp: 'append' })
    appendUser(emptySession, 'hello')
    const emptyProjection = new SystemPromptProjection(emptySession)
    expect(emptyProjection.project('', REPLACING)[0]).toBeUndefined()
    expect(emptyProjection.project('now present', REPLACING)[0]?.intent).toEqual(replaceOf(empty.seq))
  })

  it('appends again after a replacement shadowed a system node that was not the head', async () => {
    const ctx = await sessionStore()
    const session = ctx.sessions.create(SessionId('system-prompt-shadowed'))
    const projection = new SystemPromptProjection(session)
    appendUser(session, 'before any prompt')
    const late = projection.project('late prompt', REPLACING)[0]
    expect(late?.intent).toEqual({ surfaceOp: 'append' })
    const node = commit(session, 1, late)
    expect(session.surface.nodes.indexOf(node.seq)).toBe(1)
    expect(projection.project('late prompt', REPLACING)[0]).toBeUndefined()

    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'summary' }],
      source: { kind: 'test-compaction' },
    }), replaceOf(node.seq))
    expect(projection.project('late prompt', REPLACING)[0]?.intent).toEqual({ surfaceOp: 'append' })
  })

  it('appends a changed prompt after cached history on an in-history route while the series continues', async () => {
    const ctx = await sessionStore()
    const session = ctx.sessions.create(SessionId('system-prompt-in-history'))
    const projection = new SystemPromptProjection(session)
    const head = commit(session, 1, projection.project('v1', CONTINUING)[0])
    appendUser(session, 'hello')

    expect(projection.project('v1', CONTINUING)[0]).toBeUndefined()
    const update = projection.project('v2', CONTINUING)[0]
    expect(update?.intent).toEqual({ surfaceOp: 'append' })
    const appended = commit(session, 2, update)
    expect(session.surface.nodes).toEqual([head.seq, expect.any(Number), appended.seq])
    expect(session.deriveMessages().map(message => message.role)).toEqual(['system', 'user', 'system'])
    expect(projection.project('v2', CONTINUING)[0]).toBeUndefined()

    // The effective prompt is the latest surviving node: a further change compares against it.
    appendUser(session, 'more')
    const third = projection.project('v3', CONTINUING)[0]
    expect(third?.intent).toEqual({ surfaceOp: 'append' })
    commit(session, 3, third)
    expect(session.deriveMessages().flatMap(message => message.role === 'system' ? [message.content[0]] : []))
      .toEqual([{ type: 'text', text: 'v1' }, { type: 'text', text: 'v2' }, { type: 'text', text: 'v3' }])
  })

  it('keeps the surviving prompt node at a series start when its text already matches', async () => {
    const ctx = await sessionStore()
    const session = ctx.sessions.create(SessionId('system-prompt-series-start-current'))
    const projection = new SystemPromptProjection(session)
    const head = commit(session, 1, projection.project('v1', CONTINUING)[0])
    appendUser(session, 'hello')
    const appended = commit(session, 2, projection.project('v2', CONTINUING)[0])

    // The effective text is already current: re-baselining node 0 would move the same
    // text into the request's first message and invalidate the provider prefix.
    expect(projection.project('v2', NEW_SERIES)).toEqual([])
    expect(session.surface.nodes[0]).toBe(head.seq)
    expect(session.surface.nodes).toContain(appended.seq)
    expect(session.deriveMessages().flatMap(message => message.role === 'system' ? [message.content[0]] : []))
      .toEqual([{ type: 'text', text: 'v1' }, { type: 'text', text: 'v2' }])
  })

  it('re-baselines node 0 and empties later active nodes at a series start', async () => {
    const ctx = await sessionStore()
    const session = ctx.sessions.create(SessionId('system-prompt-series-start'))
    const projection = new SystemPromptProjection(session)
    const head = commit(session, 1, projection.project('v1', CONTINUING)[0])
    appendUser(session, 'hello')

    // A new series already costs the cache, so the change folds into node 0.
    const rebased = projection.project('v2', NEW_SERIES)[0]
    expect(rebased?.intent).toEqual(replaceOf(head.seq))
    const newHead = commit(session, 2, rebased)
    expect(session.surface.nodes[0]).toBe(newHead.seq)

    appendUser(session, 'again')
    const later = commit(session, 3, projection.project('v3', CONTINUING)[0])
    const updates = projection.project('v4', NEW_SERIES)
    expect(updates.map(update => update.intent)).toEqual([replaceOf(later.seq), replaceOf(newHead.seq)])
    for (const update of updates) commit(session, 4, update)
    expect(session.deriveMessages().filter(message => message.role === 'system').map(message => message.content))
      .toEqual([[{ type: 'text', text: 'v4' }]])
    expect(projection.project('v4', CONTINUING)).toEqual([])
  })

  it('empties all active nodes when clearing an in-history prompt', async () => {
    const ctx = await sessionStore()
    const session = ctx.sessions.create(SessionId('system-prompt-in-history-clear'))
    const projection = new SystemPromptProjection(session)
    commit(session, 1, projection.project('v1', CONTINUING)[0])
    appendUser(session, 'hello')
    const update = commit(session, 2, projection.project('v2', CONTINUING)[0])

    const cleared = projection.project('', CONTINUING)
    expect(cleared).toHaveLength(2)
    expect(cleared[0]?.intent).toEqual(replaceOf(update.seq))
    for (const empty of cleared) {
      expect(empty.message.content).toEqual([])
      commit(session, 3, empty)
    }
    expect(session.deriveMessages().map(message => message.role)).toEqual(['user'])
    expect(projection.project('', CONTINUING)).toEqual([])
    expect(projection.project('v3', REPLACING).map(commit => commit.message.content)).toEqual([[{ type: 'text', text: 'v3' }]])
  })
})

describe('named system instructions', () => {
  it('keeps an identical sectioned head through admission and restore, then replaces changed text', async () => {
    const ctx = await sessionStore()
    try {
      const session = ctx.sessions.create(SessionId('sectioned-head'))
      const policy = { name: 'policy', order: 0, text: 'Keep files local.' }
      const resource = { name: 'resource', order: 1, text: 'Use index.', retirement: 'Stop using index.' }
      const sections = [policy, resource]
      const text = 'Keep files local.\n\nUse index.'
      const initial = new SystemPromptProjection(session)
      const head = commit(session, 1, initial.reserve(text, sections)[0])
      expect(head.data.message.source.sections).toHaveLength(2)
      appendUser(session, 'start')
      expect(initial.project(text, REPLACING, sections)).toEqual([])
      const restored = new SystemPromptProjection(session)
      expect(restored.project(text, NEW_SERIES, sections)).toEqual([])
      const changed = 'Keep files local.\n\nUse search.'
      const next = [policy, { ...resource, text: 'Use search.' }]
      const changes = restored.project(changed, REPLACING, next)
      expect(changes).toHaveLength(1)
      expect(changes[0]?.intent).toEqual(replaceOf(head.seq))
      commit(session, 2, changes[0])
      expect(new SystemPromptProjection(session).project(changed, REPLACING, next)).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('records only the changed source with its replacement and rebuilds on a route change', async () => {
    const ctx = await sessionStore()
    try {
      const session = ctx.sessions.create(SessionId('prompt-sources'))
      const stable = { name: 'policy', order: 0, text: 'Keep files local.' }
      const prior = { name: 'mode', order: 1, text: 'Plan only.', replacement: 'New mode.' }
      const current = { ...prior, text: 'Implement.' }
      const original = new SystemPromptProjection(session)
      commit(session, 1, original.reserve('Keep files local.\n\nPlan only.', [stable, prior])[0])
      appendUser(session, 'start')
      const restored = new SystemPromptProjection(session)
      const update = commit(session, 2, restored.project('Keep files local.\n\nImplement.', CONTINUING, [stable, current])[0])
      expect(update.data.message).toMatchObject({
        content: [{ type: 'text', text: 'New mode.' }, { type: 'text', text: 'Implement.' }],
        source: { sections: [{ name: 'mode', state: 'active', order: 1, noticeIndex: [0], contentIndex: 1 }] },
      })
      const resumed = new SystemPromptProjection(session)
      expect(resumed.project('Keep files local.\n\nImplement.', CONTINUING, [stable, current])).toEqual([])
      const rebuilt = resumed.project('Keep files local.\n\nImplement.', REPLACING, [stable, current])
      expect(rebuilt).toHaveLength(2)
      for (const change of rebuilt) commit(session, 3, change)
      expect(session.deriveMessages().filter(message => message.role === 'system').map(message => message.content))
        .toEqual([[{ type: 'text', text: 'Keep files local.\n\nImplement.' }]])
    } finally { await ctx.fiber.dispose() }
  })

  it('retires a removed source once and keeps a pending assembly out of the committed state', async () => {
    const ctx = await sessionStore()
    try {
      const session = ctx.sessions.create(SessionId('prompt-retirement'))
      const first = { name: 'first', order: 0, text: 'One.' }
      const temporary = { name: 'temporary', order: 1, text: 'Two.', retirement: 'Stop using two.' }
      const projection = new SystemPromptProjection(session)
      commit(session, 1, projection.reserve('One.\n\nTwo.', [first, temporary])[0])
      const [retire] = projection.project('One.', CONTINUING, [first])
      expect(retire?.message).toMatchObject({
        content: [{ type: 'text', text: 'Stop using two.' }],
        source: { sections: [{ name: 'temporary', state: 'retired', noticeIndex: [0] }] },
      })
      expect(projection.project('One.\n\nTwo.', CONTINUING, [first, temporary])).toEqual([])
      commit(session, 2, retire)
      expect(new SystemPromptProjection(session).project('One.', CONTINUING, [first])).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('resets the whole prompt on a complete persona change and consolidates after compaction', async () => {
    const ctx = await sessionStore()
    try {
      const session = ctx.sessions.create(SessionId('prompt-complete'))
      const projection = new SystemPromptProjection(session)
      const initial = [{ name: 'a', order: 0, text: 'A' }, { name: 'b', order: 1, text: 'B' }]
      const persona = [{ name: 'complete', order: 0, text: 'Persona', complete: true }]
      commit(session, 1, projection.reserve('A\n\nB', initial)[0])
      const update = commit(session, 2, projection.project('Persona', CONTINUING, persona)[0])
      expect(update.data.message.source).toMatchObject({ reset: true, complete: true })
      const rebuild = projection.project('Persona', NEW_SERIES, persona)
      for (const change of rebuild) commit(session, 3, change)
      expect(session.deriveMessages().map(message => message.content)).toEqual([[{ type: 'text', text: 'Persona' }]])
    } finally { await ctx.fiber.dispose() }
  })
})
