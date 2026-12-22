/** Revision-fenced, fail-closed collaboration read cache unit and runtime-API integration tests. */
import { generateKeyPairSync } from 'node:crypto'
import { ServerResponse, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import { Pool } from 'pg'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { GatewayAccessMonitor } from '../src/access-invalidation.ts'
import type { UserRow } from '../src/auth.ts'
import { CollaborationReadCache, type CachedReadableSession, type ReadableCacheKey } from '../src/collaboration-read-cache.ts'
import type { ConversationEvent, ConversationHeader, StoredConversation } from '../src/postgres/conversation-repository.ts'
import { GatewayPrincipalSigner, PRINCIPAL_HEADER } from '../src/principal.ts'
import { createRuntimeApiHandler } from '../src/runtime-api.ts'
import type { RuntimeId } from '../src/runtime-catalog.ts'

const ORG_ID = '11d4a86c-4624-44fa-b69f-7e3f48cc5a04'
const NODE_ID = '22d4a86c-4624-44fa-b69f-7e3f48cc5a05'
const RUNTIME_A = '00000000-0000-4000-8000-000000000010' as RuntimeId
const RUNTIME_B = '00000000-0000-4000-8000-000000000011' as RuntimeId
const PROJECT_INTERNAL_ID = '38131c5c-a84f-43ac-9487-24e90889273f'
const CREATOR_INTERNAL_ID = 'c21c9696-6ca4-4698-84b8-3755e766e65d'
const RUNTIME_TOKEN = 'cache-test-runtime-token'

function keyFor(overrides: Partial<ReadableCacheKey> = {}): ReadableCacheKey {
  return {
    organizationId: ORG_ID,
    runtimeId: RUNTIME_A,
    projectId: 41,
    userId: 7,
    ...overrides,
  }
}

describe('CollaborationReadCache', () => {
  it('caches and coalesces checkComputerUse per revision, expires by TTL, evicts LRU, and bypasses when revision is absent', async () => {
    let now = 1_000
    const cache = new CollaborationReadCache({ ttlMs: 500, maxComputerUseEntries: 2, now: () => now })

    // Single-flight coalescing under revision 1n
    const gate = Promise.withResolvers<boolean>()
    const loader = vi.fn(() => gate.promise)
    const first = cache.checkComputerUse(1n, ORG_ID, 7, loader)
    const second = cache.checkComputerUse(1n, ORG_ID, 7, loader)
    expect(loader).toHaveBeenCalledTimes(1)
    gate.resolve(true)
    await expect(Promise.all([first, second])).resolves.toEqual([true, true])

    // Subsequent read hits cache
    const cachedLoader = vi.fn(async () => false)
    await expect(cache.checkComputerUse(1n, ORG_ID, 7, cachedLoader)).resolves.toBe(true)
    expect(cachedLoader).not.toHaveBeenCalled()

    // TTL expiry forces refresh
    now += 500
    const refreshedLoader = vi.fn(async () => true)
    await expect(cache.checkComputerUse(1n, ORG_ID, 7, refreshedLoader)).resolves.toBe(true)
    expect(refreshedLoader).toHaveBeenCalledTimes(1)

    // LRU eviction respects maxComputerUseEntries=2: populate 7, 8, touch 7, add 9 -> 8 evicted
    await cache.checkComputerUse(1n, ORG_ID, 8, async () => true)
    await cache.checkComputerUse(1n, ORG_ID, 7, async () => { throw new Error('expected cache hit for 7') })
    await cache.checkComputerUse(1n, ORG_ID, 9, async () => true)
    const reload8 = vi.fn(async () => false)
    await expect(cache.checkComputerUse(1n, ORG_ID, 8, reload8)).resolves.toBe(false)
    expect(reload8).toHaveBeenCalledTimes(1)

    // Fail-closed bypass when revision is undefined
    const bypassLoader = vi.fn(async () => false)
    await expect(cache.checkComputerUse(undefined, ORG_ID, 7, bypassLoader)).resolves.toBe(false)
    expect(bypassLoader).toHaveBeenCalledTimes(1)

    // Revision bump invalidates existing entries
    const rev2Loader = vi.fn(async () => false)
    await expect(cache.checkComputerUse(2n, ORG_ID, 7, rev2Loader)).resolves.toBe(false)
    expect(rev2Loader).toHaveBeenCalledTimes(1)
  })

  it('prevents stale in-flight checkComputerUse and resolveReadableSessions writes across invalidate() (ABA epoch guard)', async () => {
    const cache = new CollaborationReadCache({ ttlMs: 5_000 })

    // In-flight computerUse invalidated mid-query must NOT poison subsequent read.
    const cuGate = Promise.withResolvers<boolean>()
    const cuPending = cache.checkComputerUse(1n, ORG_ID, 7, () => cuGate.promise)
    cache.invalidate({ userId: 7 })
    cuGate.resolve(true)
    await expect(cuPending).resolves.toBe(true)
    const freshCu = vi.fn(async () => false)
    await expect(cache.checkComputerUse(1n, ORG_ID, 7, freshCu)).resolves.toBe(false)
    expect(freshCu).toHaveBeenCalledTimes(1)

    // In-flight resolveReadableSessions invalidated mid-query must NOT poison subsequent read.
    const sessGate = Promise.withResolvers<ReadonlyMap<string, CachedReadableSession>>()
    const sessPending = cache.resolveReadableSessions(1n, keyFor(), ['s1'], () => sessGate.promise)
    cache.invalidate({ projectId: 41 })
    sessGate.resolve(new Map([['s1', { visibility: 'project', projectId: 41 }]]))
    expect((await sessPending).has('s1')).toBe(true)
    const freshSess = vi.fn(async (): Promise<ReadonlyMap<string, CachedReadableSession>> => new Map())
    expect((await cache.resolveReadableSessions(1n, keyFor(), ['s1'], freshSess)).size).toBe(0)
    expect(freshSess).toHaveBeenCalledTimes(1)
  })

  it('caches positive and negative session lookups, loads only uncached ids, coalesces identical misses, and narrows invalidation scopes', async () => {
    const cache = new CollaborationReadCache({ ttlMs: 5_000, maxSessionEntries: 4 })

    // Empty input short-circuits without calling loader
    const emptyLoader = vi.fn(async (): Promise<ReadonlyMap<string, CachedReadableSession>> => new Map())
    expect((await cache.resolveReadableSessions(1n, keyFor(), [], emptyLoader)).size).toBe(0)
    expect(emptyLoader).not.toHaveBeenCalled()

    // Concurrent identical misses (even in different order) coalesce into one loader call
    const gate = Promise.withResolvers<ReadonlyMap<string, CachedReadableSession>>()
    const batchLoader = vi.fn((_ids: readonly string[]) => gate.promise)
    const p1 = cache.resolveReadableSessions(1n, keyFor(), ['s1', 's2'], batchLoader)
    const p2 = cache.resolveReadableSessions(1n, keyFor(), ['s2', 's1'], batchLoader)
    expect(batchLoader).toHaveBeenCalledTimes(1)
    gate.resolve(new Map([['s1', { visibility: 'project', projectId: 41 }]]))
    const [r1, r2] = await Promise.all([p1, p2])
    expect([...r1.keys()]).toEqual(['s1'])
    expect([...r2.keys()]).toEqual(['s1'])

    // Subsequent call requesting ['s1', 's2', 's3'] queries ONLY ['s3'] (s1 positive hit, s2 negative hit)
    const partialLoader = vi.fn(async (ids: readonly string[]): Promise<ReadonlyMap<string, CachedReadableSession>> => {
      expect(ids).toEqual(['s3'])
      return new Map([['s3', { visibility: 'private', projectId: 41 }]])
    })
    const r3 = await cache.resolveReadableSessions(1n, keyFor(), ['s1', 's2', 's3'], partialLoader)
    expect(partialLoader).toHaveBeenCalledTimes(1)
    expect(r3.get('s1')).toEqual({ visibility: 'project', projectId: 41 })
    expect(r3.has('s2')).toBe(false)
    expect(r3.get('s3')).toEqual({ visibility: 'private', projectId: 41 })

    // Narrowed invalidation by runtimeId leaves another runtime's entry intact
    await cache.resolveReadableSessions(1n, keyFor({ runtimeId: RUNTIME_B, projectId: 42 }), ['sb'], async () =>
      new Map([['sb', { visibility: 'project', projectId: 42 }]]),
    )
    cache.invalidate({ runtimeId: RUNTIME_A })
    const untouched = vi.fn(async (): Promise<ReadonlyMap<string, CachedReadableSession>> => new Map())
    expect((await cache.resolveReadableSessions(1n, keyFor({ runtimeId: RUNTIME_B, projectId: 42 }), ['sb'], untouched)).has('sb')).toBe(true)
    expect(untouched).not.toHaveBeenCalled()

    // Full invalidation clears everything
    cache.invalidate()
    const reloaded = vi.fn(async (): Promise<ReadonlyMap<string, CachedReadableSession>> => new Map())
    expect((await cache.resolveReadableSessions(1n, keyFor({ runtimeId: RUNTIME_B, projectId: 42 }), ['sb'], reloaded)).size).toBe(0)
    expect(reloaded).toHaveBeenCalledTimes(1)

    // Fail-closed bypass when revision is undefined
    const bypass = vi.fn(async (): Promise<ReadonlyMap<string, CachedReadableSession>> => new Map([['s1', { visibility: 'project', projectId: 41 }]]))
    expect((await cache.resolveReadableSessions(undefined, keyFor(), ['s1'], bypass)).has('s1')).toBe(true)
    expect(bypass).toHaveBeenCalledTimes(1)
  })
})

describe('createRuntimeApiHandler collaboration read cache integration', () => {
  async function invoke(
    handler: ReturnType<typeof createRuntimeApiHandler>,
    pathname: string,
    input: { body: unknown; principal: string },
  ): Promise<{ status: number; body: unknown }> {
    const headers: IncomingHttpHeaders = {
      authorization: `Bearer ${RUNTIME_TOKEN}`,
      'content-type': 'application/json',
      [PRINCIPAL_HEADER]: input.principal,
    }
    const req = { method: 'POST', url: pathname, headers, resume() { return this } } as IncomingMessage
    let status = 0
    let responseBody = ''
    const res = new ServerResponse(req)
    vi.spyOn(res, 'writeHead').mockImplementation((nextStatus) => {
      status = nextStatus
      return res
    })
    vi.spyOn(res, 'end').mockImplementation((chunk?: string | Buffer) => {
      if (chunk !== undefined) responseBody += Buffer.isBuffer(chunk) ? chunk.toString() : chunk
      return res
    })
    await handler(req, res, pathname, JSON.stringify(input.body))
    return { status, body: responseBody === '' ? undefined : JSON.parse(responseBody) }
  }

  it('caches /collaboration/readable and computer-use queries under a live monitor revision, bypasses creationAuthorizations, and invalidates on append/remove', async () => {
    const { privateKey } = generateKeyPairSync('ed25519')
    const principals = new GatewayPrincipalSigner(privateKey, 'acme', 60_000)
    const user: UserRow = {
      id: 7,
      username: 'alice',
      displayName: 'Alice',
      role: 'user',
      status: 'active',
      homePath: '/tmp/alice',
      mustChangePassword: false,
      autoReviewEligible: false,
    }
    const principal = principals.issue({
      user,
      scope: { kind: 'project', projectId: 41, projectName: 'Shared', mode: 'rw', canManage: true },
      runtime: { kind: 'project', id: 41, runtimeId: RUNTIME_A, generation: 2 },
    })

    let monitorAvailable = true
    let monitorRevision = 10n
    const accessMonitor: GatewayAccessMonitor = {
      get available() { return monitorAvailable },
      currentRevision: () => monitorAvailable ? monitorRevision : undefined,
      synchronize: async () => {},
      subscribe: () => () => {},
    }

    const computerUseQuery = vi.fn(async () => ({ rows: [{ '?column?': 1 }], rowCount: 1 }))
    const userLookupQuery = vi.fn(async () => ({ rows: [{ id: CREATOR_INTERNAL_ID }], rowCount: 1 }))
    const pool = Object.assign(new Pool(), {
      query: (text: string) => text.includes('harness.computer_use_allowed') ? computerUseQuery() : userLookupQuery(),
    })
    onTestFinished(() => pool.end())

    const storedSessions = new Map<string, StoredConversation>()
    const visibleSessions = new Set<string>(['s-live'])
    const readableSessionMetadata = vi.fn(async (_userId: number, _runtimeId: RuntimeId, projectId: number, sessionIds: readonly string[]) =>
      sessionIds.filter(id => visibleSessions.has(id)).map(sessionId => ({
        sessionId,
        visibility: 'project' as const,
        projectId,
      })),
    )
    const readCache = new CollaborationReadCache({ ttlMs: 10_000 })
    const handler = createRuntimeApiHandler({
      accessMonitor,
      collaborationReadCache: readCache,
      context: { pool, organizationSlug: 'acme', nodeId: NODE_ID },
      instances: {
        authenticateRuntimeToken: async (token) => token !== RUNTIME_TOKEN ? null : {
          organizationId: ORG_ID,
          target: { kind: 'project', id: 41, runtimeId: RUNTIME_A },
          generation: 2,
          projectInternalId: PROJECT_INTERNAL_ID,
        },
      },
      conversations: {
        forRuntime: () => ({
          append: async (sessionId: string, _batchId: string, events: readonly ConversationEvent[], header?: ConversationHeader) => {
            if (header !== undefined) {
              storedSessions.set(sessionId, { header, events: [...events], revision: '1' })
              visibleSessions.add(sessionId)
            }
            return 'inserted' as const
          },
          load: async (sessionId: string) => storedSessions.get(sessionId),
          readHeader: async (sessionId: string) => storedSessions.get(sessionId)?.header,
          listScoped: async () => [],
          removeTree: async (_orgId: string, sessionId: string) => {
            storedSessions.delete(sessionId)
            visibleSessions.delete(sessionId)
            return [sessionId]
          },
        }),
      },
      collaboration: {
        access: async (_userId, _runtimeId, sessionId) => ({
          sessionId,
          rootSessionId: sessionId,
          projectId: 41,
          visibility: 'project',
          creatorUserId: 7,
          mode: 'rw',
          canRead: true,
          canWrite: true,
          canManage: true,
        }),
        claimInteraction: async () => true,
        projectForUser: async () => ({
          projectId: 41,
          name: 'Shared',
          path: '/tmp/shared',
          mode: 'rw',
          administrator: false,
          canManage: true,
          uiThemePolicy: 'follow-user',
        }),
        readableSessionIds: async () => [...visibleSessions],
        readableSessionMetadata,
      },
      principals,
      governance: {
        resolveOrganizationCredential: async () => null,
      },
    })

    // 1. Two identical /readable calls under revision 10n share both computer-use and readableSessionMetadata cache entries.
    const first = await invoke(handler, '/internal/runtime/collaboration/readable', {
      principal,
      body: { sessionIds: ['s-live', 's-draft'] },
    })
    const second = await invoke(handler, '/internal/runtime/collaboration/readable', {
      principal,
      body: { sessionIds: ['s-live', 's-draft'] },
    })
    expect(first).toEqual({
      status: 200,
      body: { sessionIds: ['s-live'], metadata: { 's-live': { visibility: 'project', projectId: 41 } } },
    })
    expect(second).toEqual(first)
    expect(computerUseQuery).toHaveBeenCalledTimes(1)
    expect(readableSessionMetadata).toHaveBeenCalledTimes(1)

    // 2. Requests carrying creationAuthorizations bypass session caching so unmaterialized drafts stay uncached.
    const creationAuth = principals.issueSessionCreation({
      creatorUserId: 7,
      runtime: { kind: 'project', id: 41, runtimeId: RUNTIME_A, generation: 2 },
      header: { id: 's-draft', version: 1, createdAt: 1_000, cwd: '/tmp/shared' },
      visibility: 'project',
    })
    const withAuth = await invoke(handler, '/internal/runtime/collaboration/readable', {
      principal,
      body: {
        sessionIds: ['s-draft'],
        creationAuthorizations: [{ sessionId: 's-draft', authorization: creationAuth }],
      },
    })
    expect(withAuth.status).toBe(200)
    expect(withAuth.body).toEqual({
      sessionIds: ['s-draft'],
      metadata: { 's-draft': { visibility: 'project', projectId: 41 } },
    })
    expect(readableSessionMetadata).toHaveBeenCalledTimes(2)

    // 3. Materializing s-draft via /session/append invalidates the runtime's cache immediately.
    const appended = await invoke(handler, '/internal/runtime/session/append', {
      principal,
      body: {
        sessionId: 's-draft',
        batchId: 'b-1',
        creationAuthorization: creationAuth,
        events: [{ type: 'user/message', seq: 0, time: 1_001, data: { content: [] }, surfaceOp: 'append' }],
      },
    })
    expect(appended.status).toBe(200)
    const afterMaterialize = await invoke(handler, '/internal/runtime/collaboration/readable', {
      principal,
      body: { sessionIds: ['s-live', 's-draft'] },
    })
    expect(afterMaterialize.body).toEqual({
      sessionIds: ['s-live', 's-draft'],
      metadata: {
        's-live': { visibility: 'project', projectId: 41 },
        's-draft': { visibility: 'project', projectId: 41 },
      },
    })
    expect(readableSessionMetadata).toHaveBeenCalledTimes(3)

    // 4. Removing s-draft via /session/remove invalidates the runtime's cache immediately.
    const removed = await invoke(handler, '/internal/runtime/session/remove', {
      principal,
      body: { sessionId: 's-draft' },
    })
    expect(removed.status).toBe(200)
    const afterRemove = await invoke(handler, '/internal/runtime/collaboration/readable', {
      principal,
      body: { sessionIds: ['s-live', 's-draft'] },
    })
    expect(afterRemove.body).toEqual({
      sessionIds: ['s-live'],
      metadata: { 's-live': { visibility: 'project', projectId: 41 } },
    })
    expect(readableSessionMetadata).toHaveBeenCalledTimes(4)

    // 5. Access monitor unavailability forces fail-closed bypass on both computer-use and session reads.
    monitorAvailable = false
    await invoke(handler, '/internal/runtime/collaboration/readable', {
      principal,
      body: { sessionIds: ['s-live'] },
    })
    expect(computerUseQuery).toHaveBeenCalledTimes(2)
    expect(readableSessionMetadata).toHaveBeenCalledTimes(5)

    // 6. Access monitor revision bump clears cached computer-use and session entries.
    monitorAvailable = true
    monitorRevision = 11n
    await invoke(handler, '/internal/runtime/collaboration/readable', {
      principal,
      body: { sessionIds: ['s-live'] },
    })
    expect(computerUseQuery).toHaveBeenCalledTimes(3)
    expect(readableSessionMetadata).toHaveBeenCalledTimes(6)
  })
})
