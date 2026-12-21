/**
 * Cold-session and degenerate-composition paths of the host ApiProxy:
 * metadata-only listing, Agent-free history reads, subagent ownership
 * isolation, and prompt failure mapping.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { turnBoundaryProjectionDefinition } from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { interruptedTurnClosers, SESSION_FORMAT_VERSION, SessionSeq, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextEventLoopTurn } from 'node:timers/promises'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session'
import AgentRegistry, { installAgentExecutionAdmission } from '@deepseek-ai/dsh-agent'
import { TypertLookupFailure } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { createUserMessage, MessageId } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { UserDocId, type UserDocPromptAttachment } from '@deepseek-ai/dsh-userdoc'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import {
  PersistenceCoordinator,
  SessionFormatUnsupportedError,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  SessionPersistenceReadError,
  type SessionPersistencePage,
  type PersistenceBackend,
  type StoredPrefix,
} from '@deepseek-ai/dsh-session-persistence'
import type { RpcRequest } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { createApiProxy } from '@deepseek-ai/dsh-host-apiproxy'
import { sessionBackedInbox } from '../../../core/agent-loop/tests/inbox-helpers.ts'

const sid = (id: string): SessionId => id as SessionId

let nextRpc = 1
function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId(`cold-${String(nextRpc++)}`), payload }
}

function header(id: string, createdAt: number, extra: Partial<SessionHeader> = {}): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id: sid(id), createdAt, cwd: '/proj', isSeeded: false, ...extra }
}

const userMessage = (seq: number, body: string): SessionEvent => ({
  type: 'user/message',
  seq: SessionSeq(seq),
  time: 2000 + seq,
  data: createUserMessage({ content: [{ type: 'text', text: body }], source: { kind: 'user' } }),
  surfaceOp: 'append',
})

function coldDirectory(ctx: Context, prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(async () => {
    try { await ctx.fiber.dispose() }
    finally { rmSync(root, { recursive: true, force: true }) }
  })
  return root
}

describe('sessions.list cold merge', () => {
  it('verifies only small possibly-blank artifacts and treats every unavailable probe as visible', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const root = coldDirectory(ctx, 'dsh-cold-')
    const smallPath = join(root, 'small.log')
    const largePath = join(root, 'large.log')
    writeFileSync(smallPath, 'x'.repeat(1024))
    writeFileSync(largePath, 'x'.repeat(1025))
    const metas = [
      header('small-blank', 100),
      header('small-conversation', 200),
      header('large-unknown', 300),
      header('cached-nonblank', 400),
      header('locationless', 500, { parentSession: sid('session-parent'), origin: 'subagent' }),
      header('vanished', 600),
      header('read-failure', 700),
    ]
    const readFrom = vi.fn(async (id: SessionId) => {
      if (id === sid('small-blank')) {
        return {
          meta: metas[0]!,
          events: [
            { type: 'turn/start', seq: 0, time: 700, data: { turn: 1 } },
            { type: 'turn/end', seq: 1, time: 701, data: { turn: 1, reason: { kind: 'completed' } } },
          ] as SessionEvent[],
        }
      }
      if (id === sid('small-conversation')) {
        return {
          meta: metas[1]!,
          events: [
            { type: 'turn/start', seq: 0, time: 800, data: { turn: 1 } },
            {
              type: 'user/message', seq: 1, time: 1200,
              data: createUserMessage({ content: [{ type: 'text', text: 'worked' }], source: { kind: 'user' } }),
              surfaceOp: 'append',
            },
          ] as SessionEvent[],
        }
      }
      if (id === sid('read-failure')) throw new Error('simulated read failure')
      throw new Error(`unexpected cold read: ${id}`)
    })
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve((metas).map(header => ({ header }))),
      listHeaders: () => Promise.resolve(metas),
      locate: (meta: SessionHeader) => {
        if (meta.id === sid('large-unknown')) return { kind: 'jsonl', path: largePath }
        if (meta.id === sid('locationless')) return undefined
        if (meta.id === sid('vanished')) return { kind: 'jsonl', path: join(root, 'vanished.log') }
        return { kind: 'jsonl', path: smallPath }
      },
      readFrom,
    } as never)
    ctx.provide('sessionProjectionCache', {
      cachedSnapshot: (meta: SessionHeader) => {
        if (meta.id === sid('small-blank')) {
          return { asOfSeq: 0, values: { sessionListMetadata: { blank: true, visibleContentSeq: null, lastPromptAt: null } } }
        }
        if (meta.id === sid('small-conversation')) {
          return { asOfSeq: 0, values: { sessionListMetadata: { blank: true, visibleContentSeq: null, lastPromptAt: 900 } } }
        }
        if (meta.id === sid('cached-nonblank')) {
          return { asOfSeq: 1, values: { sessionListMetadata: { blank: false, visibleContentSeq: 1, lastPromptAt: 1000 } } }
        }
        return undefined
      },
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const response = await api.sessions.list(request({}))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) throw new Error('unreachable')
    const byId = Object.fromEntries(response.result.value.items.map(item => [item.sessionId, item]))
    expect(byId['small-blank']).toMatchObject({ blank: true, updatedAt: 100, running: false })
    // A stale true hint cannot hide the turn found in the bounded read.
    expect(byId['small-conversation']).toMatchObject({ blank: false, updatedAt: 1200 })
    expect(byId['large-unknown']).toMatchObject({ blank: false, updatedAt: 300 })
    // false is monotonic, so this row skips stat/read and keeps cached recency.
    expect(byId['cached-nonblank']).toMatchObject({ blank: false, updatedAt: 1000 })
    expect(byId['locationless']).toMatchObject({
      blank: false,
      updatedAt: 500,
      parentSessionId: 'session-parent',
      origin: 'subagent',
    })
    expect(byId['vanished']).toMatchObject({ blank: false, updatedAt: 600 })
    expect(byId['read-failure']).toMatchObject({ blank: false, updatedAt: 700 })
    expect(readFrom).toHaveBeenCalledTimes(3)
    expect(readFrom.mock.calls.map(([id]) => id)).toEqual(expect.arrayContaining([
      sid('small-blank'),
      sid('small-conversation'),
      sid('read-failure'),
    ]))
  })

  it('serves a probed cold Session preset from its events, not its header', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const root = coldDirectory(ctx, 'dsh-cold-preset-')
    const smallPath = join(root, 'small.log')
    const largePath = join(root, 'large.log')
    writeFileSync(smallPath, 'x'.repeat(1024))
    writeFileSync(largePath, 'x'.repeat(1025))
    // Both rows recorded 'creation' at birth; the small one then switched
    // while blank — a fact only its event log carries.
    const metas = [
      header('probed-switched', 100, { agentPreset: 'creation' }),
      header('unprobed-switched', 200, { agentPreset: 'creation' }),
    ]
    const readFrom = vi.fn(async (id: SessionId) => {
      if (id === sid('probed-switched')) {
        return {
          meta: metas[0]!,
          events: [
            { type: 'agent-preset/selected', seq: 0, time: 800, data: { agentPreset: 'switched' } },
          ] as SessionEvent[],
        }
      }
      throw new Error(`unexpected cold read: ${id}`)
    })
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(metas.map(header => ({ header }))),
      listHeaders: () => Promise.resolve(metas),
      locate: (meta: SessionHeader) => meta.id === sid('unprobed-switched')
        ? { kind: 'jsonl', path: largePath }
        : { kind: 'jsonl', path: smallPath },
      readFrom,
    } as never)
    ctx.provide('sessionProjectionCache', { cachedSnapshot: () => undefined } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const response = await api.sessions.list(request({}))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) throw new Error('unreachable')
    const byId = Object.fromEntries(response.result.value.items.map(item => [item.sessionId, item]))
    // The probe already paid the log read, so the summary resolves the
    // blank-window switch the same way a live row would.
    expect(byId['probed-switched']).toMatchObject({ agentPreset: 'switched' })
    // An unprobed row stays header-only: a large log read for that switch
    // would defeat the index read.
    expect(byId['unprobed-switched']).toMatchObject({ agentPreset: 'creation' })
    expect(readFrom).toHaveBeenCalledTimes(1)
  })

  it('can disable bounded blank probes without hiding cold Sessions', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const meta = header('probe-disabled', 100)
    const readFrom = vi.fn()
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      locate: () => ({ kind: 'jsonl', path: '/not-read' }),
      readFrom,
    } as never)
    const api = createApiProxy(ctx, {
      defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
      cwd: '/tmp',
      coldBlankProbeMaxBytes: 0,
    })

    const response = await api.sessions.list(request({}))
    if (!response.result.ok) throw new Error('unreachable')
    expect(response.result.value.items).toEqual([
      expect.objectContaining({ sessionId: meta.id, blank: false, updatedAt: meta.createdAt }),
    ])
    expect(readFrom).not.toHaveBeenCalled()
  })

  it('replaces a probed cold row with the live Session that attached during the read', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(AgentRegistry)
    const meta = header('attached-during-probe', 100)
    const root = coldDirectory(ctx, 'dsh-cold-race-')
    const path = join(root, 'small.log')
    writeFileSync(path, 'x')
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      locate: () => ({ kind: 'jsonl', path }),
      readFrom: async () => {
        started.resolve(undefined)
        await release.promise
        return {
          meta,
          events: [{ type: 'session/end-seed', seq: 0, time: 110, data: {} }] as SessionEvent[],
        }
      },
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const listing = api.sessions.list(request({}))
    await started.promise
    const session = ctx.sessions.create(meta.id, {
      seed: [
        { type: 'turn/start', seq: SessionSeq(0), time: 200, data: { turn: 1 } },
        {
          type: 'user/message', seq: SessionSeq(1), time: 300,
          data: createUserMessage({ content: [{ type: 'text', text: 'live' }], source: { kind: 'user' } }),
          surfaceOp: 'append',
        },
      ],
      meta: {
        ...meta.cwd === undefined ? {} : { cwd: meta.cwd },
        createdAt: meta.createdAt,
      },
    })
    await ctx.agents.register({ id: session.id, session, status: 'running', ctx } as Agent)
    release.resolve(undefined)

    const response = await listing
    if (!response.result.ok) throw new Error('list failed')
    expect(response.result.value.items).toEqual([
      expect.objectContaining({
        sessionId: meta.id,
        blank: false,
        running: true,
        updatedAt: 300,
      }),
    ])
  })
})

describe('attached updatedAt tracks human prompts', () => {
  it('ignores pickup and non-prompt work after the latest human message', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(AgentRegistry)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    // Old work, resumed just now: the log tail would report the pickup.
    const worked = 1_000_000
    const resumed = ctx.sessions.create(sid('resumed-untouched'), {
      seed: [
        { type: 'turn/start', seq: SessionSeq(0), time: worked, data: { turn: 1 } },
        {
          type: 'user/message', seq: SessionSeq(1), time: worked,
          data: createUserMessage({ content: [{ type: 'text', text: 'worked' }], source: { kind: 'user' } }),
          surfaceOp: 'append',
        },
        { type: 'turn/end', seq: SessionSeq(2), time: worked + 1, data: { turn: 1, reason: { kind: 'completed' } } },
      ],
      meta: { cwd: '/proj', createdAt: 500 },
    })
    await ctx.agents.register({ id: resumed.id, session: resumed, status: 'idle', ctx } as Agent)
    const boundary = resumed.snapshotEvents().at(-1)
    expect(boundary?.type).toBe('session/end-seed')
    expect(boundary?.time).toBeGreaterThan(worked)

    const listed = await api.sessions.list(request({}))
    if (!listed.result.ok) throw new Error('list failed')
    const summary = listed.result.value.items.find(item => item.sessionId === 'resumed-untouched')
    expect(summary?.updatedAt).toBe(worked)

    // A lifecycle boundary is not a human update.
    resumed.append('turn/start', { turn: 2 })
    const afterBoundary = await api.sessions.list(request({}))
    if (!afterBoundary.result.ok) throw new Error('list failed')
    expect(afterBoundary.result.value.items.find(item => item.sessionId === 'resumed-untouched')?.updatedAt)
      .toBe(worked)

    const prompt = resumed.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'new prompt' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const after = await api.sessions.list(request({}))
    if (!after.result.ok) throw new Error('list failed')
    const moved = after.result.value.items.find(item => item.sessionId === 'resumed-untouched')
    expect(moved?.updatedAt).toBe(prompt.time)
  })
})

describe('cold history recovery view', () => {
  it('lists and reads restored history without mounting its preset or admitting old work', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const sessionId = sid('disaster-restored-history')
    installAgentExecutionAdmission(ctx, [sessionId])
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const meta = header(sessionId, 1000, { isSeeded: true })
    const events = [userMessage(0, 'retained history')]
    const original = JSON.stringify(events)
    const inspect = vi.fn(async () => ({ meta, events }))
    const acquireScope = vi.fn(async () => { throw new Error('restored preset must stay unmounted') })
    ctx.provide('agentPresets', { acquireScope } as never)
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: meta }], listHeaders: async () => [meta],
      isPending: () => false,
      readHeader: (id: SessionId) => Promise.resolve(id === meta.id ? meta : undefined),
      inspect, locate: () => undefined,
    } as never)
    const factory = { createAgent: vi.fn(), resume: vi.fn() }
    ctx.agents.setFactory(factory)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const listing = await api.sessions.list(request({}))
    expect(listing.result.ok && listing.result.value.items).toEqual([
      expect.objectContaining({ sessionId, executionRestriction: 'recovery-read-only' }),
    ])
    for (const detail of ['conversation', 'full'] as const) {
      const history = await api.sessions.history(request({ sessionId, detail }))
      expect(history.result.ok && history.result.value).toMatchObject({
        executionRestriction: 'recovery-read-only', events: [{ event: events[0] }],
      })
    }
    for (const response of [
      await api.sessions.create(request({ sessionId, cwd: '/proj' })),
      await api.sessions.prompt(request({ sessionId, mode: 'queue', content: [{ type: 'text', text: 'must not execute' }] })),
      await api.sessions.fork(request({ sessionId })),
    ]) {
      expect(response.result).toMatchObject({ ok: false, error: { code: 'recovery-read-only', details: { sessionId } } })
    }
    expect(acquireScope).not.toHaveBeenCalled()
    expect(factory.createAgent).not.toHaveBeenCalled()
    expect(factory.resume).not.toHaveBeenCalled()
    expect(ctx.sessions.get(sessionId)).toBeUndefined()
    expect(JSON.stringify(events)).toBe(original)
  })

  it('maps bounded persistence cancellation and capacity failures without retrying', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('session-page-errors')
    const meta = header(sessionId, 1000)
    const readPage = vi.fn(async () => {
      throw new SessionPersistenceReadError('too-large', 'page limit reached')
    })
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      readPage,
      revision: () => Promise.resolve(SessionPersistenceRevision('page-errors:1')),
      locate: () => undefined,
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const tooLarge = await api.sessions.history(request({ sessionId, detail: 'conversation' }))
    expect(tooLarge.result).toEqual({
      ok: false,
      error: {
        code: 'internal',
        message: 'history page is too large; request a smaller page',
        details: {},
      },
    })
    expect(readPage).toHaveBeenCalledOnce()

    const controller = new AbortController()
    controller.abort(new Error('caller closed'))
    const cancelled = await api.sessions.history(request({ sessionId }), controller.signal)
    expect(cancelled.result).toEqual({
      ok: false,
      error: { code: 'cancelled', message: 'history read was cancelled', details: {} },
    })
    expect(readPage).toHaveBeenCalledOnce()
  })

  it('uses a bounded persistence page for a large detached log without inspecting it', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('session-large-bounded')
    // A valid legacy header may omit cwd; page presence is identified by the
    // session id, not by an unrelated optional metadata field.
    const meta = { ...header(sessionId, 1000) }
    Reflect.deleteProperty(meta, 'cwd')
    const inspect = vi.fn(() => Promise.reject(new Error('full inspection must not run')))
    const revision = SessionPersistenceRevision('postgres:test:large:137382')
    const readPage = vi.fn(async (
      id: SessionId,
      pageRequest: { beforeSeq?: number; maxBytes?: number; maxEvents?: number; maxGroups?: number },
      signal?: AbortSignal,
    ): Promise<SessionPersistencePage> => {
      expect(id).toBe(sessionId)
      signal?.throwIfAborted()
      expect(pageRequest).toMatchObject({
        direction: 'older',
        maxBytes: 512 * 1024,
        maxEvents: 2_000,
        maxGroups: 1,
      })
      const seq = SessionSeq(pageRequest.beforeSeq === undefined ? 137_381 : pageRequest.beforeSeq - 1)
      const event: SessionEvent = {
        type: 'user/message',
        seq,
        time: 2000,
        data: createUserMessage({ content: [{ type: 'text', text: 'tail' }], source: { kind: 'user' } }),
        surfaceOp: 'append',
      }
      return {
        meta,
        revision,
        events: [event],
        startSeq: seq,
        endSeq: seq,
        hasMore: true,
        nextCursor: 'large-history-next' as never,
        uncompressedBytes: Buffer.byteLength(JSON.stringify(event), 'utf8'),
      }
    })
    const revisionOf = vi.fn(async () => revision)
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      isPending: () => false,
      readHeader: (id: SessionId) => Promise.resolve(id === meta.id ? meta : undefined),
      inspect,
      readPage,
      revision: revisionOf,
      locate: () => undefined,
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const response = await api.sessions.history(request({ sessionId, detail: 'conversation', maxMessages: 1 }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) throw new Error('history failed')
    expect(response.result.value.events.map(entry => entry.event.seq)).toEqual([137_381])
    expect(response.result.value.hasMore).toBe(true)
    expect(readPage).toHaveBeenCalledOnce()
    expect(inspect).not.toHaveBeenCalled()
  })

  it('stops a multi-page detached read at the host window budget', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('session-window-budget')
    const meta = header(sessionId, 1000)
    const revision = SessionPersistenceRevision('postgres:test:window-budget')
    const readPage = vi.fn(async (
      _id: SessionId,
      pageRequest: { cursor?: string },
    ): Promise<SessionPersistencePage> => {
      const first = pageRequest.cursor === undefined
      const seq = SessionSeq(first ? 100 : 99)
      const event: SessionEvent = {
        type: 'user/message',
        seq,
        time: 2000,
        data: createUserMessage({ content: [{ type: 'text', text: `page-${String(seq)}` }], source: { kind: 'user' } }),
        surfaceOp: 'append',
      }
      return {
        meta,
        revision,
        events: [event],
        startSeq: seq,
        endSeq: seq,
        hasMore: true,
        nextCursor: (first ? 'cursor-next' : 'cursor-last') as never,
        // Two pages would exceed the host's bounded materialization window.
        uncompressedBytes: 3 * 1024 * 1024,
      }
    })
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      readPage,
      revision: () => Promise.resolve(revision),
      locate: () => undefined,
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const response = await api.sessions.history(request({ sessionId, maxMessages: 50 }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) throw new Error('history failed')
    expect(response.result.value.events.map(entry => entry.event.seq)).toEqual([100])
    expect(response.result.value.hasMore).toBe(true)
    expect(readPage).toHaveBeenCalledTimes(2)
  })

  it('continues indexed pages until a message source range is complete', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('session-source-range')
    const meta = header(sessionId, 1000)
    const revision = SessionPersistenceRevision('postgres:test:source-range')
    const chunk: SessionEvent = {
      type: 'assistant/attempt',
      seq: SessionSeq(99),
      time: 2000,
      data: { turn: 1, step: 1, stream: [{ type: 'chunk', time: 2000, chunk: { type: 'text-delta', index: 0, text: 'tail' } }] },
    }
    const message: SessionEvent = {
      type: 'user/message',
      seq: SessionSeq(100),
      time: 2001,
      data: createUserMessage({ content: [{ type: 'text', text: 'tail' }], source: { kind: 'user' } }),
      surfaceOp: 'append',
      sourceEventSeqs: [SessionSeq(98), SessionSeq(99)],
    }
    const readPage = vi.fn(async (_id: SessionId, pageRequest: { cursor?: string }): Promise<SessionPersistencePage> => {
      const first = pageRequest.cursor === undefined
      const events = first ? [chunk, message] : [{ ...chunk, seq: SessionSeq(98) }]
      return {
        meta,
        revision,
        events,
        startSeq: events[0]!.seq,
        endSeq: events.at(-1)!.seq,
        hasMore: first,
        ...(first ? { nextCursor: 'source-range-next' as never } : {}),
        uncompressedBytes: 4096,
      }
    })
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      readPage,
      revision: () => Promise.resolve(revision),
      locate: () => undefined,
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const response = await api.sessions.history(request({ sessionId, maxMessages: 1 }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) throw new Error('history failed')
    expect(response.result.value.events.map(entry => entry.event.seq)).toEqual([98, 99, 100])
    expect(readPage).toHaveBeenCalledTimes(2)
  })

  it('serves the resident log when a resume moves the revision under a detached page walk', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('session-attached-mid-walk')
    const meta = header(sessionId, 1000)
    const readPage = vi.fn(async (_id: SessionId, pageRequest: { cursor?: string }): Promise<SessionPersistencePage> => {
      if (pageRequest.cursor === undefined) {
        return {
          meta,
          revision: SessionPersistenceRevision('walk:1'),
          events: [userMessage(1, 'tail')],
          startSeq: 1,
          endSeq: 1,
          hasMore: true,
          nextCursor: 'walk-next' as never,
          uncompressedBytes: 512,
        }
      }
      // The open that started this read also resumed the session; its
      // lifecycle events moved the log between the two page reads.
      ctx.sessions.create(sessionId, {
        seed: [userMessage(0, 'head'), userMessage(1, 'tail'), { type: 'turn/start', seq: SessionSeq(2), time: 2002, data: { turn: 2 } }],
        meta: { cwd: '/proj', createdAt: 1000 },
      })
      throw new SessionPersistenceReadError('dependency', 'session persistence revision changed since the page cursor was issued')
    })
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      readPage,
      revision: () => Promise.resolve(SessionPersistenceRevision('walk:1')),
      locate: () => undefined,
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const response = await api.sessions.history(request({ sessionId, maxMessages: 2 }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) throw new Error('history failed')
    // The resume's own `session/end-seed` boundary (seq 3) proves the page came
    // from the resident log rather than a third persistence read.
    expect(response.result.value.events.map(entry => entry.event.seq)).toEqual([0, 1, 2, 3])
    expect(response.result.value.events.at(-1)?.event.type).toBe('session/end-seed')
    expect(response.result.value.hasMore).toBe(false)
    expect(readPage).toHaveBeenCalledTimes(2)
  })

  it('restarts a detached page walk once when the revision moves without a resume', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('session-moved-mid-walk')
    const meta = header(sessionId, 1000)
    let revision = SessionPersistenceRevision('moved:1')
    let pendingMoves = 1
    const readPage = vi.fn(async (_id: SessionId, pageRequest: { cursor?: string }): Promise<SessionPersistencePage> => {
      if (pageRequest.cursor !== undefined && pendingMoves > 0) {
        pendingMoves -= 1
        revision = SessionPersistenceRevision(`moved:${String(Number(String(revision).slice(6)) + 1)}`)
        throw new SessionPersistenceReadError('dependency', 'session persistence revision changed since the page cursor was issued')
      }
      const seq = pageRequest.cursor === undefined ? 1 : 0
      const event: SessionEvent = {
        type: 'user/message',
        seq: SessionSeq(seq),
        time: 2000 + seq,
        data: createUserMessage({ content: [{ type: 'text', text: `page-${String(seq)}` }], source: { kind: 'user' } }),
        surfaceOp: 'append',
      }
      return {
        meta,
        revision,
        events: [event],
        startSeq: seq,
        endSeq: seq,
        hasMore: seq === 1,
        ...(seq === 1 ? { nextCursor: `${String(revision)}-next` as never } : {}),
        uncompressedBytes: 512,
      }
    })
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      readPage,
      revision: () => Promise.resolve(revision),
      locate: () => undefined,
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const response = await api.sessions.history(request({ sessionId, maxMessages: 2 }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) throw new Error('history failed')
    expect(response.result.value.events.map(entry => entry.event.seq)).toEqual([0, 1])
    expect(readPage).toHaveBeenCalledTimes(4)

    // A log that keeps moving is reported, not retried without bound.
    pendingMoves = 2
    const again = await api.sessions.history(request({ sessionId, maxMessages: 2, beforeSeq: 2 }))
    expect(again.result).toEqual({
      ok: false,
      error: {
        code: 'internal',
        message: 'history storage is temporarily unavailable; retry later',
        details: {},
      },
    })
  })

  it('uses the exact closed projection without observing the whole stored conversation', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('indexed-closed')
    const meta = header(sessionId, 1000)
    const revision = SessionPersistenceRevision('closed:1')
    const readPage = vi.fn(async (): Promise<SessionPersistencePage> => ({
      meta, revision, events: [
        userMessage(2, 'question'),
        { type: 'turn/end', seq: SessionSeq(3), time: 2003, data: { turn: 1, reason: { kind: 'completed' } } },
      ],
      startSeq: 2, endSeq: 3, hasMore: true, nextCursor: 'older' as never, uncompressedBytes: 512,
    }))
    ctx.provide('sessionPersistence', { readPage, revision: async () => revision, locate: () => undefined } as never)
    const block = { asOfSeq: 3, values: { turnBoundary: { turn: 1, startedAt: 2001, endedAt: 2003, totalMs: 2 } } }
    ctx.provide('sessionProjectionCache', { cachedSnapshot: () => block } as never)
    const observeSession = vi.fn()
    ctx.provide('sessionQuery', { observeSession } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const { result } = await api.sessions.history(request({ sessionId, maxMessages: 1 }))
    expect(result.ok && result.value.projections).toEqual(block)
    expect(observeSession).not.toHaveBeenCalled()
    expect(readPage).toHaveBeenCalledTimes(1)
  })

  it.each(['closed', 'live', 'changed revision', 'changed cursor'] as const)(
    'rebuilds a missing checkpoint only for the complete matching durable turn (%s)', async (mode) => {
      const ctx = new Context()
      onTestFinished(() => ctx.fiber.dispose())
      await ctx.plugin(SessionStore)
      await ctx.plugin(UserQuestionService)
      await ctx.plugin(SessionProjectionRegistry)
      ctx.sessionProjections.register(turnBoundaryProjectionDefinition)
      const sessionId = sid('indexed-older')
      const meta = header(sessionId, 1000)
      const revision = SessionPersistenceRevision('closed:4')
      const events: SessionEvent[] = [
        userMessage(0, 'older'),
        { type: 'turn/start', seq: SessionSeq(1), time: 2001, data: { turn: 1 } },
        userMessage(2, 'question'),
        { type: 'turn/end', seq: SessionSeq(3), time: 2003, data: { turn: 1, reason: { kind: 'completed' } } },
      ]
      const readPage = vi.fn(async (): Promise<SessionPersistencePage> => ({
        meta, revision, events: events.slice(2), startSeq: 2, endSeq: 3, hasMore: true,
        nextCursor: 'older' as never, uncompressedBytes: 512,
      }))
      ctx.provide('sessionPersistence', { readPage, revision: async () => revision, locate: () => undefined } as never)
      const block = ctx.sessionProjections.restore({}, events, SessionLogOffset(0), meta, SessionLogOffset(0)).snapshot
      const cachedSnapshot = vi.fn<() => typeof block | undefined>(() => undefined)
      const coldSnapshot = vi.fn(() => {
        cachedSnapshot.mockReturnValue(block)
        return {
          ...block,
          values: { ...block.values, title: 'stale title' },
          meta: { ...block.meta, title: { seq: SessionSeq(1), stateVersion: 1, registered: true, error: true } },
          error: new Error('private fold failure'),
        }
      })
      ctx.provide('sessionProjectionCache', { cachedSnapshot, coldSnapshot } as never)
      const dispose = vi.fn()
      const observeSession = vi.fn(async () => ({
        source: mode === 'live' ? 'live' : 'prepared', header: meta, events, inheritedEventCount: SessionLogOffset(0),
        revision: mode === 'changed revision' ? SessionPersistenceRevision('new:4') : revision,
        cursor: mode === 'changed cursor' ? 4 : 3, [Symbol.dispose]: dispose,
      }))
      ctx.provide('sessionQuery', { observeSession } as never)
      const read = () => createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
        .sessions.history(request({ sessionId, maxMessages: 1 }))
      const { result } = await read()
      expect(dispose).toHaveBeenCalledOnce()
      expect(observeSession).toHaveBeenCalledWith(sessionId, { projectionMode: 'none' })
      if (mode !== 'closed') {
        expect(result).toMatchObject({ ok: false, error: { code: 'internal' } })
        expect(coldSnapshot).not.toHaveBeenCalled()
        return
      }
      expect(result.ok && result.value.projections).toEqual({ asOfSeq: block.asOfSeq, values: block.values })
      expect(coldSnapshot).toHaveBeenCalledWith(meta, 0, events)
      expect((await read()).result).toEqual(result)
      expect(readPage).toHaveBeenCalledTimes(2)
      expect(observeSession).toHaveBeenCalledOnce()
      expect(coldSnapshot).toHaveBeenCalledOnce()
    },
  )

  it.each(['complete', 'partial', 'cached open', 'changed revision', 'unrelated append'] as const)(
    'aligns an indexed crash tail with its in-memory recovery only for the same stored prefix (%s)', async (mode) => {
      const ctx = new Context()
      onTestFinished(() => ctx.fiber.dispose())
      await ctx.plugin(SessionStore)
      await ctx.plugin(UserQuestionService)
      await ctx.plugin(SessionProjectionRegistry)
      ctx.sessionProjections.register(turnBoundaryProjectionDefinition)
      const sessionId = sid('indexed-crash')
      const meta = header(sessionId, 1000)
      const revision = SessionPersistenceRevision('stored:4')
      const events: SessionEvent[] = [
        userMessage(0, 'older'),
        { type: 'turn/start', seq: SessionSeq(1), time: 2001, data: { turn: 1 } },
        userMessage(2, 'question'),
        { type: 'step/start', seq: SessionSeq(3), time: 2003, data: { turn: 1, step: 1 } },
      ]
      const partial = mode !== 'complete'
      const readPage = vi.fn(async (): Promise<SessionPersistencePage> => ({
        meta, revision, events: partial ? events.slice(2) : events, startSeq: partial ? 2 : 0, endSeq: 3,
        hasMore: partial, ...(partial ? { nextCursor: 'older' as never } : {}), uncompressedBytes: 2048,
      }))
      ctx.provide('sessionPersistence', { readPage, revision: async () => revision, locate: () => undefined } as never)
      const view = (log: SessionEvent[]) =>
        ctx.sessionProjections.restore({}, log, SessionLogOffset(0), meta, SessionLogOffset(0)).snapshot
      if (mode === 'cached open') {
        ctx.provide('sessionProjectionCache', { cachedSnapshot: () => view(events) } as never)
      }
      const observeSession = vi.fn(async () => {
        const log = mode === 'unrelated append' ? [...events, userMessage(4, 'later')] : [...events, ...interruptedTurnClosers(events)]
        return {
          source: 'prepared', revision: mode === 'changed revision' ? SessionPersistenceRevision('new:4') : revision,
          events: log, cursor: log.at(-1)?.seq, projections: view(log), [Symbol.dispose]: () => undefined,
        }
      })
      ctx.provide('sessionQuery', { observeSession } as never)
      const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
      const read = () => api.sessions.history(request({ sessionId, detail: 'conversation' as const, maxMessages: 1 }))
      const { result } = await read()
      if (mode === 'changed revision' || mode === 'unrelated append') {
        expect(result).toMatchObject({ ok: false, error: { code: 'internal' } })
        return
      }
      if (!result.ok) throw new Error(result.error.message)
      expect(result.value.projections).toMatchObject({ asOfSeq: 5, values: { turnBoundary: { endedAt: 2003 } } })
      expect(result.value.events.slice(-2).map(entry => entry.event.type)).toEqual(['step/end', 'turn/end'])
      expect((await read()).result).toEqual(result)
      expect(readPage).toHaveBeenCalledTimes(1)
      expect(observeSession).toHaveBeenCalledTimes(partial ? 1 : 0)
      expect(events).toHaveLength(4)
      expect(ctx.sessions.get(sessionId)).toBeUndefined()
    },
  )

  it('serves the resident log when the resume lands between the page walk and the baseline fold', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('session-attached-at-baseline')
    const meta = header(sessionId, 1000)
    // The detached tail page resolves BEFORE the open's resume commits: the
    // walk completes on the old revision and only the projection baseline —
    // folded against the now-longer log — observes the moved revision.
    const readPage = vi.fn(async (): Promise<SessionPersistencePage> => ({
      meta,
      revision: SessionPersistenceRevision('walk:1'),
      events: [userMessage(0, 'head'), userMessage(1, 'tail')],
      startSeq: 0,
      endSeq: 1,
      hasMore: true,
      nextCursor: 'walk-next' as never,
      uncompressedBytes: 512,
    }))
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      readPage,
      revision: () => Promise.resolve(SessionPersistenceRevision('walk:1')),
      locate: () => undefined,
    } as never)
    ctx.provide('sessionQuery', {
      observeSession: async () => {
        ctx.sessions.create(sessionId, {
          seed: [userMessage(0, 'head'), userMessage(1, 'tail'), { type: 'turn/start', seq: SessionSeq(2), time: 2002, data: { turn: 2 } }],
          meta: { cwd: '/proj', createdAt: 1000 },
        })
        return {
          cursor: 99 as never,
          projections: { asOfSeq: 99 as never, values: {} },
          [Symbol.dispose]: () => undefined,
        }
      },
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const response = await api.sessions.history(request({ sessionId, maxMessages: 2 }))
    expect(response.result.ok).toBe(true)
    if (!response.result.ok) throw new Error('history failed')
    expect(response.result.value.events.map(entry => entry.event.seq)).toEqual([0, 1, 2, 3])
    expect(response.result.value.events.at(-1)?.event.type).toBe('session/end-seed')
    expect(response.result.value.hasMore).toBe(false)
    expect(readPage).toHaveBeenCalledTimes(1)
  })

  it.each(['cancelled', 'baseline failure'] as const)('joins the detached revision probe after %s', async (outcome) => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('session-cancelled-revision-probe')
    const meta = header(sessionId, 1000)
    const revision = SessionPersistenceRevision('pending-probe:1')
    const probe = Promise.withResolvers<SessionPersistenceRevision>()
    const probeStarted = Promise.withResolvers<undefined>()
    const projection = Promise.withResolvers<never>()
    const projectionStarted = Promise.withResolvers<undefined>()
    const controller = new AbortController()
    ctx.provide('sessionPersistence', {
      list: async () => [{ header: meta }],
      listHeaders: async () => [meta],
      locate: () => undefined,
      readPage: async (): Promise<SessionPersistencePage> => ({
        meta, revision, events: [userMessage(1, 'tail')], startSeq: 1, endSeq: 1,
        hasMore: true, nextCursor: 'pending-next' as never, uncompressedBytes: 512,
      }),
      revision: async (_id: SessionId, signal?: AbortSignal) => {
        probeStarted.resolve(undefined)
        const value = await probe.promise
        signal?.throwIfAborted()
        return value
      },
    } as never)
    ctx.provide('sessionQuery', {
      observeSession: async () => {
        projectionStarted.resolve(undefined)
        return await projection.promise
      },
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    let pending: ReturnType<typeof api.sessions.history> | undefined
    let settled = false
    try {
      pending = api.sessions.history(request({ sessionId, detail: 'conversation', maxMessages: 1 }), controller.signal)
      void pending.then(() => { settled = true }, () => { settled = true })
      await Promise.all([probeStarted.promise, projectionStarted.promise])
      const failure = outcome === 'cancelled' ? new DOMException('Browser disconnected', 'AbortError') : new Error('projection read failed')
      if (outcome === 'cancelled') controller.abort(failure)
      projection.reject(failure)
      // Let the rejected baseline and its request continuation finish their microtasks.
      await nextEventLoopTurn()
      expect(settled).toBe(false)
      probe.resolve(revision)
      const response = await pending
      expect(response.result).toMatchObject({ ok: false, error: { code: outcome === 'cancelled' ? 'cancelled' : 'internal' } })
      expect(ctx.sessions.get(sessionId)).toBeUndefined()
    } finally {
      projection.reject(new Error('fixture closed'))
      probe.resolve(revision)
      await pending
      await ctx.fiber.dispose()
    }
  })

  it('reuses a detached conversation tail through the persistence revision', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('session-cached-tail')
    const meta = header(sessionId, 1000)
    let revision = SessionPersistenceRevision('tail:1')
    let events: SessionEvent[] = [{
      type: 'user/message',
      seq: SessionSeq(0),
      time: 1100,
      data: createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } }),
      surfaceOp: 'append',
    }]
    const inspect = vi.fn(async () => ({ meta, events }))
    const revisionOf = vi.fn(async () => revision)
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      isPending: () => false,
      readHeader: (id: SessionId) => Promise.resolve(id === meta.id ? meta : undefined),
      inspect,
      revision: revisionOf,
      locate: () => undefined,
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const first = await api.sessions.history(request({ sessionId, detail: 'conversation' }))
    if (!first.result.ok) throw new Error('first history failed')
    first.result.value.events.length = 0
    const second = await api.sessions.history(request({ sessionId, detail: 'conversation' }))
    if (!second.result.ok) throw new Error('second history failed')
    expect(second.result.value.events).toHaveLength(1)
    expect(inspect).toHaveBeenCalledOnce()
    expect(revisionOf).toHaveBeenCalledTimes(3)

    revision = SessionPersistenceRevision('tail:2')
    events = [...events, {
      type: 'user/message',
      seq: SessionSeq(1),
      time: 1200,
      data: createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } }),
      surfaceOp: 'append',
    }]
    const third = await api.sessions.history(request({ sessionId, detail: 'conversation' }))
    if (!third.result.ok) throw new Error('third history failed')
    expect(third.result.value.events).toHaveLength(2)
    expect(inspect).toHaveBeenCalledTimes(2)
    expect(revisionOf).toHaveBeenCalledTimes(5)
  })

  it('maps detached stored-log failures onto category-specific public errors', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const cases: [Error, string, string][] = [
      [new SessionPersistenceNotFoundError(sid('gone')), 'session-not-found',
        'session "gone" not found'],
      [new SessionFormatUnsupportedError('format v6 contains unknown event type "x/y" at seq 1 (raw log: /tmp/secret/session.v6.jsonl)'), 'internal',
        'uses a stored log this build cannot read'],
      [new SessionPersistenceCorruptionError('stored log is corrupt: bad row (raw log: /tmp/secret/session.v6.jsonl)', {}), 'internal',
        'failed stored-log validation'],
    ]
    let failure: Error = cases[0]![0]
    const meta = header('gone', 1000)
    const inspect = vi.fn(() => Promise.reject(failure))
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      isPending: () => false,
      readHeader: (id: SessionId) => Promise.resolve(id === meta.id ? meta : undefined),
      inspect,
      locate: () => undefined,
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    const sessionId = sid('gone')
    for (const [error, code, messagePart] of cases) {
      failure = error
      const response = await api.sessions.history(request({ sessionId }))
      expect(response.result.ok).toBe(false)
      if (!response.result.ok) {
        expect(response.result.error.code).toBe(code)
        expect(response.result.error.message).toContain(messagePart)
        expect(response.result.error.message).not.toContain('/tmp/secret')
      }
    }
  })

  it('shows in-memory interruption repair without activating the session', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('session-interrupted')
    const meta = header(sessionId, 1000)
    const stored: StoredPrefix<never> = {
      meta,
      inheritedEventCount: SessionLogOffset(0),
      events: [{ type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } }],
      revision: SessionPersistenceRevision('history-recovery-test:1'),
    }
    const backend: PersistenceBackend<never> = {
      name: 'history-recovery-test',
      loadStored: id => Promise.resolve(id === sessionId ? structuredClone(stored) : undefined),
      readStoredRevision: id => Promise.resolve(
        id === sessionId ? SessionPersistenceRevision('history-recovery-test:1') : undefined,
      ),
      appendBatch: () => Promise.resolve(),
      commitRepair: () => Promise.resolve(),
      listStored: () => Promise.resolve([structuredClone(meta)]),
    }
    const coordinator = new PersistenceCoordinator(ctx, backend)
    ctx.provide('sessionPersistence', {
      listStored: (signal?: AbortSignal) => backend.listStored(signal),
      listHeaders: (signal?: AbortSignal) => backend.listStored(signal),
      list: (options?: { signal?: AbortSignal }) => backend.listStored(options?.signal)
        .then(headers => headers.map(header => ({ header }))),
      isPending: () => false,
      readHeader: (id: SessionId) => Promise.resolve(id === meta.id ? meta : undefined),
      inspect: (id: SessionId, signal?: AbortSignal) => coordinator.inspect(id, signal),
      locate: () => undefined,
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const history = await api.sessions.history(request({ sessionId, beforeSeq: 2, maxMessages: 10 }))
    if (!history.result.ok) throw new Error('history failed')
    expect(history.result.value.events.map(entry => entry.event)).toMatchInlineSnapshot(`
      [
        {
          "data": {
            "turn": 1,
          },
          "seq": 0,
          "time": 1,
          "type": "turn/start",
        },
        {
          "data": {
            "reason": {
              "kind": "interrupted",
            },
            "turn": 1,
          },
          "seq": 1,
          "time": 1,
          "type": "turn/end",
        },
      ]
    `)
    expect(ctx.sessions.get(sessionId)).toBeUndefined()
    await ctx.fiber.dispose()
  })
})

describe('Remote Agent and Session lookup policy', () => {
  it('resumes a cold session before mutating a restored queue row', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('session-cold-queue-mutation')
    const meta = header(sessionId, 1000)
    const message = createUserMessage({
      content: [{ type: 'text', text: 'survives restart' }],
      source: { kind: 'user' },
    })
    const events = [{
      type: 'agent/inbox/spliced',
      seq: SessionSeq(0),
      time: 1001,
      data: { target: 'next-turn', start: 0, inserted: [message] },
    }] as SessionEvent[]
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      isPending: () => false,
      readHeader: (id: SessionId) => Promise.resolve(id === meta.id ? meta : undefined),
      inspect: () => Promise.resolve({ meta, events }),
      locate: () => undefined,
    } as never)
    let resumedAgent: Agent | undefined
    const resume = vi.spyOn(ctx.agents, 'resume').mockImplementation(async () => {
      const session = ctx.sessions.create(sessionId, {
        seed: events,
        meta: { cwd: '/proj', createdAt: meta.createdAt },
      })
      resumedAgent = {
        id: session.id,
        session,
        status: 'idle',
        ctx,
        send() {},
        followup() {},
        steer() {},
        inject() {},
        cancel() {},
        runMaintenance: (task: (signal: AbortSignal) => unknown) => task(new AbortController().signal),
        whenIdle: () => Promise.resolve(),
      } as unknown as Agent
      sessionBackedInbox(resumedAgent)
      await ctx.agents.register(resumedAgent)
      return { agent: resumedAgent, dispose: () => Promise.resolve() , tryDisposeIdle: async () => false }
    })
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const response = await api.sessions.updateQueue(request({
      sessionId,
      itemId: message.id,
      action: { kind: 'remove' },
    }))

    expect(response.result.ok).toBe(true)
    if (response.result.ok) expect(response.result.value).toEqual({ accepted: true })
    expect(resume).toHaveBeenCalledOnce()
    expect(resumedAgent?.inbox.nextTurn).toEqual([])
    expect(resumedAgent?.session.snapshotEvents().at(-1)).toMatchObject({
      type: 'agent/inbox/spliced',
      data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
    })
  })

  it('deduplicates a cold resume across Agent and Session parameters', async () => {
    const ctx = new Context()
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('session-remote-cold')
    const meta = header(sessionId, 1000)
    const inspect = vi.fn(() => Promise.resolve({ meta, events: [] as SessionEvent[] }))
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      isPending: () => false,
      readHeader: (id: SessionId) => Promise.resolve(id === meta.id ? meta : undefined),
      inspect,
      locate: () => undefined,
    } as never)
    const resumedSession = { id: sessionId, header: meta, events: [] } as unknown as import('@deepseek-ai/dsh-session').Session
    const resumedAgent = { id: sessionId, session: resumedSession, status: 'idle', ctx } as Agent
    const release = Promise.withResolvers<undefined>()
    const resume = vi.spyOn(ctx.agents, 'resume').mockImplementation(async () => {
      await release.promise
      await ctx.agents.register(resumedAgent)
      return { agent: resumedAgent, dispose: () => Promise.resolve() , tryDisposeIdle: async () => false }
    })
    const defaultAgentLookup = ctx.typert.lookups.get('agent')
    const defaultSessionLookup = ctx.typert.lookups.get('session')
    createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    await vi.waitFor(() => {
      expect(ctx.typert.lookups.get('agent')).not.toBe(defaultAgentLookup)
      expect(ctx.typert.lookups.get('session')).not.toBe(defaultSessionLookup)
    })
    const agentLookup = ctx.typert.lookups.get('agent')
    const sessionLookup = ctx.typert.lookups.get('session')
    if (agentLookup === undefined || sessionLookup === undefined) throw new Error('core lookup providers were not mounted')

    const resolvedAgent = Promise.resolve(agentLookup.resolve(sessionId))
    const resolvedSession = Promise.resolve(sessionLookup.resolve(sessionId))
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledOnce() })
    release.resolve(undefined)

    await expect(resolvedAgent).resolves.toBe(resumedAgent)
    await expect(resolvedSession).resolves.toBe(resumedSession)
    expect(inspect).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })

  it('preserves the subagent ownership fence for cold and live Remote lookups', async () => {
    const ctx = new Context()
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const coldId = sid('session-remote-cold-child')
    const coldMeta = header(coldId, 1000, {
      parentSession: sid('session-parent'),
      origin: 'subagent',
    })
    const inspect = vi.fn(() => Promise.resolve({ meta: coldMeta, events: [] as SessionEvent[] }))
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([coldMeta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([coldMeta]),
      isPending: () => false,
      readHeader: (id: SessionId) => Promise.resolve(id === coldMeta.id ? coldMeta : undefined),
      inspect,
      locate: () => undefined,
    } as never)
    const liveSession = ctx.sessions.create(sid('session-remote-live-child'), {
      meta: { cwd: '/proj', parentSession: sid('session-parent'), origin: 'subagent' },
    })
    const liveAgent = { id: liveSession.id, session: liveSession, status: 'idle', ctx } as Agent
    await ctx.agents.register(liveAgent)
    const resume = vi.spyOn(ctx.agents, 'resume')
    const defaultAgentLookup = ctx.typert.lookups.get('agent')
    const defaultSessionLookup = ctx.typert.lookups.get('session')
    createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })
    await vi.waitFor(() => {
      expect(ctx.typert.lookups.get('agent')).not.toBe(defaultAgentLookup)
      expect(ctx.typert.lookups.get('session')).not.toBe(defaultSessionLookup)
    })
    const agentLookup = ctx.typert.lookups.get('agent')
    const sessionLookup = ctx.typert.lookups.get('session')
    if (agentLookup === undefined || sessionLookup === undefined) throw new Error('core lookup providers were not mounted')
    const ownershipFailure = {
      failure: {
        code: 'agent-busy',
        details: { reason: 'use subagent delivery for this child session' },
      },
    }

    const coldFailure = Promise.resolve(agentLookup.resolve(coldId))
    const liveFailure = Promise.resolve(sessionLookup.resolve(liveSession.id))
    await expect(coldFailure).rejects.toBeInstanceOf(TypertLookupFailure)
    await expect(coldFailure).rejects.toMatchObject(ownershipFailure)
    await expect(liveFailure).rejects.toBeInstanceOf(TypertLookupFailure)
    await expect(liveFailure).rejects.toMatchObject(ownershipFailure)
    expect(resume).not.toHaveBeenCalled()
    expect(inspect).toHaveBeenCalledOnce()
  })
})

describe('subagent ownership fence', () => {
  it('reads a cold child without an Agent and rejects generic resume or adoption', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('session-child')
    const meta = header('session-child', 1000, {
      parentSession: sid('session-parent'),
      isSeeded: true,
      origin: 'subagent',
    })
    const events = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1, trigger: { kind: 'message', source: { kind: 'user' } } } },
      {
        type: 'user/message',
        seq: 1,
        time: 2,
        data: { content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } },
        surfaceOp: 'append',
      },
      {
        type: 'subagent/descriptor',
        seq: 2,
        time: 3,
        data: { version: 2, mode: 'continuable', provider: 'spawn', label: 'child' },
      },
      { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ] as SessionEvent[]
    const inspect = vi.fn(() => Promise.resolve({ meta, events }))
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      isPending: () => false,
      readHeader: (id: SessionId) => Promise.resolve(id === meta.id ? meta : undefined),
      inspect,
      locate: () => undefined,
    } as never)
    const resume = vi.spyOn(ctx.agents, 'resume')
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const history = await api.sessions.history(request({ sessionId }))
    expect(history.result.ok).toBe(true)
    if (history.result.ok) {
      expect(history.result.value.events.map(entry => entry.event.type)).toEqual(events.map(event => event.type))
    }
    expect(ctx.agents.get(sessionId)).toBeUndefined()

    const prompt = await api.sessions.prompt(request({
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'follow up' }],
    }))
    expect(prompt.result.ok).toBe(false)
    if (!prompt.result.ok) {
      expect(prompt.result.error).toMatchObject({
        code: 'agent-busy',
        details: { reason: 'use subagent delivery for this child session' },
      })
    }

    const create = await api.sessions.create(request({ sessionId, cwd: '/proj' }))
    expect(create.result.ok).toBe(false)
    if (!create.result.ok) expect(create.result.error.code).toBe('agent-busy')
    expect(resume).not.toHaveBeenCalled()
    expect(ctx.agents.get(sessionId)).toBeUndefined()
    // History and the generic prompt still need one complete inspection each;
    // explicit-id creation is rejected from the indexed header without a third
    // full-log read.
    expect(inspect).toHaveBeenCalledTimes(2)
  })

  it('no longer treats a descriptor-only cold child without origin as subagent-owned', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('session-legacy-child')
    const meta = header('session-legacy-child', 1000, {
      parentSession: sid('session-parent'),
      isSeeded: true,
    })
    const events = [
      {
        type: 'subagent/descriptor',
        seq: 0,
        time: 1,
        data: { version: 2, mode: 'continuable', provider: 'spawn', label: 'child' },
      },
    ] as SessionEvent[]
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      isPending: () => false,
      readHeader: (id: SessionId) => Promise.resolve(id === meta.id ? meta : undefined),
      inspect: () => Promise.resolve({ meta, events }),
      locate: () => undefined,
    } as never)
    // Stores whose headers predate `origin` classify a child only through the
    // descriptor event; the pre-release decision stops recognizing them, so
    // the ownership fence lets generic resume reach the registry instead of
    // answering `agent-busy`.
    const resume = vi.spyOn(ctx.agents, 'resume')
      .mockRejectedValue(new Error('registry unavailable in this bench'))
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const prompt = await api.sessions.prompt(request({
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: 'follow up' }],
    }))
    expect(resume).toHaveBeenCalledTimes(1)
    expect(prompt.result.ok).toBe(false)
    if (!prompt.result.ok) expect(prompt.result.error.code).toBe('internal')
  })

  it('rejects origin-marked and runtime-owned live children from generic controls', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const parentSession = ctx.sessions.create(sid('session-parent'), { meta: { cwd: '/proj' } })
    const parent = { id: parentSession.id, session: parentSession, status: 'idle', ctx } as Agent
    await ctx.agents.register(parent)

    const originSession = ctx.sessions.create(sid('session-origin-child'), {
      meta: { cwd: '/proj', parentSession: parent.id, origin: 'subagent' },
    })
    const cancel = vi.fn()
    const updateInbox = vi.fn(() => 'applied' as const)
    const originChild = {
      id: originSession.id,
      session: originSession,
      status: 'idle',
      ctx,
      cancel,
      updateInbox,
    } as unknown as Agent
    await ctx.agents.register(originChild)

    const startingSession = ctx.sessions.create(sid('session-starting-child'), {
      meta: { cwd: '/proj', parentSession: parent.id },
    })
    const startingChild = { id: startingSession.id, session: startingSession, status: 'idle', ctx } as Agent
    ctx.agents.enter(startingChild, parent)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const stopped = await api.sessions.cancel(request({ sessionId: originChild.id }))
    expect(stopped.result.ok).toBe(false)
    if (!stopped.result.ok) expect(stopped.result.error.code).toBe('agent-busy')
    expect(cancel).not.toHaveBeenCalled()

    const queued = await api.sessions.updateQueue(request({
      sessionId: originChild.id,
      itemId: MessageId('queued-item'),
      action: { kind: 'remove' },
    }))
    expect(queued.result.ok).toBe(false)
    if (!queued.result.ok) expect(queued.result.error.code).toBe('agent-busy')
    expect(updateInbox).not.toHaveBeenCalled()

    const models = await api.sessions.models(request({ sessionId: startingChild.id }))
    expect(models.result.ok).toBe(false)
    if (!models.result.ok) expect(models.result.error.code).toBe('agent-busy')

    const create = await api.sessions.create(request({ sessionId: originChild.id, cwd: '/proj' }))
    expect(create.result.ok).toBe(false)
    if (!create.result.ok) expect(create.result.error.code).toBe('agent-busy')

    const history = await api.sessions.history(request({ sessionId: originChild.id }))
    expect(history.result.ok).toBe(true)
    expect(ctx.agents.get(originChild.id)).toBe(originChild)
  })

  it('does not classify an ordinary fork from an inherited ancestor descriptor', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const session = ctx.sessions.create(sid('session-ordinary-fork'), {
      seed: [{
        type: 'subagent/descriptor',
        seq: SessionSeq(0),
        time: 1,
        data: { version: 2, mode: 'continuable', provider: 'spawn', label: 'ancestor' },
      }],
      meta: { cwd: '/proj', parentSession: sid('session-source'), isSeeded: true },
      inheritedEventCount: SessionLogOffset(1),
    })
    const followup = vi.fn()
    const agent = { id: session.id, session, status: 'idle', ctx, followup } as unknown as Agent
    await ctx.agents.register(agent)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const response = await api.sessions.prompt(request({
      sessionId: agent.id,
      mode: 'queue',
      content: [{ type: 'text', text: 'ordinary work' }],
    }))
    expect(response.result.ok).toBe(true)
    expect(followup).toHaveBeenCalledOnce()
  })

  it('canonicalizes a supplied browser zone on the exact prompt and rejects invalid names', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const session = ctx.sessions.create(sid('session-browser-zone'), { meta: { cwd: '/proj' } })
    const followup = vi.fn()
    const agent = { id: session.id, session, status: 'idle', ctx, followup } as unknown as Agent
    await ctx.agents.register(agent)
    const api = createApiProxy(ctx, {
      defaultModelSelection: () => ({ provider: 'p', model: 'm' }),
      cwd: '/tmp',
    })

    const alias = 'US/Pacific'
    const canonical = new Intl.DateTimeFormat('en-US', { timeZone: alias })
      .resolvedOptions().timeZone
    const zonedRequest = request({
      sessionId: agent.id,
      mode: 'queue' as const,
      content: [{ type: 'text' as const, text: 'zoned work' }],
      clientTimeZone: alias,
    })
    await expect(api.sessions.prompt(zonedRequest)).resolves.toMatchObject({
      result: { ok: true },
    })
    expect(followup).toHaveBeenNthCalledWith(1, expect.objectContaining({
      source: { kind: 'user', rpcId: zonedRequest.rpcId, clientTimeZone: canonical },
    }))

    const utcRequest = request({
      sessionId: agent.id,
      mode: 'queue' as const,
      content: [{ type: 'text' as const, text: 'UTC work' }],
      clientTimeZone: 'UTC',
    })
    await expect(api.sessions.prompt(utcRequest)).resolves.toMatchObject({
      result: { ok: true },
    })
    expect(followup).toHaveBeenNthCalledWith(2, expect.objectContaining({
      source: { kind: 'user', rpcId: utcRequest.rpcId, clientTimeZone: 'UTC' },
    }))

    const unzonedRequest = request({
      sessionId: agent.id,
      mode: 'queue' as const,
      content: [{ type: 'text' as const, text: 'headless work' }],
    })
    await expect(api.sessions.prompt(unzonedRequest)).resolves.toMatchObject({
      result: { ok: true },
    })
    expect(followup).toHaveBeenNthCalledWith(3, expect.objectContaining({
      source: { kind: 'user', rpcId: unzonedRequest.rpcId },
    }))

    for (const clientTimeZone of ['', ' UTC', 'CST', 'Not/A_Real_Zone']) {
      const invalid = await api.sessions.prompt(request({
        sessionId: agent.id,
        mode: 'queue' as const,
        content: [{ type: 'text' as const, text: 'invalid zone' }],
        clientTimeZone,
      }))
      expect(invalid.result).toEqual({
        ok: false,
        error: {
          code: 'invalid-time-zone',
          message: 'clientTimeZone must be UTC or a valid IANA Area/Location name',
          details: { value: clientTimeZone },
        },
      })
    }
    expect(followup).toHaveBeenCalledTimes(3)
  })
})

describe('degenerate composition (no persistence, no factory)', () => {
  it('list skips the cold merge and history reports missing persistence as internal', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const listed = await api.sessions.list(request({}))
    expect(listed.result.ok).toBe(true)
    if (listed.result.ok) expect(listed.result.value.items).toEqual([])

    // No persistence means cold history cannot inspect a transcript.
    const response = await api.sessions.history(request({ sessionId: sid('session-ghost') }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) {
      expect(response.result.error.code).toBe('internal')
      expect(response.result.error.message).toMatch(/history unavailable for session "session-ghost"/)
    }
  })

  it('maps a persistence catalog miss to session-not-found without inspection', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const inspect = vi.fn()
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve([]),
      listHeaders: () => Promise.resolve([]),
      isPending: () => false,
      readHeader: () => Promise.resolve(undefined),
      inspect,
    } as never)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const response = await api.sessions.history(request({ sessionId: sid('session-missing') }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) expect(response.result.error.code).toBe('session-not-found')
    expect(inspect).not.toHaveBeenCalled()
  })

  it('answers updateQueue with queue-item-not-found when no persistence backend exists', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const response = await api.sessions.updateQueue(request({
      sessionId: sid('session-ghost'),
      itemId: MessageId('queued-item'),
      action: { kind: 'remove' },
    }))
    expect(response.result.ok).toBe(false)
    if (!response.result.ok) expect(response.result.error.code).toBe('queue-item-not-found')
  })
})

describe('sessions.prompt storage service selection', () => {
  it('admits a document-only prompt without an image attachment store', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const document = {
      docId: UserDocId('report'),
      path: '/proj/report.txt',
      name: 'report.txt',
      bytes: 5,
      mediaType: 'text/plain',
      modifiedAt: 1,
    }
    ctx.provide('userDocs', {
      limits: {
        maxFileBytes: 100,
        maxFilesPerMessage: 2,
        maxMessageBytes: 100,
        maxInlineTextBytes: 10,
        upload: { protocol: 'resumable-v1', chunkBytes: 65536, sessionTtlMs: 86400000, resumable: true },
      },
      stat: () => Promise.resolve(document),
      read: () => Promise.resolve({ ref: document, data: new TextEncoder().encode('hello') }),
    } as never)
    const session = ctx.sessions.create(sid('session-document-only'), { meta: { cwd: '/proj' } })
    const followup = vi.fn<Agent['followup']>()
    await ctx.agents.register({ id: session.id, session, status: 'idle', ctx, followup } as unknown as Agent)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const response = await api.sessions.prompt(request({
      sessionId: session.id,
      mode: 'queue' as const,
      content: [{ type: 'document' as const, docId: document.docId }],
    }))

    expect(ctx.get('attachments')).toBeUndefined()
    expect(response.result.ok).toBe(true)
    expect(followup).toHaveBeenCalledTimes(1)
    const message = followup.mock.calls[0]?.[0]
    expect(message).toBeDefined()
    if (message === undefined) throw new Error('document prompt was not delivered')
    expect(message.content).toHaveLength(1)
    const [block] = message.content
    expect(block?.type).toBe('text')
    if (block?.type !== 'text') throw new Error('document prompt did not render as text')
    expect(block.text).toContain('hello')
    const source = message.source as typeof message.source & {
      readonly documents: readonly UserDocPromptAttachment[]
    }
    expect(source.documents).toEqual([{
      ref: document,
      representation: { kind: 'inline', text: 'hello' },
    }])
  })
})

describe('sessions.prompt synchronous rejection', () => {
  it('maps a synchronous send throw (disposed/invalid input) to agent-busy with the reason attached', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const session = ctx.sessions.create(sid('session-throwing'))
    // A live structural stub whose delivery verbs throw synchronously, the
    // shape a disposed loop presents at this gateway boundary.
    await ctx.agents.register({
      id: session.id,
      session,
      status: 'idle',
      ctx,
      followup: () => { throw new Error('agent "session-throwing" lifecycle disposed') },
      steer: () => { throw new Error('agent "session-throwing" lifecycle disposed') },
    } as unknown as Agent)
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    for (const mode of ['queue', 'steer'] as const) {
      const response = await api.sessions.prompt(request({
        sessionId: session.id, mode, content: [{ type: 'text' as const, text: 'x' }],
      }))
      expect(response.result.ok).toBe(false)
      if (!response.result.ok) {
        expect(response.result.error.code).toBe('agent-busy')
        expect(response.result.error.message).toBe('prompt rejected')
        expect(response.result.error.details).toEqual({
          reason: 'Error: agent "session-throwing" lifecycle disposed',
        })
      }
    }
  })

  it('classifies a raced cold-resume ID collision as agent-busy', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(UserQuestionService)
    const sessionId = sid('race-resume')
    const meta: SessionHeader = header('race-resume', 1000)
    ctx.provide('sessionPersistence', {
      list: () => Promise.resolve(([meta]).map(header => ({ header }))),
      listHeaders: () => Promise.resolve([meta]),
      isPending: () => false,
      readHeader: (id: SessionId) => Promise.resolve(id === meta.id ? meta : undefined),
      inspect: () => Promise.resolve({ meta, events: [] as SessionEvent[] }),
      locate: () => undefined,
    } as never)
    // The raced winner: a live parent-owned subagent publishes the identity
    // while the generic cold resume is in flight, so the resume collides.
    const parentSession = ctx.sessions.create(sid('race-parent'), { meta: { cwd: '/proj' } })
    const parent = { id: parentSession.id, session: parentSession, status: 'idle', ctx } as Agent
    await ctx.agents.register(parent)
    const childSession = ctx.sessions.create(sessionId, {
      meta: { cwd: '/proj', parentSession: parent.id, origin: 'subagent' },
    })
    const child = { id: sessionId, session: childSession, status: 'idle', ctx } as unknown as Agent
    vi.spyOn(ctx.agents, 'resume').mockImplementationOnce(async () => {
      // The parent's `enter()` wins the identity between the pre-resume
      // re-check and publication; the generic resume then collides.
      await ctx.agents.register(child)
      throw new Error('session id already published')
    })
    const api = createApiProxy(ctx, { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' })

    const models = await api.sessions.models(request({ sessionId }))
    expect(models.result.ok).toBe(false)
    if (!models.result.ok) {
      expect(models.result.error).toMatchObject({
        code: 'agent-busy',
        details: { reason: 'use subagent delivery for this child session' },
      })
    }
  })
})
