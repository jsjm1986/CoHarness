import { Context } from '@deepseek-ai/cordis'
import type { CollaborationSessionCreation } from '@deepseek-ai/dsh-collaboration'
import type {
  GatewayRequestPrincipal,
  GatewayRuntime,
  GatewayRuntimeRequestInit,
  GatewaySessionCreationAuthorization,
} from '@deepseek-ai/dsh-gateway-runtime'
import SessionStore, { SessionDraftId, SessionId, SessionLogOffset, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { sessionLogicalFormatCatalog as sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import type { SessionFormatEvent, SessionFormatHeader } from '@deepseek-ai/dsh-session-format'
import { describe, expect, it, vi } from 'vitest'
import {
  decodeSessionPersistenceCursor,
  encodeSessionPersistenceCursor,
  SessionPersistenceReadCursor,
  SessionPersistenceReadError,
} from '@deepseek-ai/dsh-session-persistence'
import {
  appendLog,
  oneTurnLog,
  runPersistenceContract,
} from '../../session-persistence/tests/legacy-contract.ts'
import {
  runPersistenceContract as runHandleContract,
} from '../../session-persistence/tests/contract.ts'
import {
  runCoordinatorContract,
  type CoordinatorFixture,
} from '../../session-persistence/tests/coordinator-contract.ts'
import GatewaySessionPersistence from '../src/index.ts'

interface StoredSession {
  header: unknown
  events: unknown[]
  revision: number
}

interface RecordedAppend {
  body: Record<string, unknown>
  principal: GatewayRequestPrincipal | boolean | undefined
}

interface RecordedCreation extends RecordedAppend {}

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function bodyRecord(init: GatewayRuntimeRequestInit): Record<string, unknown> {
  if (typeof init.body !== 'string') throw new Error('test transport requires a JSON string body')
  const value: unknown = JSON.parse(init.body)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('test transport requires a JSON object body')
  }
  return value as Record<string, unknown>
}

/** In-memory implementation of the Gateway runtime HTTP resources used by the backend contract. */
class GatewayTransport {
  readonly identity = { kind: 'project' as const, id: 41, generation: 7 }
  readonly organization = 'acme'
  readonly appends: RecordedAppend[] = []
  readonly migrations: RecordedAppend[] = []
  migrationAvailable = true
  readonly creations: RecordedCreation[] = []
  principal: GatewayRequestPrincipal | undefined

  private readonly sessions = new Map<string, StoredSession>()
  private readonly batches = new Map<string, string>()
  private readonly authorizations = new Map<string, { header: unknown; visibility: unknown }>()
  private readonly reservations = new Map<string, string>()
  private readonly pending = new Map<SessionId, Promise<GatewaySessionCreationAuthorization>>()

  seed(id: string, events: unknown[], header: Record<string, unknown> = {}): void {
    this.sessions.set(id, {
      header: { id, version: 2, createdAt: 1_786_698_000_000, ...header },
      events: structuredClone(events),
      revision: 1,
    })
  }

  current(): GatewayRequestPrincipal | undefined {
    return this.principal
  }

  requireCurrent(): GatewayRequestPrincipal {
    if (this.principal === undefined) throw new Error('test principal is unavailable')
    return this.principal
  }

  registerSessionCreation(
    sessionId: SessionId,
    authorization: Promise<GatewaySessionCreationAuthorization>,
  ): () => void {
    this.pending.set(sessionId, authorization)
    return () => {
      if (this.pending.get(sessionId) === authorization) this.pending.delete(sessionId)
    }
  }

  sessionCreation(sessionId: SessionId): Promise<GatewaySessionCreationAuthorization> | undefined {
    return this.pending.get(sessionId)
  }

  async request(path: string, init: GatewayRuntimeRequestInit = {}): Promise<Response> {
    const url = new URL(path, 'http://gateway.test')
    const sessionId = url.searchParams.get('sessionId') ?? ''

    if (url.pathname === '/internal/runtime/session/load') {
      const stored = this.sessions.get(sessionId)
      return stored === undefined ? json(404, { error: 'conversation-not-found' }) : json(200, {
        header: structuredClone(stored.header),
        events: structuredClone(stored.events),
        revision: `revision-${String(stored.revision)}`,
      })
    }

    if (url.pathname === '/internal/runtime/session/revision') {
      const stored = this.sessions.get(sessionId)
      return json(200, { revision: stored === undefined ? null : `revision-${String(stored.revision)}` })
    }

    if (url.pathname === '/internal/runtime/session/migrate') {
      if (!this.migrationAvailable) return json(404, { error: 'not-found' })
      const body = bodyRecord(init)
      this.migrations.push({ body: structuredClone(body), principal: init.principal })
      const stored = this.sessions.get(sessionId || String(body.sessionId))
      if (stored === undefined) return json(404, { error: 'conversation-not-found' })
      if (String(body.sourceRevision) !== `revision-${String(stored.revision)}`) {
        return json(409, { error: 'revision-conflict' })
      }
      // Mirror the Gateway transaction: recompute the successor body through
      // the Session format catalog and commit it under the bumped revision.
      // The wire header carries `seedLength`; the catalog reads `isSeeded`.
      const source = stored.header as SessionFormatHeader & { seedLength?: number }
      const emitted: SessionFormatEvent[] = []
      const stream = sessionFormatCatalog.createStream(
        source,
        source.seedLength,
        {
          emitEvent: (event) => { emitted.push(event) },
          emitRun: () => { throw new Error('logical sources carry no compact runs') },
        },
      )
      for (const event of stored.events) stream.emitEvent(event as SessionFormatEvent)
      const inheritedEventCount = stream.finish()
      stored.events = emitted
      const { isSeeded: _isSeeded, ...targetWire } = stream.header as SessionFormatHeader & { isSeeded?: boolean }
      const seedLength = _isSeeded ? inheritedEventCount : null
      stored.header = { ...targetWire, ...(seedLength === null ? {} : { seedLength }) }
      stored.revision += 1
      return json(200, {
        result: 'committed',
        revision: `revision-${String(stored.revision)}`,
        nextSeq: emitted.length,
        seedLength,
      })
    }

    if (url.pathname === '/internal/runtime/session/meta') {
      const stored = this.sessions.get(sessionId)
      return stored === undefined ? json(404, { error: 'conversation-not-found' }) : json(200, {
        snapshotVersion: 1, content: null,
        header: structuredClone(stored.header),
        revision: `revision-${String(stored.revision)}`,
      })
    }

    if (url.pathname === '/internal/runtime/session/index') {
      const stored = this.sessions.get(sessionId)
      if (stored === undefined) return json(404, { error: 'conversation-not-found' })
      const starts = stored.events.filter((candidate) => {
        const event = candidate as { type?: unknown }
        return event.type === 'turn/start'
      }) as Array<{ seq: number; data?: { turn?: number } }>
      return json(200, {
        header: structuredClone(stored.header),
        revision: `revision-${String(stored.revision)}`,
        asOfSeq: (stored.events.at(-1) as { seq?: number } | undefined)?.seq ?? -1,
        totalTurns: starts.length,
        items: starts.map((start, index) => ({
          turn: start.data?.turn ?? index,
          startSeq: start.seq,
          endSeq: ((starts[index + 1]?.seq ?? ((stored.events.at(-1) as { seq?: number } | undefined)?.seq ?? start.seq) + 1) - 1),
        })),
        truncated: false,
      })
    }

    if (url.pathname === '/internal/runtime/session/page') {
      const stored = this.sessions.get(sessionId)
      if (stored === undefined) return json(404, { error: 'conversation-not-found' })
      const cursorText = url.searchParams.get('cursor')
      const cursor = cursorText === null
        ? undefined
        : decodeSessionPersistenceCursor(SessionPersistenceReadCursor(cursorText))
      const directionParam = url.searchParams.get('direction')
      const direction: 'older' | 'newer' = directionParam === 'newer'
        ? 'newer'
        : cursor?.direction ?? 'older'

      const anchor = cursor?.anchor
        ?? (direction === 'older'
          ? Number(url.searchParams.get('beforeSeq') ?? stored.events.length)
          : Number(url.searchParams.get('fromSeq') ?? 0))
      const maxEvents = Number(url.searchParams.get('maxEvents') ?? 2_000)
      const maxBytes = Number(url.searchParams.get('maxBytes') ?? 512 * 1024)
      const candidates = stored.events.filter((candidate) => {
        const seq = (candidate as { seq?: unknown }).seq
        return typeof seq === 'number' && (direction === 'older' ? seq < anchor : seq >= anchor)
      })
      const ordered = direction === 'older' ? [...candidates].sort((a, b) => (a as { seq: number }).seq - (b as { seq: number }).seq) : candidates
      const selected = direction === 'older' ? ordered.slice(-maxEvents) : ordered.slice(0, maxEvents)
      const bytes = Buffer.byteLength(JSON.stringify(selected), 'utf8')
      if (bytes > maxBytes) return json(413, {
        error: 'conversation-too-large', code: 'too-large', message: 'conversation page exceeds the byte limit',
      })
      const first = selected[0] as { seq?: number } | undefined
      const last = selected.at(-1) as { seq?: number } | undefined
      const hasMore = candidates.length > selected.length
      const nextAnchor = direction === 'older' ? (first?.seq ?? anchor) : (last?.seq === undefined ? anchor : last.seq + 1)
      const nextCursor = hasMore
        ? encodeSessionPersistenceCursor({
          version: 1,
          sessionId,
          revision: `revision-${String(stored.revision)}`,
          direction,
          anchor: nextAnchor,
        })
        : undefined
      return json(200, {
        header: structuredClone(stored.header),
        events: structuredClone(selected),
        revision: `revision-${String(stored.revision)}`,
        startSeq: first?.seq ?? null,
        endSeq: last?.seq ?? null,
        hasMore,
        ...(nextCursor === undefined ? {} : { nextCursor }),
        uncompressedBytes: selected.reduce<number>((sum, item) => sum + Buffer.byteLength(JSON.stringify(item), 'utf8'), 0),
      })
    }

    if (url.pathname === '/internal/runtime/session/read-from') {
      const stored = this.sessions.get(sessionId)
      if (stored === undefined) return json(404, { error: 'conversation-not-found' })
      const fromSeq = Number(url.searchParams.get('fromSeq'))
      return json(200, {
        header: structuredClone(stored.header),
        events: structuredClone(stored.events.slice(fromSeq)),
      })
    }

    if (url.pathname === '/internal/runtime/session/read-event') {
      const stored = this.sessions.get(sessionId)
      if (stored === undefined) return json(404, { error: 'conversation-not-found' })
      const seq = Number(url.searchParams.get('seq'))
      return json(200, {
        header: structuredClone(stored.header),
        events: structuredClone(stored.events.slice(seq, seq + 1)),
      })
    }

    if (url.pathname === '/internal/runtime/session/list') {
      return json(200, {
        items: [...this.sessions.values()].map(stored => ({
          header: structuredClone(stored.header),
          revision: `revision-${String(stored.revision)}`,
        })),
      })
    }

    if (url.pathname === '/internal/runtime/session/create') {
      const body = bodyRecord(init)
      this.creations.push({ body: structuredClone(body), principal: init.principal })
      if (init.principal === undefined || init.principal === false) {
        return json(403, { error: 'forbidden' })
      }
      const header = body.header as { id?: unknown } | undefined
      const authorization = `creation-${String(header?.id)}` as GatewaySessionCreationAuthorization
      this.authorizations.set(authorization, {
        header: structuredClone(body.header),
        visibility: body.visibility,
      })
      return json(200, { authorization })
    }

    if (url.pathname === '/internal/runtime/session/draft/reserve') {
      const body = bodyRecord(init)
      const key = String(body.draftId)
      const sessionId = this.reservations.get(key) ?? String(body.sessionId)
      this.reservations.set(key, sessionId)
      return json(200, { draftId: key, sessionId, leaseExpiresAt: Date.now() + 3_600_000 })
    }
    if (url.pathname === '/internal/runtime/session/draft/heartbeat') return json(200, { renewed: true })
    if (url.pathname === '/internal/runtime/session/draft/release') {
      const body = bodyRecord(init)
      this.reservations.delete(String(body.draftId))
      return json(200, { released: true })
    }

    if (url.pathname === '/internal/runtime/session/append') {
      const body = bodyRecord(init)
      this.appends.push({ body: structuredClone(body), principal: init.principal })
      const id = String(body.sessionId)
      const batchId = String(body.batchId)
      const events = structuredClone(body.events) as unknown[]
      const batch = JSON.stringify({ id, events })
      const prior = this.batches.get(batchId)
      if (prior !== undefined) {
        if (prior !== batch) throw new Error('batch id reused with different content')
        return json(200, { result: 'duplicate' })
      }
      let stored = this.sessions.get(id)
      if (stored === undefined) {
        const creation = typeof body.creationAuthorization === 'string'
          ? this.authorizations.get(body.creationAuthorization)
          : undefined
        const header = creation?.header ?? body.header
        if (header === undefined) return json(404, { error: 'conversation-not-found' })
        stored = { header: structuredClone(header), events: [], revision: 0 }
        this.sessions.set(id, stored)
      }
      const first = events[0] as { seq?: unknown } | undefined
      // An empty batch is the header-only materialization write.
      if (events.length > 0 && (typeof first?.seq !== 'number' || first.seq !== stored.events.length)) {
        throw new Error('non-contiguous append in test transport')
      }
      stored.events.push(...events)
      stored.revision += 1
      this.batches.set(batchId, batch)
      return json(200, { result: 'inserted' })
    }

    if (url.pathname === '/internal/runtime/session/repair') {
      const body = bodyRecord(init)
      const id = String(body.sessionId)
      const batchId = String(body.batchId)
      const closers = structuredClone(body.closers) as unknown[]
      const stored = this.sessions.get(id)
      if (stored === undefined) return json(404, { error: 'conversation-not-found' })
      const batch = JSON.stringify({ id, closers })
      const prior = this.batches.get(batchId)
      if (prior !== undefined) {
        if (prior !== batch) throw new Error('repair id reused with different content')
        return json(200, { repaired: true })
      }
      stored.events.push(...closers)
      stored.revision += 1
      this.batches.set(batchId, batch)
      return json(200, { repaired: true })
    }

    return json(404, { error: 'not-found' })
  }
}

async function mountBackend(ctx: Context, transport: GatewayTransport) {
  if (ctx.get('gatewayRuntime') === undefined) {
    ctx.provide('gatewayRuntime', transport as unknown as GatewayRuntime)
  }
  return ctx.plugin(GatewaySessionPersistence, { writeBatchMaxDelayMs: 1 })
}

runPersistenceContract('gateway-http', async () => {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const fiber = await mountBackend(ctx, new GatewayTransport())
  return {
    persistence: ctx.sessionPersistence,
    dispose: async () => { await fiber.dispose() },
  }
})

runHandleContract('gateway-http-handles', async () => {
  const transport = new GatewayTransport()
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const fiber = await mountBackend(ctx, transport)
  return {
    persistence: ctx.sessionPersistence,
    dispose: async () => { await fiber.dispose() },
    reopen: async () => {
      const second = new Context()
      await second.plugin(SessionStore)
      const secondFiber = await mountBackend(second, transport)
      return {
        persistence: second.sessionPersistence,
        dispose: async () => { await secondFiber.dispose() },
      }
    },
  }
})

runCoordinatorContract('gateway-http', async (): Promise<CoordinatorFixture> => {
  const transport = new GatewayTransport()
  return {
    mount: ctx => mountBackend(ctx, transport),
    // The wire decoder rejects a structurally invalid envelope before the
    // coordinator's legacy-shape checks see it.
    malformedSurfaceOpMessage: 'Gateway returned an invalid session event list',
    cleanup: async () => {},
  }
})

const PRINCIPAL: GatewayRequestPrincipal = {
  assertion: 'principal-assertion',
  claims: {
    version: 1,
    issuer: 'harness-gateway',
    audience: 'dsh-runtime',
    organization: 'acme',
    user: { id: 9, username: 'lin', displayName: 'Lin', role: 'user' },
    scope: { kind: 'project', projectId: 41, projectName: 'Compiler', mode: 'rw' },
    runtime: { kind: 'project', id: 41, generation: 7 },
    issuedAt: 1,
    expiresAt: 2,
    nonce: 'nonce',
  },
}

describe('GatewaySessionPersistence collaboration creation', () => {
  it('migrates a stored legacy body through the Gateway endpoint', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const transport = new GatewayTransport()
    const id = SessionId('gateway-legacy-v0')
    transport.seed(String(id), oneTurnLog())
    const fiber = await mountBackend(ctx, transport)

    const loaded = await ctx.sessionPersistence.load(id)
    expect(loaded.meta.version).toBe(SESSION_FORMAT_VERSION)
    expect(transport.migrations).toHaveLength(1)
    await fiber.dispose()
  })

  it('preserves a seeded Session inherited cut through remote migration and reload', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const transport = new GatewayTransport()
    const id = SessionId('seeded-legacy')
    const events = oneTurnLog()
    transport.seed(id, events, { parentSession: 'parent', seedLength: events.length })
    const fiber = await mountBackend(ctx, transport)
    try {
      const loaded = await ctx.sessionPersistence.load(id)
      expect(loaded.meta).toMatchObject({ version: SESSION_FORMAT_VERSION, isSeeded: true, parentSession: 'parent' })
      expect(loaded.inheritedEventCount).toBe(events.length + 1)
      expect(transport.migrations).toHaveLength(1)
      const reloaded = await (ctx.sessionPersistence as GatewaySessionPersistence).loadStored(id)
      expect(reloaded?.inheritedEventCount).toBe(events.length + 1)
      expect(reloaded?.meta.isSeeded).toBe(true)
    } finally { await fiber.dispose(); await ctx.fiber.dispose() }
  })

  it('keeps the in-memory migration fallback when the remote endpoint is not deployed', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const transport = new GatewayTransport()
    transport.migrationAvailable = false
    const id = SessionId('gateway-legacy-fallback')
    transport.seed(String(id), oneTurnLog())
    const fiber = await mountBackend(ctx, transport)

    await expect(ctx.sessionPersistence.load(id)).resolves.toMatchObject({ meta: { id, version: SESSION_FORMAT_VERSION } })
    expect(transport.migrations).toHaveLength(0)
    await fiber.dispose()
  })

  it('uses a persistent creation authorization after the request principal expires', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const transport = new GatewayTransport()
    transport.principal = PRINCIPAL
    let creation: CollaborationSessionCreation | undefined = { visibility: 'private' }
    ctx.provide('collaboration', { currentCreation: () => creation } as never)
    const fiber = await mountBackend(ctx, transport)

    const session = ctx.sessions.create(SessionId('private-root'), { meta: { cwd: '/work' } })
    await expect(transport.sessionCreation(session.id)).resolves.toBe('creation-private-root')
    creation = undefined
    transport.principal = undefined
    appendLog(session, oneTurnLog())
    await ctx.sessions.flush(session)

    expect(transport.creations).toHaveLength(1)
    expect(transport.creations[0]?.principal).toBe(PRINCIPAL)
    expect(transport.creations[0]?.body).toMatchObject({
      visibility: 'private',
      header: { id: 'private-root', cwd: '/work' },
    })
    expect(transport.appends).toHaveLength(1)
    expect(transport.appends[0]?.principal).toBeUndefined()
    expect(transport.appends[0]?.body).toMatchObject({
      sessionId: 'private-root',
      creationAuthorization: 'creation-private-root',
    })
    expect(transport.appends[0]?.body).not.toHaveProperty('header')
    expect(transport.sessionCreation(session.id)).toBeUndefined()
    await fiber.dispose()
  })

  it('reserves and releases a canonical browser draft identity', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const transport = new GatewayTransport()
    transport.principal = PRINCIPAL
    const fiber = await mountBackend(ctx, transport)
    const request = {
      draftId: SessionDraftId('draft-1'),
      sessionId: SessionId('session-draft-1'),
      cwd: '/work',
      visibility: 'private' as const,
    }
    await expect(ctx.sessionPersistence.reserveDraft(request)).resolves.toMatchObject({
      sessionId: SessionId('session-draft-1'),
    })
    await expect(ctx.sessionPersistence.heartbeatDraft(request)).resolves.toBeUndefined()
    await expect(ctx.sessionPersistence.releaseDraft(request)).resolves.toBeUndefined()
    await fiber.dispose()
  })
})

describe('GatewaySessionPersistence cold handle reads', () => {
  it.each(['read', 'write'] as const)('transfers one committed body for a stable %s handle', async (access) => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const id = SessionId('cold-handle')
    const transport = new GatewayTransport()
    const events = oneTurnLog()
    transport.seed(id, events, { version: SESSION_FORMAT_VERSION })
    await mountBackend(ctx, transport)
    const request = vi.spyOn(transport, 'request')
    try {
      await using handle = await ctx.sessionPersistence.open(id, access)
      if (access === 'write') await ctx.sessionPersistence.load(id)
      const first = await handle.read()
      expect(first.events).toEqual(events)
      expect(first.eventState).toBe('shared-frozen')
      expect(Object.isFrozen(first.events)).toBe(false)
      expect(Object.isFrozen(first.events[0]?.data)).toBe(true)
      expect(request.mock.calls.filter(([path]) => path.includes('/load?'))).toHaveLength(1)
      expect(request.mock.calls.some(([path]) => path.includes('/read-from?'))).toBe(false)
      request.mockClear()
      expect((await handle.read(2, 2)).events).toEqual(events.slice(2, 4))
      expect(request.mock.calls.map(([path]) => path)).toEqual(['/internal/runtime/session/read-from?sessionId=cold-handle&fromSeq=2'])
    } finally { await ctx.fiber.dispose() }
  })

  it('excludes uncommitted recovery events and observes their durable repair', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const id = SessionId('interrupted-handle')
    const transport = new GatewayTransport()
    const prefix = oneTurnLog().slice(0, 4)
    transport.seed(id, prefix, { version: SESSION_FORMAT_VERSION })
    await mountBackend(ctx, transport)
    try {
      await using reader = await ctx.sessionPersistence.open(id, 'read')
      expect((await reader.read(0, 100)).events).toEqual(prefix)
      await using writer = await ctx.sessionPersistence.open(id, 'write')
      const repaired = await ctx.sessionPersistence.load(id)
      expect(repaired.events.slice(4).map(event => event.type)).toEqual(['step/end', 'turn/end'])
      const stored = await writer.read()
      expect(stored.events).toEqual(repaired.events)
    } finally { await ctx.fiber.dispose() }
  })

  it('reads committed storage for a handle opened while the Session is live', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const id = SessionId('live-handle')
    const transport = new GatewayTransport()
    await mountBackend(ctx, transport)
    try {
      const session = ctx.sessions.create(id)
      appendLog(session, oneTurnLog())
      await ctx.sessions.flush(session)
      await using handle = await ctx.sessionPersistence.open(id, 'read')
      const request = vi.spyOn(transport, 'request')
      const result = await handle.read()
      expect(result.eventState).toBe('detached')
      expect(result.events).toEqual(session.snapshotEvents())
      expect(request.mock.calls.map(([path]) => path)).toEqual(['/internal/runtime/session/read-from?sessionId=live-handle&fromSeq=0'])
    } finally { await ctx.fiber.dispose() }
  })

  it('reads from storage when the opened prefix has been collected', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const id = SessionId('evicted-handle')
    const transport = new GatewayTransport()
    const events = oneTurnLog()
    transport.seed(id, events, { version: SESSION_FORMAT_VERSION })
    await mountBackend(ctx, transport)
    try {
      await using handle = await ctx.sessionPersistence.open(id, 'read')
      const request = vi.spyOn(transport, 'request')
      using deref = vi.spyOn(WeakRef.prototype, 'deref').mockReturnValueOnce(undefined)
      expect(await handle.read(0, 2)).toEqual({ eventState: 'detached', events: events.slice(0, 2) })
      expect(deref).toHaveBeenCalled()
      expect(request.mock.calls.map(([path]) => path)).toEqual(['/internal/runtime/session/read-from?sessionId=evicted-handle&fromSeq=0'])
    } finally { await ctx.fiber.dispose() }
  })

  it('reads a concurrent append at its new revision and propagates removal', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const id = SessionId('changed-handle')
    const transport = new GatewayTransport()
    const events = oneTurnLog()
    transport.seed(id, events, { version: SESSION_FORMAT_VERSION })
    await mountBackend(ctx, transport)
    try {
      await using reader = await ctx.sessionPersistence.open(id, 'read')
      const appended = { type: 'turn/start', seq: events.length, time: 9, data: { turn: 2 } }
      await transport.request('/internal/runtime/session/append', {
        method: 'POST', body: JSON.stringify({ sessionId: id, batchId: 'external', events: [appended] }),
      })
      const current = await reader.read()
      expect(current.events).toEqual([...events, appended])
      expect(current.eventState).toBe('detached')

      await using removed = await ctx.sessionPersistence.open(id, 'read')
      const request = vi.spyOn(transport, 'request')
      request.mockResolvedValueOnce(json(200, { revision: null }))
      await expect(removed.read()).rejects.toMatchObject({ name: 'SessionPersistenceNotFoundError' })
      expect(request.mock.calls.map(([path]) => path)).toEqual(['/internal/runtime/session/revision?sessionId=changed-handle'])
    } finally { await ctx.fiber.dispose() }
  })

  it('claims one writer when two cold opens overlap, and permits concurrent readers', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const id = SessionId('contended-handle')
    const transport = new GatewayTransport()
    transport.seed(id, oneTurnLog(), { version: SESSION_FORMAT_VERSION })
    await mountBackend(ctx, transport)
    try {
      const first = ctx.sessionPersistence.open(id, 'write')
      const second = ctx.sessionPersistence.open(id, 'write')
      await expect(second).rejects.toMatchObject({ name: 'SessionAlreadyOwnedError' })
      await using reader = await ctx.sessionPersistence.open(id, 'read')
      const owned = await first
      await owned.close()
      await using next = await ctx.sessionPersistence.open(id, 'write')
      expect(next.id).toBe(reader.id)
    } finally { await ctx.fiber.dispose() }
  })

  it('allows creation while a concurrent open observes an absent ID', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const id = SessionId('absent-handle')
    const transport = new GatewayTransport()
    await mountBackend(ctx, transport)
    const lookup = Promise.withResolvers<Response>()
    try {
      vi.spyOn(transport, 'request').mockReturnValueOnce(lookup.promise)
      const opening = ctx.sessionPersistence.open(id, 'write')
      const rejected = expect(opening).rejects.toMatchObject({ name: 'SessionPersistenceNotFoundError' })
      try {
        await using created = await ctx.sessionPersistence.create({ id, createdAt: 1, version: SESSION_FORMAT_VERSION, isSeeded: false })
        expect(created.access).toBe('write')
      } finally {
        lookup.resolve(json(404, { error: 'conversation-not-found' }))
        await rejected
      }
    } finally { await ctx.fiber.dispose() }
  })

  it('rechecks access at the first read and observes a cancelled read', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const id = SessionId('revoked-handle')
    const transport = new GatewayTransport()
    transport.seed(id, oneTurnLog(), { version: SESSION_FORMAT_VERSION })
    await mountBackend(ctx, transport)
    try {
      await using handle = await ctx.sessionPersistence.open(id, 'read')
      const request = vi.spyOn(transport, 'request')
      await expect(handle.read(0, undefined, { signal: AbortSignal.abort(new Error('cancelled')) })).rejects.toThrow('cancelled')
      request.mockResolvedValueOnce(json(403, { error: 'forbidden' }))
      await expect(handle.read()).rejects.toThrow()
      expect(request.mock.calls.map(([path]) => path)).toEqual(['/internal/runtime/session/revision?sessionId=revoked-handle'])
    } finally { await ctx.fiber.dispose() }
  })
})

describe('GatewaySessionPersistence response validation', () => {
  it.each([
    ['missing data', { type: 'user/message', seq: 0, time: 1, surfaceOp: 'append' }],
    ['missing surface operation', { type: 'user/message', seq: 0, time: 1, data: {} }],
    ['malformed replacement', {
      type: 'assistant/message',
      seq: 0,
      time: 1,
      data: {},
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0, extra: true },
    }],
    ['surface metadata on a log event', {
      type: 'turn/start',
      seq: 0,
      time: 1,
      data: {},
      surfaceOp: 'append',
    }],
    ['source metadata on a log event', {
      type: 'turn/start',
      seq: 0,
      time: 1,
      data: {},
      sourceEventSeqs: [0],
    }],
    ['an extra envelope field', {
      type: 'user/message',
      seq: 0,
      time: 1,
      data: {},
      surfaceOp: 'append',
      extra: true,
    }],
  ])('rejects %s', async (_label, invalidEvent) => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const transport = new GatewayTransport()
    // The strict envelope gate applies to current-generation logs; legacy
    // generations predate the surface protocol and are relaxed for migration.
    transport.seed('invalid-event', [invalidEvent], { version: SESSION_FORMAT_VERSION })
    const fiber = await mountBackend(ctx, transport)

    await expect((ctx.sessionPersistence as GatewaySessionPersistence).loadStored(
      SessionId('invalid-event'),
    )).rejects.toThrow('Gateway returned an invalid session event list')

    await fiber.dispose()
  })
})

describe('GatewaySessionPersistence bounded page transport', () => {
  it('reads one exact committed draft event without loading the catalog, pages or suffix', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const transport = new GatewayTransport()
    const id = SessionId('draft-receipt')
    const header = { id, version: SESSION_FORMAT_VERSION, createdAt: 1, draft: true }
    const queued = {
      type: 'agent/inbox/spliced', seq: 1, time: 1, data: { inserted: [{
        role: 'user', id: 'first-input', content: [{ type: 'text', text: 'x'.repeat(600 * 1024) }],
        source: { kind: 'user', admission: { key: '1'.repeat(64), digest: '2'.repeat(64) } },
      }] },
    }
    transport.seed(id, [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }, queued,
      { type: 'turn/end', seq: 2, time: 1, data: { turn: 1 } }], header)
    const fiber = await mountBackend(ctx, transport)
    const request = vi.spyOn(transport, 'request')
    try {
      await expect(ctx.sessionPersistence.readCommittedEvent(id, SessionLogOffset(1))).resolves.toEqual(queued)
      expect(request.mock.calls.map(([path]) => path)).toEqual(['/internal/runtime/session/read-event?sessionId=draft-receipt&seq=1'])
      await expect(ctx.sessionPersistence.readCommittedEvent(id, SessionLogOffset(3))).resolves.toBeUndefined()

      request.mockResolvedValueOnce(json(200, { header: { ...header, id: 'other-session' }, events: [queued] }))
      await expect(ctx.sessionPersistence.readCommittedEvent(id, SessionLogOffset(1))).rejects.toMatchObject({ code: 'protocol' })
      request.mockResolvedValueOnce(json(200, { header, events: [{ ...queued, seq: 2 }] }))
      await expect(ctx.sessionPersistence.readCommittedEvent(id, SessionLogOffset(1))).rejects.toMatchObject({ code: 'protocol' })
    } finally {
      request.mockRestore()
      await fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('observes one snapshot without listing the runtime catalog', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const transport = new GatewayTransport()
    const id = SessionId('point-session')
    const header = { id, version: SESSION_FORMAT_VERSION, createdAt: 1, draft: true }
    const content = { blank: false, visibleContentSeq: 5, lastPromptAt: 100 }
    const envelope = { header, revision: 'revision-7' }
    await mountBackend(ctx, transport)
    const request = vi.spyOn(transport, 'request')
    try {
      request.mockResolvedValueOnce(json(200, { ...envelope, snapshotVersion: 1, content }))
      await expect(ctx.sessionPersistence.stat(id)).resolves.toEqual({
        header: { ...header, isSeeded: false }, revision: envelope.revision, content,
      })
      request.mockResolvedValueOnce(json(200, { ...envelope, snapshotVersion: 1, content: null }))
      await expect(ctx.sessionPersistence.stat(id)).resolves.toEqual({
        header: { ...header, isSeeded: false }, revision: envelope.revision,
      })
      request.mockResolvedValueOnce(json(404, { error: 'conversation-not-found' }))
      await expect(ctx.sessionPersistence.stat(id)).resolves.toBeUndefined()
      expect(request.mock.calls.map(([path]) => path)).toEqual(Array<string>(3).fill('/internal/runtime/session/meta?sessionId=point-session'))
    } finally { await ctx.fiber.dispose() }
  })

  it('uses the legacy catalog only after a valid older metadata response', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const transport = new GatewayTransport()
    const id = SessionId('mixed-release')
    const header = { id, version: SESSION_FORMAT_VERSION, createdAt: 1 }
    const content = { blank: true, visibleContentSeq: null, lastPromptAt: null }
    const older = { header, revision: 'old-revision' }
    await mountBackend(ctx, transport)
    const request = vi.spyOn(transport, 'request')
    try {
      request.mockResolvedValueOnce(json(200, older))
        .mockResolvedValueOnce(json(200, { items: [{ header, revision: 'newer-revision', content }] }))
      await expect(ctx.sessionPersistence.stat(id)).resolves.toEqual({
        header: { ...header, isSeeded: false }, revision: 'newer-revision', content,
      })
      request.mockResolvedValueOnce(json(200, older)).mockResolvedValueOnce(json(200, { items: [] }))
      await expect(ctx.sessionPersistence.stat(id)).resolves.toBeUndefined()
      request.mockClear()
      for (const value of [null, { ...older, revision: '' }, { ...older, snapshotVersion: 1 },
        { ...older, snapshotVersion: 2, content }, { ...older, snapshotVersion: 1, content: {} },
        { ...older, header: { ...header, id: 'other' } }]) {
        request.mockResolvedValueOnce(json(200, value))
        await expect(ctx.sessionPersistence.stat(id)).rejects.toMatchObject({ code: 'protocol' })
      }
      for (const status of [403, 503]) {
        request.mockResolvedValueOnce(json(status, { error: 'refused' }))
        await expect(ctx.sessionPersistence.stat(id)).rejects.toThrow()
      }
      const signal = AbortSignal.abort(new Error('caller cancelled'))
      await expect(ctx.sessionPersistence.stat(id, { signal })).rejects.toThrow('caller cancelled')
      expect(request.mock.calls.every(([path]) => path === '/internal/runtime/session/meta?sessionId=mixed-release')).toBe(true)
    } finally { await ctx.fiber.dispose() }
  })

  it('reads metadata and follows revision-bound cursor pages without loading the full log', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const transport = new GatewayTransport()
    transport.seed('paged', oneTurnLog())
    const fiber = await mountBackend(ctx, transport)
    try {
      const id = SessionId('paged')
      await expect(ctx.sessionPersistence.readHeader(id)).resolves.toMatchObject({ id })
      const first = await ctx.sessionPersistence.readPage(id, { maxEvents: 2 })
      expect(first.events.map(item => item.seq)).toEqual([4, 5])
      expect(first.hasMore).toBe(true)
      if (first.nextCursor === undefined) throw new Error('first page did not return a cursor')
      const second = await ctx.sessionPersistence.readPage(id, { cursor: first.nextCursor, maxEvents: 2 })
      expect(second.events.map(item => item.seq)).toEqual([2, 3])
    } finally {
      await fiber.dispose()
    }
  })

  it('reads a bounded history index independently from event pages', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const transport = new GatewayTransport()
    transport.seed('indexed', oneTurnLog())
    const fiber = await mountBackend(ctx, transport)
    try {
      const index = await ctx.sessionPersistence.readHistoryIndex(SessionId('indexed'))
      expect(index).toMatchObject({ totalTurns: 1, asOfSeq: 5, truncated: false })
      expect(index?.items).toEqual([{ turn: 1, startSeq: 0, endSeq: 5 }])
    } finally {
      await fiber.dispose()
    }
  })

  it('maps a bounded page HTTP error to a stable persistence error', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const transport = new GatewayTransport()
    transport.seed('large-page', [
      {
        type: 'turn/start', seq: 0, time: 1, data: { text: 'x'.repeat(100) },
      },
    ])
    const fiber = await mountBackend(ctx, transport)
    try {
      await expect(ctx.sessionPersistence.readPage(SessionId('large-page'), { maxBytes: 10 }))
        .rejects.toMatchObject({ code: 'too-large' })
      await expect(ctx.sessionPersistence.readPage(SessionId('large-page'), { maxBytes: 10 }))
        .rejects.toBeInstanceOf(SessionPersistenceReadError)
    } finally {
      await fiber.dispose()
    }
  })

  it('classifies transport timeouts and malformed Gateway JSON', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const transport = new GatewayTransport()
    const request = vi.spyOn(transport, 'request')
    const fiber = await mountBackend(ctx, transport)
    try {
      const timeout = Object.assign(new Error('upstream timeout'), { code: 'ETIMEDOUT' })
      request.mockRejectedValueOnce(timeout)
      await expect(ctx.sessionPersistence.readPage(SessionId('timeout'), { maxEvents: 1 }))
        .rejects.toMatchObject({ code: 'timeout' })

      request.mockResolvedValueOnce(new Response('not-json', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
      await expect(ctx.sessionPersistence.readPage(SessionId('malformed'), { maxEvents: 1 }))
        .rejects.toMatchObject({
          code: 'protocol',
          message: 'Gateway session persistence returned invalid JSON',
        })

      request.mockResolvedValueOnce(new Response('internal error', {
        status: 500,
        headers: { 'content-type': 'text/plain' },
      }))
      await expect(ctx.sessionPersistence.readPage(SessionId('internal'), { maxEvents: 1 }))
        .rejects.toMatchObject({
          code: 'dependency',
          message: 'Gateway session persistence is temporarily unavailable',
        })
    } finally {
      request.mockRestore()
      await fiber.dispose()
    }
  })
})
