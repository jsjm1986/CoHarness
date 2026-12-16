/**
 * The `title` projection unit: mounting the title service beside the
 * projection registry serves the current normalized title (last-wins over
 * session/title events, the same events foldSessionTitle consumes) — null
 * before the first title — through the registry snapshot and the change
 * feed; compositions without the registry are unaffected; unmounting the
 * service removes the key (HMR safety). The bespoke session/title mux frame
 * is untouched by this unit (its retirement is the client value-store
 * migration's concern).
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionSeq as SessionSeqType } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionTitleService from '@deepseek-ai/dsh-session-title'

const CONFIG = { fallbackMaxWords: 8, fallbackMaxBytes: 64, maxTitleBytes: 256 }

async function harness(withTitleService: boolean): Promise<{ ctx: Context; session: Session }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  if (withTitleService) await ctx.plugin(SessionTitleService, CONFIG)
  return { ctx, session: ctx.sessions.create(SessionId('titled')) }
}

function appendTitle(session: Session, title: string): SessionSeqType {
  const messageSeq = session.snapshotEvents().find(event =>
    event.type === 'user/message' && event.data.source.kind === 'user')?.seq
    ?? session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Title source' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' }).seq
  return session.append('session/title', {
    title, messageSeqs: [messageSeq], source: { kind: 'fallback' },
  }).seq
}

describe('title projection unit', () => {
  it('serves null before the first title event', async () => {
    const { ctx, session } = await harness(true)
    const snapshot = ctx.sessionProjections.snapshot(session)
    expect(snapshot.values.title).toBeNull()
  })

  it('serves the latest title last-wins and notifies the change feed with the causing seq', async () => {
    const { ctx, session } = await harness(true)
    const changes: { key: string; value: unknown; seq: SessionSeqType }[] = []
    ctx.sessionProjections.onChanged((_session, key, value, seq) => {
      changes.push({ key, value, seq })
    })
    const firstSeq = appendTitle(session, 'First title')
    const secondSeq = appendTitle(session, 'Second title')
    // Unrelated event: same-reference apply, no notification.
    session.append('turn/start', { turn: 1 })
    expect(changes).toEqual([
      { key: 'title', value: null, seq: SessionSeq(0) },
      { key: 'title', value: 'First title', seq: firstSeq },
      { key: 'title', value: 'Second title', seq: secondSeq },
    ])
    const snapshot = ctx.sessionProjections.snapshot(session)
    expect(snapshot.values.title).toBe('Second title')
    expect(snapshot.asOfSeq).toBe(session.seq - 1)
  })

  it('accepts filtered title checkpoints and discards earlier unfiltered state', async () => {
    const { ctx } = await harness(true)

    expect(ctx.sessionProjections.viewCheckpoint({
      title: { ver: 1, seq: SessionSeq(8), val: 'Cached title' },
    })).toEqual({})
    expect(ctx.sessionProjections.viewCheckpoint({
      title: { ver: 2, seq: SessionSeq(8), val: { title: 'Cached title', injectedMessageSeqs: [4] } },
    })).toEqual({ title: 'Cached title' })
  })

  it('keeps the existing title when a legacy candidate cites injected text', async () => {
    const { ctx, session } = await harness(true)
    appendTitle(session, 'Human conversation')
    const injected = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Detached context' }], source: { kind: 'fixture' },
    }), { surfaceOp: 'append' })
    session.append('session/title', {
      title: 'Automatic context title', messageSeqs: [injected.seq], source: { kind: 'fallback' },
    })
    expect(ctx.sessionProjections.snapshot(session).values.title).toBe('Human conversation')
    expect(ctx.sessionTitle.get(session)?.title).toBe('Human conversation')
  })

  it('folds titles already in the log when the service mounts late (lazy cell build)', async () => {
    const { ctx, session } = await harness(false)
    appendTitle(session, 'Pre-mount title')
    await ctx.plugin(SessionTitleService, CONFIG)
    expect(ctx.sessionProjections.snapshot(session).values.title).toBe('Pre-mount title')
  })

  it('has no title key without the title service, and drops it when the service unloads (HMR safety)', async () => {
    const { ctx, session } = await harness(false)
    expect('title' in ctx.sessionProjections.snapshot(session).values).toBe(false)
    const fiber = await ctx.plugin(SessionTitleService, CONFIG)
    appendTitle(session, 'Ephemeral')
    expect(ctx.sessionProjections.snapshot(session).values.title).toBe('Ephemeral')
    await fiber.dispose()
    expect('title' in ctx.sessionProjections.snapshot(session).values).toBe(false)
  })

})
