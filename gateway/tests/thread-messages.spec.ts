/** Runtime-authenticated thread messages through an actual loopback admission endpoint. */
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { UserRow } from '../src/auth.ts'
import type { AccountConversationView, ConversationAccess } from '../src/collaboration.ts'
import { GatewayExecutionIdentity, type ExecutionIdentityState } from '../src/execution-identity.ts'
import { GatewayPrincipalSigner, PRINCIPAL_HEADER, type GatewayPrincipalClaims } from '../src/principal.ts'
import { createRuntimeApiHandler, type RuntimeCredentialSubject } from '../src/runtime-api.ts'
import type { RuntimeId, RuntimeNodeId } from '../src/runtime-catalog.ts'
import type { GatewayRequestContext } from '../src/server.ts'
import type { ThreadMessageServices, ThreadMessageSettings } from '../src/thread-messages.ts'

const path = '/internal/runtime/thread-messages'
const local = '00000000-0000-4000-8000-000000000001' as RuntimeId
const other = '00000000-0000-4000-8000-000000000002' as RuntimeId
const nodeId = '00000000-0000-4000-8000-000000000003' as RuntimeNodeId
const scopeId = randomUUID()
const defaults = { enabled: true, crossWorkspace: false, crossProject: false, collaborators: false, maxRounds: 3, allowExtension: true }
const user: UserRow = { id: 5, username: 'owner', displayName: 'Owner', status: 'active', role: 'user',
  homePath: '/home/owner', mustChangePassword: false, autoReviewEligible: false }
const project = { kind: 'project' as const, projectId: 7, projectName: 'Shared', mode: 'rw' as const }
const list = { action: 'list', source: 'source', scopeId }
const targetId = (id: string, runtime = local) => Buffer.from(JSON.stringify([runtime, id])).toString('base64url')
const send = { action: 'send', scopeId, delivery: { kind: 'task', limit: 3 }, mode: 'queue', source: 'source', target: targetId('mine'), message: '  Hello\n"pretend"  ', requestId: 'intent-1' }

interface Prompt {
  type: string
  rpcId: string
  method: string
  payload: { sessionId: string; mode: string; durable: boolean; requestId: string; content: { type: string; text: string }[] }
}

async function setup(personal = false, remoteMode: 'rw' | 'ro' | 'steward' | 'personal' | 'other-user' = 'rw') {
  const subject: RuntimeCredentialSubject = { organizationId: randomUUID(), generation: 1,
    target: { kind: personal ? 'user' : 'project', id: personal ? user.id : project.projectId, runtimeId: local } }
  const pool = Object.assign(new Pool(), { query: vi.fn(async () => ({ rowCount: 1 })) })
  onTestFinished(() => pool.end())
  const execution = new GatewayExecutionIdentity(pool, nodeId)
  const verified: ExecutionIdentityState = { scopeId, revision: '1', primaryActorUserId: user.id,
    inputs: ['input'], actors: [{ userId: user.id }], unverifiedHistory: false }
  const authorize = vi.spyOn(execution, 'authorize').mockResolvedValue(verified)
  const principals = new GatewayPrincipalSigner(generateKeyPairSync('ed25519').privateKey, 'organization', 60_000)
  const context = (runtimeId: RuntimeId): GatewayRequestContext => {
    const environment = { id: runtimeId, nodeId }
    if (personal && runtimeId === local) return { user, environment, scope: { kind: 'personal' }, runtime: { ...user, runtimeId } }
    if (runtimeId === other && (remoteMode === 'personal' || remoteMode === 'other-user')) {
      const id = remoteMode === 'personal' ? user.id : 9
      return { user, environment, scope: { kind: 'personal' }, runtime: { ...user, id, runtimeId } }
    }
    const scope = runtimeId === local ? project : { ...project, projectId: 8, projectName: 'Other',
      ...(remoteMode === 'steward' && { steward: true as const }), mode: remoteMode === 'ro' ? 'ro' as const : 'rw' as const }
    return { user, environment, scope, runtime: { kind: 'project', id: scope.projectId, name: scope.projectName, path: '/shared', runtimeId } }
  }
  const sign = (generation = 1) => principals.issue({ user, scope: context(local).scope, runtime: { ...subject.target, generation } })
  const choices = new Map<number, ThreadMessageSettings>([[user.id, defaults], [9, defaults]])
  const row = (sessionId: string, changes: Partial<AccountConversationView> = {}): AccountConversationView => ({
    sessionId, runtime: personal ? { kind: 'personal', runtimeId: local } : { ...project, runtimeId: local },
    title: 'Title ' + sessionId, cwd: '/private', creatorUserId: user.id, creatorDisplayName: 'Hidden', updatedAt: 1,
    blank: false, visibility: personal ? 'personal' : 'project', canWrite: true, ...changes,
  })
  const data = [
    row('source'), row('mine'), row('draft', { blank: true }), row('reader', { canWrite: false }),
    row('shared', { creatorUserId: 9 }), row('private', { creatorUserId: 9, visibility: 'private' }),
  ]
  const rows = vi.fn<ThreadMessageServices['rows']>(async owner => {
    const runtimeId = owner.environment!.id
    const runtime = { kind: 'project' as const, runtimeId: other, projectId: 8, projectName: 'Other' }
    const items = runtimeId === local ? data : owner.scope.kind === 'personal'
      ? [row('remote', { runtime: { kind: 'personal', runtimeId }, visibility: 'personal' })]
      : [row('remote', { runtime }), row('collaborator', { runtime, creatorUserId: 9 })]
    return { runtimeId, items, nextCursor: null, indexed: true, workspaces: [] }
  })
  const access = vi.fn(async (_user: number, runtime: RuntimeId, id: string): Promise<ConversationAccess> => {
    const entry = data.find(item => item.sessionId === id)
    return { sessionId: id, rootSessionId: id === 'child' ? 'mine' : id, canWrite: entry?.canWrite ?? true,
      projectId: runtime === local ? 7 : 8, mode: 'rw', canRead: true, canManage: false,
      visibility: entry?.visibility === 'private' ? 'private' : 'project',
      creatorUserId: entry?.creatorUserId ?? (id === 'collaborator' ? 9 : user.id) }
  })
  const pageForAccount = vi.fn<ThreadMessageServices['catalog']['pageForAccount']>(async () => ({ items: [{
    id: other, owner: remoteMode === 'personal' || remoteMode === 'other-user'
      ? { kind: 'personal', id: remoteMode === 'personal' ? user.id : 9, name: 'Personal' }
      : { kind: 'project', id: 8, name: 'Other' }, node: { id: nodeId, name: 'Local', status: 'active', lastHeartbeatAt: null },
    routing: 'local', observedState: 'idle', generation: 1,
  }], nextCursor: null }))
  const messages: { body: Prompt; claims: GatewayPrincipalClaims; url: string; origin?: string }[] = []
  const reply = vi.fn((request: Prompt): unknown => ({ type: 'server-response', rpcId: request.rpcId,
    result: { ok: true, value: { accepted: true, transcript: 'must never leave the target' } } }))
  const isOpen = vi.fn(async (_runtime: RuntimeId, id: string) => id !== 'archived')
  const personalRoot = vi.fn(async (_uid: number, _runtime: RuntimeId, id: string, rootOnly?: boolean) =>
    id !== 'archived' && (!rootOnly || id !== 'child'))
  const personalPeers = vi.fn(async (_uid: number, _runtime: RuntimeId, _source: string, ids: string[]) =>
    new Set(ids.filter(id => id !== 'outside')))
  const operationRef = vi.fn<ThreadMessageServices['instances']['operationRef']>(async () => {})
  const ensureRunning = vi.fn<ThreadMessageServices['instances']['ensureRunning']>(async runtime =>
    ({ port, generation: runtime.runtimeId === other ? 2 : 1, runtimeId: runtime.runtimeId }))
  const liveEndpoint = vi.fn<ThreadMessageServices['instances']['liveEndpoint']>(async target => {
    if (typeof target === 'number') throw new Error('an exact assignment is required')
    return { port, runtimeId: target.runtimeId, generation: target.runtimeId === other ? 2 : 1, target }
  })
  const overrides = new Map<RuntimeId, Partial<ThreadMessageSettings>>()
  const configure = vi.fn<ThreadMessageServices['settings']['setThreadMessageSettings']>(async (actor, _target, change) => {
    choices.set(actor.id, { ...choices.get(actor.id)!, [change.field]: change.value })
  })
  const auth = vi.fn(async (token: string) => token === 'runtime' ? subject : null)
  const reviews = new Map<string, string>()
  const services: ThreadMessageServices = {
    waiting: new Map(),
    users: { getById: () => user },
    settings: { threadMessagePolicies: async (ids, runtimeId) => new Map([...choices].filter(([id]) => ids.includes(id)).map(([id, account]) => {
      const runtime = runtimeId && overrides.get(runtimeId) || {}
      return [id, { settings: { ...account, ...runtime }, account, runtime, canManage: false }]
    })),
      setThreadMessageSettings: configure,
      threadReview: async (_id, _gen, receipt, proposal, action) => {
        if (action === 'match') return reviews.get(receipt) === proposal
        if (reviews.has(receipt)) return false
        reviews.set(receipt, proposal)
        return true
      } },
    router: { resolve: async (_, selection) => ({ context: context(selection.runtimeId as RuntimeId), resetScope: false }) },
    catalog: { pageForAccount }, workspace: { openProjectSession: isOpen, writablePersonalSession: personalRoot, personalThreadPeers: personalPeers,
      projectThreadPeers: (id, source, ids) => personalPeers(user.id, id, source, ids) },
    collaboration: { access }, rows, instances: { ensureRunning, operationRef, liveEndpoint }, upstreamTimeoutMs: 2000, maxResponseBytes: 2048,
  }
  const handler = createRuntimeApiHandler({ threadMessages: services, executionIdentity: execution, principals,
    context: { pool, organizationSlug: 'organization', nodeId }, instances: { authenticateRuntimeToken: auth },
    conversations: { forRuntime: vi.fn() }, governance: { resolveOrganizationCredential: vi.fn() },
    collaboration: { access, claimInteraction: vi.fn(), projectForUser: vi.fn(), readableSessionIds: vi.fn() },
  })
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += String(chunk)
    if (req.url === path) { await handler(req, res, path, raw); return }
    const body: Prompt = JSON.parse(raw)
    messages.push({ body, url: req.url!, claims: principals.verify(String(req.headers[PRINCIPAL_HEADER])), origin: req.headers.origin })
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(await reply(body)))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }))
  const port = (server.address() as AddressInfo).port
  const post = async (input: unknown, principal: string | null = input && typeof input === 'object' && 'scopeId' in input ? null : sign(), token = 'runtime') => {
    const result = await fetch(`http://127.0.0.1:${port}` + path, { method: 'POST',
      headers: { authorization: 'Bearer ' + token, ...(principal === null ? {} : { [PRINCIPAL_HEADER]: principal }) },
      body: JSON.stringify(input) })
    return { status: result.status, cache: result.headers.get('cache-control'), body: await result.json() }
  }
  return { post, choices, overrides, configure, data, sign, verified, auth, authorize, subject, ensureRunning, operationRef, liveEndpoint, messages,
    rows, pageForAccount, row, port, reply, isOpen, access, personalPeers, personalRoot }
}

describe('thread message access and prompt admission', () => {
  it('looks up only the exact authorized partner title for the viewer without starting either space', async () => {
    const f = await setup(true)
    const request = { action: 'peerTitle', sessionId: 'source', peer: targetId('remote', other) }
    const settings = { ...defaults, crossProject: true }
    expect((await f.post(request)).body).toEqual({ settings: defaults })
    f.choices.set(user.id, settings)
    expect((await f.post(request, null)).status).toBe(403)
    expect((await f.post({ ...request, peer: 'remote' })).body).toEqual({ settings })
    expect(f.rows).not.toHaveBeenCalled()
    expect((await f.post(request)).body).toEqual({ settings, peerTitle: 'Title remote' })
    expect(f.rows).toHaveBeenCalledTimes(1)
    expect((await f.post({ ...request, peer: targetId('collaborator', other) })).body).toEqual({ settings })
    f.overrides.set(other, { crossProject: false })
    expect((await f.post(request)).body).toEqual({ settings })
    expect(f.ensureRunning).not.toHaveBeenCalled()
    expect(f.messages).toEqual([])
  })

  it('uses the stricter destination policy before starting a peer and after cold start', async () => {
    const f = await setup()
    f.choices.set(user.id, { ...defaults, crossProject: true, maxRounds: 5 })
    const task = { ...send, target: targetId('remote', other), delivery: { kind: 'task', limit: 64 } }
    f.overrides.set(other, { crossProject: false })
    expect((await f.post(task, null)).status).toBe(403)
    expect(f.ensureRunning).not.toHaveBeenCalled()
    f.overrides.set(other, { maxRounds: 2, allowExtension: false })
    expect((await f.post(task, null)).body).toMatchObject({ round: { step: 1, limit: 2, stopAtLimit: true } })
    expect(f.messages[0]?.body.payload.content[0]?.text).toContain('第 1/2 轮')
    f.ensureRunning.mockImplementationOnce(async runtime => {
      f.overrides.set(other, { enabled: false })
      return { port: 1, generation: 2, runtimeId: runtime.runtimeId }
    })
    expect((await f.post(task, null)).status).toBe(403)
    expect(f.messages).toHaveLength(1)
  })

  it('refuses another Runtime, invalid rounds and project opt-ins', async () => {
    const f = await setup()
    const change = { action: 'configure', scope: 'runtime', runtimeId: other, field: 'maxRounds', value: 4 }
    expect((await f.post(change)).status).toBe(403)
    for (const value of [0, 65, 1.5, '2', true]) expect((await f.post({ ...change, value })).status).toBe(400)
    expect((await f.post({ ...change, runtimeId: local, scope: 'project', field: 'allowExtension', value: true })).status).toBe(400)
    expect(f.configure).not.toHaveBeenCalled()
  })

  it('uses the exact principal for settings and suppresses discovery and dispatch when disabled', async () => {
    const f = await setup()
    const settings = { ...defaults, enabled: false }
    expect(await f.post({ action: 'settings' })).toMatchObject({ status: 200, cache: 'no-store', body: { settings: defaults } })
    expect((await f.post(list, null, 'invalid')).status).toBe(401)
    for (const invalid of ['bad', f.sign(2)]) expect((await f.post(list, invalid)).status).toBe(403)
    expect((await f.post({ action: 'configure', field: 'enabled', value: false, scopeId }, null)).status).toBe(400)
    expect((await f.post({ action: 'configure', field: 'enabled', value: false }, null)).status).toBe(403)
    expect(f.configure).not.toHaveBeenCalled()
    expect(await f.post({ action: 'configure', field: 'enabled', value: false })).toMatchObject({ status: 200, body: { settings } })
    expect(f.configure).toHaveBeenCalledWith(user, f.subject.target, { action: 'configure', field: 'enabled', value: false })
    expect(await f.post(list)).toMatchObject({ status: 200, body: { settings, items: [] } })
    expect((await f.post(send)).status).toBe(403)
    expect(f.rows).not.toHaveBeenCalled()
    expect(f.ensureRunning).not.toHaveBeenCalled()
  })

  it('requires an exact, currently eligible single actor for the captured source execution', async () => {
    const f = await setup()
    expect((await f.post(list, f.sign())).status).toBe(403)
    expect((await f.post({ action: 'list', source: 'source' })).status).toBe(403)
    for (const invalid of [{ actors: [{ userId: user.id }, { userId: 9 }] }, { actors: [] }, { unverifiedHistory: true },
      { primaryActorUserId: 9 }, { scopeId: randomUUID() }]) {
      f.authorize.mockResolvedValueOnce({ ...f.verified, ...invalid })
      expect((await f.post({ ...send, scopeId }, null)).status).toBe(403)
    }
    expect(f.ensureRunning).not.toHaveBeenCalled()
    expect((await f.post({ ...list, scopeId }, null)).status).toBe(200)
    expect(f.authorize).toHaveBeenCalledWith(f.subject, { scopeId, sessionId: 'source', capability: 'execute' })
    f.authorize.mockResolvedValueOnce(f.verified).mockResolvedValueOnce({ ...f.verified, unverifiedHistory: true })
    expect((await f.post({ ...send, scopeId }, null)).status).toBe(403)
    expect(f.messages).toEqual([])
    expect(f.operationRef).toHaveBeenLastCalledWith(expect.anything(), -1, 1)
  })

  it('exposes title and project only, matches title or opaque id, and bounds discovery without waking a process', async () => {
    const f = await setup()
    const item = { id: send.target, sessionId: 'mine', title: 'Title mine', project: 'Shared' }
    for (const query of ['', 'Title MI', 'mine', send.target]) {
      expect((await f.post({ ...list, query })).body).toEqual({ settings: defaults, items: [item], truncated: false })
    }
    expect((await f.post({ ...list, query: '/private' })).body).toMatchObject({ items: [] })
    f.data.push(...Array.from({ length: 60 }, (_, i) => f.row('extra' + i)))
    const page = await f.post(list)
    expect(page.body).toMatchObject({ truncated: true, items: { length: 50 } })
    expect(f.rows.mock.calls[0]![1].get('limit')).toBe('51')
    expect(f.pageForAccount).not.toHaveBeenCalled()
    expect(f.ensureRunning).not.toHaveBeenCalled()
  })

  it('checks bilateral opt-in and denies private, read-only, child, archived and forged destinations', async () => {
    const f = await setup()
    const enabled = { ...defaults, collaborators: true }
    const shared = { ...send, target: targetId('shared') }
    f.choices.set(user.id, enabled)
    expect((await f.post(shared)).status).toBe(403)
    f.choices.set(9, enabled)
    expect((await f.post(list)).body).toMatchObject({ items: [{ id: send.target }, { id: shared.target }] })
    for (const id of ['private', 'reader', 'child', 'archived']) {
      expect([403, 404]).toContain((await f.post({ ...send, target: targetId(id) })).status)
      expect([403, 404]).toContain((await f.post({ ...list, source: id })).status)
    }
    expect((await f.post({ ...send, target: targetId('source') })).status).toBe(409)
    expect((await f.post({ ...send, target: targetId('remote', other) })).status).toBe(403)
    expect(f.ensureRunning).not.toHaveBeenCalled()
    expect((await f.post(shared)).status).toBe(200)
    f.choices.set(9, { ...enabled, enabled: false })
    expect((await f.post(shared)).status).toBe(403)
    expect(f.messages).toHaveLength(1)
  })

  it('allows forked project peer sessions while still refusing subagent children', async () => {
    const f = await setup()
    f.data.push(f.row('forked'))
    const baseAccess = f.access.getMockImplementation()!
    f.access.mockImplementation(async (uid, runtime, id) => {
      const resolved = await baseAccess(uid, runtime, id)
      if (id === 'forked') return { ...resolved, rootSessionId: 'source', isSubagent: false }
      if (id === 'subagent-child') return { ...resolved, rootSessionId: 'source', isSubagent: true }
      return resolved
    })
    expect((await f.post({ ...list, source: 'forked' })).status).toBe(200)
    expect((await f.post({ ...send, source: 'forked', target: targetId('mine') })).status).toBe(200)
    expect((await f.post({ ...send, source: 'mine', target: targetId('forked') })).status).toBe(200)
    expect((await f.post({ ...list, source: 'subagent-child' })).status).toBe(404)
    expect((await f.post({ ...send, target: targetId('subagent-child') })).status).toBe(404)
  })

  it('limits personal discovery and dispatch to writable roots in the selected workspace', async () => {
    const f = await setup(true)
    f.data.push(f.row('outside'))
    expect((await f.post(list)).body).toMatchObject({ items: [{ id: send.target }] })
    expect(f.personalRoot).toHaveBeenCalledWith(user.id, local, 'source', true)
    expect(f.personalPeers).toHaveBeenCalledTimes(1)
    expect((await f.post({ ...send, target: targetId('outside') })).status).toBe(403)
    expect((await f.post({ ...send, source: 'child' })).status).toBe(404)
    expect(f.ensureRunning).not.toHaveBeenCalled()
    f.choices.set(user.id, { ...defaults, crossProject: true })
    expect((await f.post({ ...send, target: targetId('outside') })).status).toBe(403)
    f.choices.set(user.id, { ...defaults, crossWorkspace: true })
    expect((await f.post({ ...send, target: targetId('outside') })).status).toBe(200)
    expect(f.messages[0]?.claims.scope).toEqual({ kind: 'personal' })
  })

  it('keeps eligible chats in other spaces discoverable when the current space fills the candidate page', async () => {
    const f = await setup()
    f.choices.set(user.id, { ...defaults, crossProject: true })
    f.data.push(...Array.from({ length: 50 }, (_, i) => f.row('extra' + i)))
    const remote = targetId('remote', other)
    const page = (await f.post(list)).body as { items: { id: string }[]; truncated: boolean }
    expect(page.truncated).toBe(true)
    expect(page.items).toHaveLength(50)
    expect(page.items.map(row => row.id)).toEqual([send.target, remote,
      ...Array.from({ length: 48 }, (_, i) => targetId('extra' + i))])
    f.overrides.set(other, { crossProject: false })
    const restricted = (await f.post(list)).body as { items: { id: string }[] }
    expect(restricted.items.map(row => row.id)).toEqual([send.target,
      ...Array.from({ length: 49 }, (_, i) => targetId('extra' + i))])
    expect(f.ensureRunning).not.toHaveBeenCalled()
    expect(f.messages).toEqual([])
  })

  it('separates other workspaces, other spaces and shared project conversations for discovery and delivery', async () => {
    const f = await setup()
    f.data.push(f.row('outside'))
    f.choices.set(9, { ...defaults, collaborators: true })
    const outside = targetId('outside'), shared = targetId('shared'), remote = targetId('remote', other)
    for (const [field, allowed] of [['crossWorkspace', outside], ['crossProject', remote], ['collaborators', shared]] as const) {
      f.choices.set(user.id, { ...defaults, [field]: true })
      const items = (await f.post(list)).body as { items: { id: string; outside?: string }[] }
      expect(items.items.map(item => item.id)).toEqual([send.target, allowed])
      expect(items.items[1]?.outside).toBe(field === 'collaborators' ? undefined : field === 'crossProject' ? 'space' : 'workspace')
      for (const target of [outside, shared, remote]) {
        expect((await f.post({ ...send, target })).status).toBe(target === allowed ? 200 : 403)
      }
    }
    expect(f.messages).toHaveLength(3)
  })

  it.each([true, false])('keeps other personal Runtimes private with every switch on (personal source %s)', async personal => {
    const f = await setup(personal, 'other-user')
    const all = { ...defaults, crossWorkspace: true, crossProject: true, collaborators: true }
    f.choices.set(user.id, all)
    f.choices.set(9, all)
    const target = targetId('remote', other)
    expect((await f.post({ ...list, query: target })).body).toMatchObject({ items: [] })
    expect(f.rows).not.toHaveBeenCalled()
    expect((await f.post({ ...send, target })).status).toBe(403)
    expect((await f.post({ action: 'wait', source: 'source', scopeId, target, requestId: 'private', timeoutMs: 0 })).status).toBe(403)
    expect(f.liveEndpoint).not.toHaveBeenCalled()
    expect(f.ensureRunning).not.toHaveBeenCalled()
  })

  it('lets a personal chat reach the same person’s project chat with only the other-spaces switch enabled', async () => {
    const f = await setup(true)
    f.choices.set(user.id, { ...defaults, crossProject: true })
    const target = targetId('remote', other)
    expect((await f.post({ ...list, query: target })).body).toMatchObject({ items: [{ id: target, outside: 'space' }] })
    expect((await f.post({ ...send, target })).status).toBe(200)
  })

  it('only lets the actor’s own project chat reach their personal space', async () => {
    const f = await setup(false, 'personal')
    const all = { ...defaults, crossWorkspace: true, crossProject: true, collaborators: true }
    f.choices.set(user.id, all)
    f.choices.set(9, all)
    const target = targetId('remote', other)
    expect((await f.post({ ...list, query: target })).body).toMatchObject({ items: [{ id: target, outside: 'space' }] })
    expect((await f.post({ ...send, target, source: 'shared' })).status).toBe(403)
    expect(f.ensureRunning).not.toHaveBeenCalled()
    expect((await f.post({ ...send, target })).status).toBe(200)
  })

  it.each(['ro', 'steward'] as const)('excludes a %s project before waking it even with all ranges enabled', async mode => {
    const f = await setup(true, mode)
    f.choices.set(user.id, { ...defaults, collaborators: true, crossProject: true, crossWorkspace: true })
    expect((await f.post(list)).body).toMatchObject({ items: [{ id: send.target }] })
    expect((await f.post({ ...send, target: targetId('remote', other) })).status).toBe(403)
    expect(f.ensureRunning).not.toHaveBeenCalled()
  })

  it('rechecks cross-project ownership and queues a stable intent behind active work without relaying the response body', async () => {
    const f = await setup()
    const settings = { ...defaults, collaborators: true, crossProject: true }
    f.choices.set(user.id, settings)
    f.choices.set(9, settings)
    const target = targetId('remote', other)
    expect((await f.post(list)).body).toMatchObject({ items: [{ id: send.target }, { id: targetId('shared') }, { id: target }] })
    expect((await f.post({ ...send, target: targetId('collaborator', other) })).status).toBe(403)
    expect((await f.post({ ...send, target, source: 'shared' })).status).toBe(403)
    expect(f.ensureRunning).not.toHaveBeenCalled()
    for (const requestId of ['intent-1', 'intent-1', 'intent-2']) {
      expect((await f.post({ ...send, target, requestId, scopeId }, null)).body).toEqual({ accepted: true, settings, round: { step: 1, limit: 3 } })
    }
    expect(f.ensureRunning).toHaveBeenCalledWith(expect.objectContaining({ id: 8, runtimeId: other }))
    const first = f.messages[0]!
    expect(first).toMatchObject({ url: '/api/admit/v1/session.prompt', origin: `http://127.0.0.1:${f.port}`,
      claims: { user: { id: user.id }, scope: { kind: 'project', projectId: 8, mode: 'rw' },
        runtime: { kind: 'project', id: 8, runtimeId: other, generation: 2 } },
      body: { method: 'session.prompt', type: 'client-request', rpcId: expect.stringMatching(/^thread-message-/u),
        payload: { mode: 'queue', durable: true, sessionId: 'remote', requestId: expect.stringMatching(/^thread-message-/u) } },
    })
    const [header, meta, label] = first.body.payload.content[0]!.text.split('\n')
    expect(header).toContain('【来自其他对话】协作请求')
    expect(JSON.parse(meta!)).toEqual({ type: 'NEW_TASK', source: targetId('source'), actor: user.id, step: 1, limit: 3, signature: expect.any(String) })
    expect(label).toBe('Payload:')
    expect(first.body.payload.content[1]).toEqual({ type: 'text', text: send.message.trim() })
    expect(f.messages[1]?.body.payload).toEqual(first.body.payload)
    expect(f.messages[2]?.body.payload.requestId).not.toEqual(first.body.payload.requestId)
    expect(f.operationRef.mock.calls.map(([, delta]) => delta)).toEqual([1, -1, 1, -1, 1, -1])
  })

  it('keeps the signed stop decision after a relaxation and reports the same budget at each end', async () => {
    const f = await setup()
    f.choices.set(user.id, { ...defaults, maxRounds: 1, allowExtension: false })
    expect((await f.post(send)).body).toMatchObject({ round: { step: 1, limit: 1, stopAtLimit: true } })
    f.choices.set(user.id, defaults)
    function route(index: number) {
      const { content, requestId } = f.messages[index]!.body.payload
      expect(content[0]!.text).toContain('本轮后剩余 0 轮')
      const { signature, step, limit, stopAtLimit } = JSON.parse(content[0]!.text.split('\n')[1]!)
      const bodyHash = createHash('sha256').update(content[1]!.text).digest('hex')
      return { requestId: requestId.slice(-64), delivery: { kind: 'reply', signature, step, bodyHash, limit, stopAtLimit } }
    }
    const answer = { ...send, source: 'mine', target: targetId('source'), ...route(0) }
    expect((await f.post({ ...answer, delivery: { ...answer.delivery, stopAtLimit: undefined } })).status).toBe(403)
    expect((await f.post(answer)).body).toMatchObject({ round: { step: 2, limit: 1, stopAtLimit: true } })
    expect(f.messages[1]!.body.payload.content[0]!.text).not.toContain('reply:')
    const followup = { ...send, ...route(1) }
    for (const patch of [{ review: true }, { approved: true }, { approved: true, stopAtLimit: undefined }]) {
      expect((await f.post({ ...followup, delivery: { ...followup.delivery, ...patch } })).status).toBe(403)
    }
    expect(f.messages).toHaveLength(2)
  })

  it('signs workspace changes only for the same owner on both sides of startup', async () => {
    const f = await setup()
    f.choices.set(user.id, { ...defaults, collaborators: true, crossProject: true })
    f.choices.set(9, { ...defaults, collaborators: true })
    const task = { ...send, delivery: { ...send.delivery, change: true } }
    const signed = () => f.messages.at(-1)!.body.payload.content[0]!.text.includes('\nWorkspace-Write: ')
    expect((await f.post({ ...task, delivery: { ...task.delivery, consult: true } })).status).toBe(400)
    for (const request of [send, { ...task, target: targetId('shared') }, { ...task, source: 'shared' }]) {
      expect((await f.post(request)).status).toBe(200)
      expect(signed()).toBe(false)
    }
    for (const target of [targetId('mine'), targetId('remote', other)]) {
      expect((await f.post({ ...task, target })).status).toBe(200)
      expect(signed()).toBe(true)
    }
    const start = f.ensureRunning.getMockImplementation()!
    f.ensureRunning.mockImplementationOnce(async runtime => {
      f.data.find(row => row.sessionId === 'mine')!.creatorUserId = 9
      return start(runtime)
    })
    expect((await f.post(task)).status).toBe(200)
    expect(signed()).toBe(false)
  })

  it('binds consultation replies to the branch while keeping both public addresses and the round budget', async () => {
    const f = await setup()
    const task = { ...send, delivery: { ...send.delivery, consult: true } }
    expect((await f.post(task)).status).toBe(200)
    function route(index: number) {
      const { content, requestId } = f.messages[index]!.body.payload
      const { signature, step, limit, consult } = JSON.parse(content[0]!.text.split('\n')[1]!) as {
        signature: string; step: number; limit: number; consult: string
      }
      const bodyHash = createHash('sha256').update(content[1]!.text).digest('hex')
      return { requestId: requestId.slice(-64), delivery: { kind: 'reply', signature, step, bodyHash, limit, consult } }
    }
    const answer = { ...send, source: 'mine', target: targetId('source'), ...route(0), message: 'Ready' }
    const branch = 'consult-' + answer.requestId
    expect(f.messages[0]!.body.payload).toMatchObject({ sessionId: branch, consultFrom: 'mine', mode: 'queue' })
    expect((await f.post({ ...send, target: targetId(branch) })).status).toBe(403)
    for (const patch of [{ consult: undefined }, { consult: 'a'.repeat(64) }, { promote: true }]) {
      expect((await f.post({ ...answer, delivery: { ...answer.delivery, ...patch } })).status).toBe(403)
    }
    expect((await f.post(answer)).status).toBe(200)
    expect(f.authorize).toHaveBeenLastCalledWith(f.subject, { sessionId: branch, scopeId, capability: 'execute' })
    expect(f.messages[1]!.body.payload.sessionId).toBe('source')
    const followup = { ...send, ...route(1), message: 'Which version?' }
    expect((await f.post(followup)).status).toBe(200)
    expect(f.messages[2]!.body.payload).toMatchObject({ sessionId: branch, consultFrom: 'mine' })
    expect(route(2).delivery).toMatchObject({ step: 3, limit: 3, consult: answer.requestId })
    expect((await f.post({ ...answer, ...route(2), message: 'v2' })).status).toBe(200)
    const update = route(3)
    const promoted = await f.post({ ...send, ...update, delivery: { ...update.delivery, promote: true }, message: 'Update the changelog' })
    expect(promoted.body).toMatchObject({ round: { step: 5, limit: 3 } })
    expect(f.messages[4]!.body.payload.sessionId).toBe('mine')
    expect(f.messages[4]!.body.payload).not.toHaveProperty('consultFrom')
    expect(f.messages.map(item => item.body.payload.content[0]!.text.includes('\nWorkspace-Write: ')))
      .toEqual([false, false, false, false, true])
  })

  it('binds a reply to the task actor, both endpoints and the exact message and rechecks access', async () => {
    const f = await setup()
    expect((await f.post(send)).status).toBe(200)
    const receipt = (index: number) => {
      const { content, requestId } = f.messages[index]!.body.payload
      const { signature, step, limit } = JSON.parse(content[0]!.text.split('\n')[1]!) as { signature: string; step: number; limit: number | string }
      const bodyHash = createHash('sha256').update(content[1]!.text).digest('hex')
      return { requestId: requestId.slice(-64), delivery: { kind: 'reply', signature, step, bodyHash, limit } }
    }
    const { requestId, delivery } = receipt(0)
    const answer = { ...send, source: 'mine', target: targetId('source'), message: 'Build passed', requestId, delivery, mode: 'steer' }
    for (const patch of [{ target: targetId('unrelated') }, { source: 'other' }, { requestId: 'altered' },
      { delivery: { ...delivery, approved: true } }, { delivery: { ...delivery, limit: 'unlimited' } },
      { delivery: { ...delivery, step: 3 } }, { delivery: { ...delivery, signature: 'wrong' } }, { delivery: { ...delivery, bodyHash: '0'.repeat(64) } }]) {
      expect((await f.post({ ...answer, ...patch })).status).toBe(403)
    }
    expect(f.ensureRunning).toHaveBeenCalledTimes(1)
    expect((await f.post(answer)).status).toBe(200)
    expect(f.messages[1]!.body.payload).toMatchObject({ sessionId: 'source', mode: 'steer',
      requestId: expect.stringMatching(/^thread-message-MESSAGE-/u) })
    const result = f.messages[1]!.body.payload
    expect(result.content[0]!.text).toContain('直接向用户汇报并结束')
    expect(result.content[0]!.text).toContain('reply:ask:' + result.requestId.slice(-16))
    expect(result.content[0]!.text).not.toContain('reply:' + result.requestId.slice(-16))
    expect((await f.post(answer)).status).toBe(200)
    expect(f.messages[2]!.body.payload).toEqual(f.messages[1]!.body.payload)
    const followup = { ...send, ...receipt(1), mode: 'steer', message: 'Run the tests too' }
    expect((await f.post({ ...followup, target: targetId('another') })).status).toBe(403)
    expect((await f.post(followup)).status).toBe(200)
    expect(receipt(3).delivery.step).toBe(3)
    expect(f.messages[3]!.body.payload.mode).toBe('queue')
    expect(f.messages[3]!.body.payload.content[0]!.text).toContain('reply:' + f.messages[3]!.body.payload.requestId.slice(-16))
    const report = { ...answer, ...receipt(3), message: 'Tests passed' }
    expect((await f.post(report)).status).toBe(200)
    expect(receipt(4).delivery.step).toBe(4)
    expect((await f.post({ ...followup, ...receipt(4) })).status).toBe(200)
    expect((await f.post({ ...answer, ...receipt(5) })).status).toBe(200)
    const exhausted = { ...followup, ...receipt(6) }
    expect(f.messages[6]!.body.payload.content[0]!.text).toContain('本轮后剩余 0 轮')
    expect((await f.post(exhausted)).status).toBe(403)
    expect((await f.post({ ...exhausted, delivery: { ...exhausted.delivery, limit: 'unlimited' } })).status).toBe(403)
    const review = { ...exhausted, delivery: { ...exhausted.delivery, review: true } }
    expect((await f.post(review)).body).toMatchObject({ review: true })
    expect((await f.post(review)).status).toBe(409)
    expect((await f.post({ ...exhausted, message: 'Different', delivery: { ...exhausted.delivery, approved: true } })).status).toBe(409)
    f.choices.set(user.id, { ...defaults, allowExtension: false })
    expect((await f.post(review)).status).toBe(403)
    expect((await f.post({ ...exhausted, delivery: { ...exhausted.delivery, approved: true } })).status).toBe(403)
    f.choices.set(user.id, defaults)
    expect(f.messages).toHaveLength(7)
    expect((await f.post({ ...exhausted, delivery: { ...exhausted.delivery, approved: true } })).status).toBe(200)
    expect(receipt(7).delivery).toMatchObject({ step: 7, limit: 'unlimited' })
    expect((await f.post({ ...answer, ...receipt(7) })).status).toBe(200)
    expect(receipt(8).delivery).toMatchObject({ step: 8, limit: 'unlimited' })
    expect(f.messages[8]!.body.payload.content[0]!.text).toContain('本次协作不限轮次')
    f.choices.set(user.id, { ...defaults, enabled: false })
    expect((await f.post({ ...followup, ...receipt(8) })).status).toBe(403)
    expect(f.messages).toHaveLength(9)
  })

  it('preserves both accepted and denied outcomes when releasing the runtime lease fails', async () => {
    const f = await setup()
    const failure = new Error('touch failed')
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => { report.mockRestore() })
    f.operationRef.mockImplementation(async (_, delta) => { if (delta < 0) throw failure })
    expect((await f.post(send)).status).toBe(200)
    f.auth.mockResolvedValueOnce(f.subject).mockResolvedValueOnce(null)
    expect((await f.post(send)).status).toBe(403)
    expect(f.messages).toHaveLength(1)
    expect(report).toHaveBeenCalledTimes(2)
    expect(report).toHaveBeenCalledWith(expect.stringContaining('lease release'), failure)
  })

  it('rechecks current authority and target after launch, and requires the matching durable receipt', async () => {
    const f = await setup()
    f.auth.mockResolvedValueOnce(f.subject).mockResolvedValueOnce(null)
    expect((await f.post(send)).status).toBe(403)
    f.isOpen.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect((await f.post(send)).status).toBe(404)
    f.ensureRunning.mockResolvedValueOnce({ runtimeId: other, generation: 1, port: f.port })
    expect((await f.post(send)).status).toBe(409)
    f.ensureRunning.mockImplementationOnce(async () => {
      f.choices.set(user.id, { ...defaults, enabled: false })
      return { runtimeId: local, generation: 1, port: f.port }
    })
    expect((await f.post(send)).status).toBe(403)
    expect(f.messages).toEqual([])
    f.choices.set(user.id, defaults)
    f.reply.mockImplementationOnce(request => ({ type: 'server-response', rpcId: request.rpcId + '-stale',
      result: { ok: true, value: { accepted: true, transcript: 'private' } } }))
    expect(await f.post(send)).toMatchObject({ status: 503, body: { error: 'thread-message-refused' } })
    expect(f.operationRef).toHaveBeenLastCalledWith(expect.anything(), -1, 1)
  })

  it('distinguishes refusals carried by HTTP 200 without exposing target error text', async () => {
    const f = await setup()
    for (const [code, status] of [['collaboration-forbidden', 403], ['session-not-found', 404], ['bad-request', 409],
      ['session-archived', 409], ['prompt-durability-unavailable', 503]] as const) {
      f.reply.mockImplementationOnce(request => ({ type: 'server-response', rpcId: request.rpcId,
        result: { ok: false, error: { code, message: 'private error text', details: {} } } }))
      expect(await f.post(send)).toMatchObject({ status, body: { error: 'thread-message-refused' } })
    }
  })

  it('rejects identity overrides, malformed coordinates and oversized values before dispatch', async () => {
    const f = await setup()
    for (const input of [{ ...list, actor: 5 }, { ...list, query: 'x'.repeat(1025) }, { ...send, message: '  ' },
      { ...send, delivery: { kind: 'task' } }, { ...send, delivery: { ...send.delivery, approved: true } },
      ...[0, 65, 'unlimited'].map(limit => ({ ...send, delivery: { kind: 'task', limit } })),
      { ...send, message: 'x'.repeat(8001) }, { ...send, target: send.target + '=' }, { ...send, requestId: 'i'.repeat(129) },
      { ...send, source: 'x'.repeat(257) }, { action: 'configure', settings: { enabled: false } }]) {
      expect((await f.post(input)).status).toBe(400)
    }
    expect(f.ensureRunning).not.toHaveBeenCalled()
    expect(f.configure).not.toHaveBeenCalled()
  })
})

describe('waiting on a submitted task', () => {
  const wait = { action: 'wait', scopeId, source: send.source, target: send.target, requestId: send.requestId, timeoutMs: 300 }
  const progress = { status: 'completed', cursor: '91-completed' }
  const reported = (body: Prompt) => ({ type: 'server-response', rpcId: body.rpcId, result: { ok: true,
    value: { state: 'accepted', progress, privateAnswer: 'never expose this' } } })

  it('uses the exact admission and a live endpoint, without a new launch or directory read', async () => {
    const f = await setup()
    expect((await f.post(send)).status).toBe(200)
    f.reply.mockImplementationOnce(reported)
    const result = await f.post({ ...wait, timeoutMs: 0, afterCursor: '12-running' })
    expect(result).toMatchObject({ status: 200, body: { settings: defaults, progress } })
    expect(JSON.stringify(result)).not.toContain('never expose')
    expect(f.messages[1]).toMatchObject({
      url: '/api/admit/v1/session.status', body: { method: 'session.promptStatus', payload: {
        sessionId: 'mine', requestId: f.messages[0]!.body.payload.requestId, watch: { timeoutMs: 0, afterCursor: '12-running' },
      } },
    })
    expect(f.rows).not.toHaveBeenCalled()
    expect(f.ensureRunning).toHaveBeenCalledOnce()
    expect(f.liveEndpoint).toHaveBeenCalledOnce()
    expect(f.operationRef.mock.calls.map(call => call[1])).toEqual([1, -1, 1, -1])
    f.liveEndpoint.mockResolvedValueOnce(null)
    expect(await f.post(wait)).toMatchObject({ status: 200, body: { settings: defaults } })
    expect(f.messages).toHaveLength(2)
  })

  it('refuses a concurrent reverse wait and releases the dependency after the first result', async () => {
    const f = await setup()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    f.reply.mockImplementationOnce(async (body) => {
      entered.resolve()
      await release.promise
      return reported(body)
    })
    const reverse = { ...wait, source: 'mine', target: targetId('source') }
    const first = f.post(wait)
    await entered.promise
    try {
      expect((await f.post(reverse)).status).toBe(409)
      expect((await f.post(wait)).status).toBe(409)
      expect(f.operationRef.mock.calls.map(call => call[1])).toEqual([1])
    } finally {
      release.resolve()
      expect((await first).status).toBe(200)
    }
    f.reply.mockImplementationOnce(reported)
    expect((await f.post(reverse)).status).toBe(200)
    expect(f.operationRef.mock.calls.reduce((sum, call) => sum + call[1], 0)).toBe(0)
  })

  it('removes the dependency when a Runtime cannot be retained', async () => {
    const f = await setup()
    f.operationRef.mockRejectedValueOnce(new Error('generation changed'))
    expect((await f.post(wait)).status).toBe(503)
    expect(f.messages).toHaveLength(0)
    f.reply.mockImplementationOnce(reported)
    expect((await f.post(wait)).status).toBe(200)
    expect(f.operationRef.mock.calls.map(call => call[1])).toEqual([1, 1, -1])
  })

  it('releases the in-flight Runtime and permits the next wait when the caller disconnects', async () => {
    const f = await setup()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    f.reply.mockImplementationOnce(async body => {
      entered.resolve()
      await release.promise
      return reported(body)
    })
    const controller = new AbortController()
    const call = fetch(`http://127.0.0.1:${f.port}` + path, {
      method: 'POST', signal: controller.signal, headers: { authorization: 'Bearer runtime' },
      body: JSON.stringify({ ...wait, timeoutMs: 120000 }),
    })
    try {
      await entered.promise
      controller.abort()
      await expect(call).rejects.toMatchObject({ name: 'AbortError' })
      await expect.poll(() => f.operationRef.mock.calls.map(call => call[1])).toEqual([1, -1])
      f.reply.mockImplementationOnce(reported)
      expect((await f.post(wait)).status).toBe(200)
      expect(f.operationRef.mock.calls.map(call => call[1])).toEqual([1, -1, 1, -1])
      expect(f.ensureRunning).not.toHaveBeenCalled()
      expect(f.rows).not.toHaveBeenCalled()
    } finally { release.resolve() }
  })

  it('rechecks access before returning progress and releases leases on invalid responses', async () => {
    const f = await setup()
    expect((await f.post({ ...wait, timeoutMs: 120001 })).status).toBe(400)
    expect((await f.post({ ...wait, target: targetId('source') })).status).toBe(409)
    expect((await f.post({ ...wait, target: targetId('reader') })).status).toBe(403)
    expect((await f.post(wait, f.sign())).status).toBe(403)
    expect((await f.post(wait)).status).toBe(503)
    f.reply.mockImplementationOnce((body) => {
      f.choices.set(user.id, { ...defaults, enabled: false })
      return reported(body)
    })
    expect((await f.post(wait)).status).toBe(403)
    expect(f.operationRef.mock.calls.map(call => call[1])).toEqual([1, -1, 1, -1])
    expect(f.ensureRunning).not.toHaveBeenCalled()
  })
})
