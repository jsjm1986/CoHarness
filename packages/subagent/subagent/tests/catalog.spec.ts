import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import {
  SessionLogOffset,
  SessionSeq,
  SESSION_FORMAT_VERSION,
  SessionId,
} from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import {
  subagentCatalogProjectionDefinition,
} from '../src/catalog.ts'
import type { SubagentCatalogState } from '../src/catalog.ts'
import { resolveAgentPath } from '../src/list-children.ts'

const header: SessionHeader = {
  version: SESSION_FORMAT_VERSION,
  id: SessionId('catalog-parent'),
  createdAt: 0,
  isSeeded: false,
}

/** Fold one event list through the pure definition, as the registry does for a log. */
function fold(events: readonly SessionEvent[]): SubagentCatalogState {
  let state = subagentCatalogProjectionDefinition.init(header, SessionLogOffset(0))
  for (const event of events) state = subagentCatalogProjectionDefinition.apply(state, event)
  return state
}

function fact(
  seq: number,
  childId: string,
  childCreatedAt: number,
  descriptor:
    | { readonly version: 0; readonly mode: 'one-shot'; readonly label?: string }
    | { readonly version: 0; readonly mode: 'continuable'; readonly label: string }
    | { readonly version: 1; readonly mode: 'unknown'; readonly label?: string }
    | { readonly version: 2; readonly mode: 'external'; readonly label?: string }
    | { readonly version: 3; readonly mode: 'external'; readonly name: string } = { version: 0, mode: 'one-shot' },
): SessionEvent<'subagent/catalog'> {
  return {
    type: 'subagent/catalog',
    seq: SessionSeq(seq),
    time: 0,
    data: {
      childId: SessionId(childId),
      childCreatedAt,
      ...descriptor,
    },
  }
}

describe('subagent catalog projection', () => {
  it('publishes detached catalog views and changes only for new own facts', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      ctx.sessionProjections.register(subagentCatalogProjectionDefinition)
      const parent = ctx.sessions.create(header.id)
      const changes = vi.fn()
      ctx.sessionProjections.onChanged(changes)
      expect(ctx.sessionProjections.snapshot(parent).values.subagentCatalog).toEqual([])

      parent.append('subagent/catalog', fact(0, 'first', 1, { version: 0, mode: 'one-shot' }).data)
      const first = ctx.sessionProjections.snapshot(parent)
      expect(first.values.subagentCatalog).toEqual([
        { id: SessionId('first'), createdAt: 1, mode: 'one-shot' },
      ])
      changes.mockClear()
      parent.append('session/title', { title: 'Parent', messageSeqs: [], source: { kind: 'user' } })
      expect(changes).not.toHaveBeenCalled()
      parent.append('subagent/catalog', fact(2, 'second', 2, { version: 0, mode: 'continuable', label: 'Next' }).data)
      expect(changes).toHaveBeenCalledOnce()
      expect(first.values.subagentCatalog).toHaveLength(1)
      const second = ctx.sessionProjections.snapshot(parent)
      expect(second.values.subagentCatalog).toHaveLength(2)
      second.values.subagentCatalog?.pop()
      expect(ctx.sessionProjections.snapshot(parent).values.subagentCatalog).toHaveLength(2)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('preserves event order across chunk rollover and checkpoint restoration', () => {
    const first = fold(Array.from({ length: 64 }, (_, i) =>
      fact(i, `child-${i}`, 130 - i, { version: 0, mode: 'one-shot' })))
    const checkpoint = JSON.stringify(first)
    let state = first
    for (let i = 64; i < 130; i += 1) {
      state = subagentCatalogProjectionDefinition.apply(
        state, fact(i, `child-${i}`, 130 - i, { version: 0, mode: 'one-shot' }),
      )
    }
    const restored = subagentCatalogProjectionDefinition.stateSchema.parse(
      JSON.parse(JSON.stringify(state)),
    )

    expect(JSON.stringify(first)).toBe(checkpoint)
    expect(subagentCatalogProjectionDefinition.wire.view(first)).toHaveLength(64)
    expect(subagentCatalogProjectionDefinition.wire.view(restored).map(entry => entry.id))
      .toEqual(Array.from({ length: 130 }, (_, i) => SessionId(`child-${i}`)))
  })

  it('validates recursive chunk state and materializes every label variant in event order', () => {
    const events: SessionEvent[] = [
      fact(0, 'child-b', 1, { version: 0, mode: 'one-shot' }),
      fact(1, 'child-a', 1, { version: 0, mode: 'one-shot', label: 'once' }),
      fact(2, 'child-d', 3, { version: 0, mode: 'continuable', label: 'later' }),
    ]
    const state = fold(events)

    expect(subagentCatalogProjectionDefinition.stateSchema.parse(JSON.parse(JSON.stringify(state))))
      .toEqual(state)
    const view = subagentCatalogProjectionDefinition.wire.view(state)
    expect(subagentCatalogProjectionDefinition.wire.viewSchema.parse(JSON.parse(JSON.stringify(view)))).toEqual(view)
    expect(() => subagentCatalogProjectionDefinition.wire.viewSchema.parse([
      { id: 'bad', createdAt: 1, mode: 'continuable' },
    ])).toThrow()
    expect(view).toEqual([
      { id: SessionId('child-b'), createdAt: 1, mode: 'one-shot' },
      { id: SessionId('child-a'), createdAt: 1, mode: 'one-shot', label: 'once' },
      { id: SessionId('child-d'), createdAt: 3, mode: 'continuable', label: 'later' },
    ])
  })

  it('ignores unrelated and inherited events without changing state', () => {
    const seededHeader = { ...header, isSeeded: true }
    const initial = subagentCatalogProjectionDefinition.init(seededHeader, SessionLogOffset(2))
    const unrelated = subagentCatalogProjectionDefinition.apply(initial, {
      type: 'turn/start', seq: SessionSeq(2), time: 0, data: { turn: 1 },
    })
    const inherited = subagentCatalogProjectionDefinition.apply(
      unrelated,
      fact(1, 'inherited', 1, { version: 0, mode: 'one-shot' }),
    )

    expect(unrelated).toBe(initial)
    expect(inherited).toBe(initial)
  })

  it.each([
    { version: 9, childId: 'child', childCreatedAt: 0, mode: 'one-shot' },
    { version: 0, childId: 'child', childCreatedAt: 0, mode: 'continuable' },
    { version: 0, childId: 'child', childCreatedAt: -1, mode: 'one-shot' },
  ])('stops at the accepted prefix and refuses name lookup after an invalid fact: %j', async (data) => {
    const ctx = new Context()
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      ctx.sessionProjections.register(subagentCatalogProjectionDefinition)
      const events = [
        fact(0, 'valid-child', 0, { version: 3, mode: 'external', name: 'first' }),
        { type: 'subagent/catalog', seq: SessionSeq(1), time: 0, data } as unknown as SessionEvent,
        fact(2, 'later-child', 2, { version: 3, mode: 'external', name: 'later' }),
      ]
      expect(() => fold(events)).toThrow(z.ZodError)
      const { checkpoint, snapshot } = ctx.sessionProjections.restore({}, events, SessionLogOffset(0), header, SessionLogOffset(0))
      expect(snapshot.error).toBeInstanceOf(z.ZodError)
      expect(snapshot.asOfSeq).toBe(2)
      expect(snapshot.meta.subagentCatalog).toMatchObject({ error: true, seq: 0 })
      expect(checkpoint.subagentCatalog).toEqual({ ver: 4, seq: 0, val: fold(events.slice(0, 1)) })
      expect(snapshot.values.subagentCatalog).toEqual([{ id: 'valid-child', createdAt: 0, mode: 'external', name: 'first' }])
      const session = ctx.sessions.create(header.id)
      session.append('subagent/catalog', fact(0, 'valid-child', 0, { version: 3, mode: 'external', name: 'first' }).data)
      expect(await resolveAgentPath(ctx, header.id, 'first')).toBe('valid-child')
      session.append('subagent/catalog', data as never)
      expect(() => ctx.sessionProjections.stateOf(session, 'subagentCatalog')).toThrow(z.ZodError)
      expect(await resolveAgentPath(ctx, header.id, 'first')).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

it('folds unknown-mode and external executions as leaf discovery rows', () => {
  const state = fold([
    fact(0, 'legacy', 1, { version: 0, mode: 'one-shot' }),
    fact(1, 'synced', 2, { version: 1, mode: 'unknown' }),
    fact(2, 'remote', 3, { version: 2, mode: 'external', label: 'acp' }),
    fact(3, 'continued', 4, { version: 0, mode: 'continuable', label: 'kept' }),
  ])
  expect(subagentCatalogProjectionDefinition.wire.view(state)).toEqual([
    { id: SessionId('legacy'), createdAt: 1, mode: 'one-shot' },
    { id: SessionId('synced'), createdAt: 2, mode: 'unknown' },
    { id: SessionId('remote'), createdAt: 3, mode: 'external', label: 'acp' },
    { id: SessionId('continued'), createdAt: 4, mode: 'continuable', label: 'kept' },
  ])
})

it('rejects mismatched catalog versions and restores checkpointed state', () => {
  const bad = (version: number, mode: string): SessionEvent => ({
    type: 'subagent/catalog',
    seq: SessionSeq(0),
    time: 0,
    data: { version, childId: SessionId('x'), childCreatedAt: 1, mode, label: 'l' },
  } as SessionEvent)
  const state = subagentCatalogProjectionDefinition.init(header, SessionLogOffset(0))
  for (const event of [bad(0, 'external'), bad(1, 'external'), bad(2, 'one-shot'), bad(3, 'external')]) {
    expect(() => subagentCatalogProjectionDefinition.apply(state, event)).toThrow()
  }
})
