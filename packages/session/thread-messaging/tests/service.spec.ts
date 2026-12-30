import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GatewayRuntimeRequestInit } from '@deepseek-ai/dsh-gateway-runtime'
import type { SessionSummary } from '@deepseek-ai/dsh-host-apiproxy/api'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { SettingsProvider } from '@deepseek-ai/dsh-settings'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { readDelivery } from '../src/activity.ts'
import ThreadMessaging from '../src/index.ts'
import { COLLABORATION_PREFIX, type AgentRequest, type AgentResult, type ThreadMessageRequest } from '../src/protocol.ts'
import { chatRoute } from '../src/tool.ts'

vi.mock('../src/tool.ts', () => ({ chatRoute: vi.fn() }))

class LocalSettings extends SettingsProvider {
  get writable() { return true }
  protected async load() { return {} }
  protected async persist() {}
}

const defaults = { enabled: true, collaborators: false, crossWorkspace: false, crossProject: false, maxRounds: 3, allowExtension: true }
const source = SessionId('source')
const destination = SessionId('target')
const discover = { action: 'list' as const, source, query: '' }
const queued = { action: 'send' as const, mode: 'queue' as const, source, target: 'opaque', requestId: 'message-1', message: '  Test  ' }
const row = (sessionId: string, extra: Partial<SessionSummary> = {}): SessionSummary =>
  ({ sessionId: SessionId(sessionId), cwd: '/work', blank: false, running: false, updatedAt: 1, ...extra })

async function setup(mode: 'managed' | 'local' | 'unavailable' = 'local') {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const rows = [row(source), row(destination)]
  const archived: string[] = []
  const workspaces: Array<{ id: string; title: string; sessionIds: string[] }> = []
  const list = vi.fn(async () => ({ result: { ok: true, value: { items: rows } } }))
  type Prompt = { payload: { requestId: string; content: { type: 'text'; text: string }[] } }
  const prompt = vi.fn(async (_input: Prompt) => ({ result: { ok: true, value: { accepted: true } } }))
  const principal = { signal: new AbortController().signal }
  const gateway = vi.fn(async (_path: string, _options: GatewayRuntimeRequestInit) => Response.json({ settings: defaults }))
  const scope = { parentSessionId: source, scopeId: 'scope', unverifiedHistory: false }
  const capture = vi.fn(() => scope)
  await ctx.plugin(LocalSettings)
  const listCandidates = vi.fn(async (_agent: Agent, query: string, limit: number) => rows
    .map(item => ({ sessionId: item.sessionId, label: item.sessionId === destination ? 'Build' : item.sessionId }))
    .filter(item => item.label.toLowerCase().includes(query.toLowerCase()) || item.sessionId.includes(query))
    .slice(0, limit))
  ctx.provide('sessionReferenceResolver', { listCandidates } as object as Context['sessionReferenceResolver'])
  const metadata = vi.fn<() => { blank: boolean } | undefined>(() => ({ blank: false }))
  ctx.provide('sessionProjections', { stateOf: metadata, register: vi.fn() } as object as Context['sessionProjections'])
  ctx.provide('apiProxy', { sessions: { list, prompt } } as object as Context['apiProxy'])
  ctx.provide('workspaceRegistry', {
    list: () => workspaces,
    hasSession: (workspace: string, id: string) => workspaces.some(w => w.id === workspace && w.sessionIds.includes(id)),
    isArchived: (id: string) => archived.includes(id),
  } as object as Context['workspaceRegistry'])
  if (mode === 'managed') {
    ctx.provide('gatewayRuntime', { request: gateway, requireCurrent: () => principal } as object as Context['gatewayRuntime'])
    ctx.provide('executionAuthority', { capture } as object as Context['executionAuthority'])
  }
  if (mode === 'unavailable') ctx.provide('collaborationRequired', true)
  const fiber = ctx.plugin(ThreadMessaging, { maxRounds: 3, waitCheckMs: 10000 })
  await fiber
  const agent = { ctx, session: { id: source, header: {} } } as Agent
  const execute = vi.mocked(chatRoute).mock.calls.at(-1)![1]
  const run = (signal = new AbortController().signal) => execute(discover, agent, signal)
  const request = async (input: ThreadMessageRequest | AgentRequest): Promise<AgentResult> => 'source' in input
    ? await execute(input, agent, new AbortController().signal, input.action === 'send' ? { kind: 'task', limit: 3 } : undefined)
    : await ctx.threadMessages.request(input)
  const configure = (field: Exclude<keyof typeof defaults, 'maxRounds'>, value: boolean) => request({ action: 'configure', field, value })
  return { ctx, rows, archived, workspaces, request, configure, list, listCandidates, metadata,
    prompt, gateway, capture, scope, principal, run, execute, agent }
}

describe('local thread delivery', () => {
  it('refuses browser discovery and sender impersonation', async () => {
    const { ctx, list, listCandidates, request } = await setup()
    ctx.bail('subagent/chat-route')
    const wire = ctx.threadMessages.request.bind(ctx.threadMessages) as (request: unknown) => Promise<unknown>
    await expect(wire(discover)).rejects.toThrow('refused (calling agent mismatch)')
    await expect(wire(queued)).rejects.toThrow('refused (calling agent mismatch)')
    await expect(request({ ...discover, source: destination })).rejects.toThrow('refused (calling agent mismatch)')
    expect(listCandidates).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
  })

  it('does no startup work, limits results to writable peers and uses stable durable submission identities', async () => {
    const { request, rows, archived, prompt, list, listCandidates, agent } = await setup()
    expect(await request({ action: 'settings' })).toEqual({ settings: defaults })
    expect(list).not.toHaveBeenCalled()
    expect(listCandidates).not.toHaveBeenCalled()
    rows.push(row('blank', { blank: true }), row('child', { origin: 'subagent' }), row('old', { executionRestriction: 'recovery-read-only' }),
      row('project', { projectId: 3 }), row('archived'), row('ssh', { sshTarget: 1 }), row('another', { cwd: '/other' }))
    archived.push('archived')
    const { items } = await request(discover)
    const target = items![0]!.id
    expect(target).toBeTypeOf('string')
    expect(items).toEqual([{ id: target, title: 'Build', project: 'Local' }])
    expect(listCandidates).toHaveBeenCalledWith(agent, '', 51, expect.any(AbortSignal))
    for (const query of ['BUILD', target]) expect((await request({ ...discover, query })).items).toEqual(items)
    for (const query of ['missing', 'child']) expect((await request({ ...discover, query })).items).toEqual([])
    await expect(request({ ...queued, target: 'child' })).rejects.toThrow('refused')
    expect(prompt).not.toHaveBeenCalled()
    for (const requestId of ['first', 'first', 'second']) expect(await request({ ...queued, target, requestId })).toMatchObject({ accepted: true })
    const payloads = prompt.mock.calls.map(([input]) => input.payload)
    expect(payloads[0]!.requestId).toMatch(/^thread-message-/)
    expect(payloads[0]!.content[0]!.text).toContain(COLLABORATION_PREFIX)
    expect(payloads[0]).toMatchObject({ sessionId: destination, durable: true, mode: 'queue',
      content: [{ type: 'text' }, { type: 'text', text: 'Test' }] })
    expect(payloads[0]).toEqual(payloads[1])
    expect(payloads[1]!.requestId).not.toBe(payloads[2]!.requestId)
    prompt.mockResolvedValueOnce({ result: { ok: false, value: { accepted: false } } })
    await expect(request({ ...queued, target })).rejects.toThrow('refused')
    await expect(request(queued)).rejects.toThrow('refused')
    archived.push(destination)
    await expect(request({ ...queued, target })).rejects.toThrow('refused')
    expect(prompt).toHaveBeenCalledTimes(4)
  })

  it('addresses attached peers from projections without scanning unrelated histories and still honors current restrictions', async () => {
    const { ctx, rows, request, list, archived, workspaces, metadata, prompt } = await setup()
    const get = vi.fn((id: string) => ({ header: rows.find(entry => entry.sessionId === id) }))
    ctx.provide('sessions', { get } as object as Context['sessions'])
    const send = () => request({ ...queued, target: destination })
    expect((await request(discover)).items).toHaveLength(1)
    await send()
    expect(get.mock.calls.map(([id]) => id)).toEqual([source, destination, source, destination])
    archived.push(destination)
    await expect(send()).rejects.toThrow('refused')
    archived.pop()
    delete rows[0]!.cwd
    delete rows[1]!.cwd
    await expect(send()).rejects.toThrow('refused')
    workspaces.push({ id: 'one', title: 'One', sessionIds: [source, destination, 'unrelated'] },
      { id: 'two', title: 'Two', sessionIds: [destination] })
    await expect(send()).rejects.toThrow('refused')
    workspaces.pop()
    await send()
    ctx.provide('agentExecutionAdmission', { restriction: id => id === destination
      ? { code: 'recovery-read-only', message: 'read only' } : undefined })
    await expect(send()).rejects.toThrow('refused')
    expect(list).not.toHaveBeenCalled()
    expect(prompt).toHaveBeenCalledTimes(2)
    metadata.mockReturnValueOnce(undefined)
    await request(discover)
    expect(list).toHaveBeenCalledOnce()
    list.mockImplementationOnce(async () => {
      ctx.provide('collaborationRequired', true)
      return { result: { ok: true, value: { items: rows } } }
    })
    metadata.mockReturnValueOnce(undefined)
    await expect(send()).rejects.toThrow('refused')
  })

  it('uses a targeted header and nonblank projection for one cold peer and falls back on incomplete evidence', async () => {
    const { ctx, rows, request, list, execute, agent } = await setup()
    const get = (id: string) => id === source ? { header: rows[0] } : undefined
    const readHeader = vi.fn(async () => ({ id: destination, cwd: '/work', isSeeded: false }))
    const cachedSnapshot = vi.fn(() => ({ values: { sessionListMetadata: { blank: false } } }))
    ctx.provide('sessions', { get } as object as Context['sessions'])
    ctx.provide('sessionPersistence', { readHeader } as object as Context['sessionPersistence'])
    ctx.provide('sessionProjectionCache', { cachedSnapshot } as object as Context['sessionProjectionCache'])
    const input = { ...queued, target: destination }
    await request(input)
    expect(list).not.toHaveBeenCalled()
    expect(readHeader).toHaveBeenCalledWith(destination, expect.any(AbortSignal))
    cachedSnapshot.mockReturnValueOnce({ values: { sessionListMetadata: { blank: true } } })
    await request(input)
    readHeader.mockResolvedValueOnce({ id: destination, cwd: '/work', isSeeded: true })
    await request(input)
    expect(list).toHaveBeenCalledTimes(2)
    const controller = new AbortController()
    readHeader.mockImplementationOnce(async () => {
      controller.abort()
      return { id: destination, cwd: '/work', isSeeded: false }
    })
    await expect(execute(input, agent, controller.signal, { kind: 'task', limit: 3 })).rejects.toThrow()
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('accepts one stable return address and rejects forged receipts, changed tasks and a missing route', async () => {
    const { request, prompt, execute, agent } = await setup()
    const input = { ...queued, target: destination }
    const signal = new AbortController().signal
    await expect(execute(input, agent, signal)).rejects.toThrow('refused')
    await request(input)
    const payload = prompt.mock.lastCall![0].payload
    const requestId = payload.requestId.slice('thread-message-NEW_TASK-'.length)
    const { signature } = JSON.parse(payload.content[0]!.text.split('\n')[1]!) as { signature: string }
    const bodyHash = createHash('sha256').update('Test').digest('hex')
    const reply = { ...queued, source: destination, target: source, requestId, message: 'Done' }
    const route = { kind: 'reply' as const, signature, bodyHash, step: 1, limit: 3 }
    const peer = { session: { id: destination } } as Agent
    for (const patch of [{ limit: 4 }, { limit: 'unlimited' as const }, { step: 2 }, { signature: 'wrong' }, { bodyHash: '0'.repeat(64) }]) {
      await expect(execute(reply, peer, signal, { ...route, ...patch })).rejects.toThrow('refused')
    }
    await execute(reply, peer, signal, route)
    await execute(reply, peer, signal, route)
    expect(prompt).toHaveBeenCalledTimes(3)
    const sent = prompt.mock.calls.map(([item]) => item.payload)
    expect(sent[1]).toEqual(sent[2])
    expect(sent[1]!.requestId).toMatch(/^thread-message-MESSAGE-/u)
    expect(sent[1]).toMatchObject({ durable: true })
  })

  it('routes a consultation and its wait to the private branch and accepts only its bound reply before promotion', async () => {
    const { ctx, execute, agent, prompt, request } = await setup()
    await ctx.plugin(SessionStore)
    const signal = new AbortController().signal
    const task = { ...queued, target: destination }
    const sent = await execute(task, agent, signal, { kind: 'task', limit: 5, consult: true })
    const first = prompt.mock.calls[0]![0].payload
    const consult = first.requestId.slice(-64)
    const branchId = SessionId('consult-' + consult)
    expect(sent.round).toEqual({ step: 1, limit: 3, consult })
    expect(first).toMatchObject({ sessionId: branchId, consultFrom: destination, mode: 'queue', durable: true })
    expect(first.content[0]?.text).toContain('只读咨询。仅根据分支中的已有信息回答')
    const promptStatus = vi.fn(async () => ({ result: { ok: true, value: {} } }))
    Object.assign(ctx.apiProxy.sessions, { promptStatus })
    await request({ action: 'wait', source, target: destination, requestId: task.requestId, timeoutMs: 0, consult })
    expect(promptStatus).toHaveBeenCalledWith(expect.objectContaining({
      payload: { sessionId: branchId, requestId: first.requestId, watch: { timeoutMs: 0 } },
    }), expect.any(AbortSignal))

    const branch = { ...agent, id: branchId, session: ctx.sessions.create(branchId, { meta: { parentSession: destination } }) }
    const peer = { ...agent, id: destination, session: ctx.sessions.create(destination) }
    const replyTo = (actor: Agent) => {
      const { payload } = prompt.mock.lastCall![0]
      const delivery = readDelivery(payload.requestId, payload.content)
      if (typeof delivery === 'string') throw new Error(delivery)
      const { step, limit, signature, body, source: target } = delivery
      return {
        input: { ...queued, source: actor.session.id, target, requestId: payload.requestId.slice(-64) },
        route: { kind: 'reply' as const, step, limit, signature, bodyHash: createHash('sha256').update(body).digest('hex'), consult },
      }
    }
    const { input, route } = replyTo(branch)
    await expect(execute({ ...discover, source: branchId }, branch, signal)).rejects.toThrow('invalid consultation reply')
    await expect(execute(input, branch, signal, { ...route, consult: 'f'.repeat(64) })).rejects.toThrow('invalid consultation reply')
    await expect(execute(replyTo(peer).input, peer, signal, route)).rejects.toThrow('consultation branch required')
    expect(prompt).toHaveBeenCalledOnce()
    expect((await execute(input, branch, signal, route)).round).toEqual({ step: 2, limit: 3, consult })
    const report = prompt.mock.lastCall![0].payload
    expect(report).toMatchObject({ sessionId: source, mode: 'queue' })
    expect(readDelivery(report.requestId, report.content)).toMatchObject({ source: destination, type: 'MESSAGE', consult })
    const followup = replyTo(agent)
    expect((await execute(followup.input, agent, signal, { ...followup.route, promote: true })).round).toEqual({ step: 3, limit: 3 })
    const main = prompt.mock.lastCall![0].payload
    expect(main).toMatchObject({ sessionId: destination })
    expect(main).not.toHaveProperty('consultFrom')
    expect(main.content[0]?.text).not.toContain('只读咨询')
  })

  it('rechecks the active limits on signed requests, replies and approved follow-ups', async () => {
    const { request, configure, execute, agent, prompt } = await setup()
    const signal = new AbortController().signal
    const peer = { session: { id: destination } } as Agent
    const follow = (decision: { approved?: true; review?: true } = {}) => {
      const { payload } = prompt.mock.lastCall![0]
      const data = JSON.parse(payload.content[0]!.text.split('\n')[1]!) as {
        signature: string
        step: number
        limit: number | 'unlimited'
        stopAtLimit?: true
      }
      const { step, limit, signature, stopAtLimit } = data
      const actor = step % 2 === 1 ? peer : agent
      const target = actor === peer ? source : destination
      const bodyHash = createHash('sha256').update(payload.content[1]!.text).digest('hex')
      const requestId = payload.requestId.slice(-64)
      return execute({ ...queued, source: actor.session.id, target, requestId }, actor, signal,
        { kind: 'reply', signature, bodyHash, step, limit, ...stopAtLimit && { stopAtLimit }, ...decision })
    }
    const rounds = (value: number) => request({ action: 'configure', field: 'maxRounds', value })
    await request({ ...queued, target: destination })
    await expect(follow({ review: true })).rejects.toThrow('extension not allowed')
    await follow()
    await rounds(1)
    await expect(follow()).rejects.toThrow('round limit reached')
    await expect(follow({ review: true })).rejects.toThrow('extension not allowed')
    await request({ ...queued, target: destination, requestId: 'limited' })
    await follow()
    expect(await follow({ review: true })).toMatchObject({ review: true })
    expect((await follow({ approved: true })).round).toEqual({ step: 3, limit: 'unlimited' })
    await expect(follow({ review: true })).rejects.toThrow('extension not allowed')
    await configure('allowExtension', false)
    await expect(follow()).rejects.toThrow('round limit reached')
    await request({ ...queued, target: destination, requestId: 'stop' })
    await configure('allowExtension', true)
    expect((await follow()).round).toEqual({ step: 2, limit: 1, stopAtLimit: true })
    await expect(follow({ review: true })).rejects.toThrow('extension not allowed')
  })

  it('checks workspace identity and the latest saved switches after resolving the directory', async () => {
    const { request, configure, rows, workspaces, list, prompt } = await setup()
    workspaces.push({ id: 'release', title: 'Release', sessionIds: [source] }, { id: 'tests', title: 'Tests', sessionIds: [destination] })
    expect((await request(discover)).items).toEqual([])
    await expect(configure('crossProject', true)).rejects.toThrow('managed environment required')
    await expect(configure('collaborators', true)).rejects.toThrow('managed environment required')
    await configure('crossWorkspace', true)
    const item = (await request(discover)).items![0]!
    expect(item.project).toBe('Tests')
    expect(item.outside).toBe('workspace')
    list.mockImplementationOnce(async () => {
      await configure('enabled', false)
      return { result: { ok: true, value: { items: rows } } }
    })
    await expect(request({ ...queued, target: item.id })).rejects.toThrow('refused')
    expect((await request(discover)).items).toEqual([])
    await expect(request(queued)).rejects.toThrow('refused')
    expect(prompt).not.toHaveBeenCalled()
    expect(await configure('crossWorkspace', true)).toEqual({ settings: { ...defaults, enabled: false, crossWorkspace: true } })
    await configure('enabled', true)
    rows.push(...Array.from({ length: 60 }, (_, i) => row(String(i), { cwd: '' })))
    expect((await request(discover)).truncated).toBe(true)
    await expect(request({ ...discover, source: SessionId('missing') })).rejects.toThrow('refused')
    list.mockResolvedValueOnce({ result: { ok: false, value: { items: [] } } })
    await expect(request(discover)).rejects.toThrow('refused')
  })

  it('refuses malformed or cancelled requests before lookup and never falls back from managed authority', async () => {
    const { request, list, run } = await setup()
    for (const patch of [{ message: ' ' }, { message: 'a'.repeat(8001) }, { requestId: ' bad' }, { scopeId: 'forged' },
      { message: '\0' }, { source: 'a'.repeat(257) }, { requestId: '\0' }, { approved: true }, { delivery: { kind: 'task', limit: 'unlimited' } }]) {
      await expect(request({ ...queued, ...patch } as typeof queued)).rejects.toThrow()
    }
    await expect(request({ ...discover, query: '\0' })).rejects.toThrow()
    await expect(run(AbortSignal.abort())).rejects.toThrow()
    expect(list).not.toHaveBeenCalled()
    const unavailable = await setup('unavailable')
    await expect(unavailable.request(discover)).rejects.toThrow('refused')
    expect(unavailable.list).not.toHaveBeenCalled()
  })
})

describe('managed thread delivery', () => {
  it('asks for an exact partner label as the viewer and rejects extra reply fields', async () => {
    const { request, gateway, capture, principal } = await setup('managed')
    const read = { action: 'peerTitle' as const, sessionId: SessionId('mine'), peer: 'selector' }
    const reply = { settings: defaults, peerTitle: 'Build' }
    gateway.mockResolvedValueOnce(Response.json(reply))
    expect(await request(read)).toEqual(reply)
    expect(gateway).toHaveBeenCalledWith('/internal/runtime/thread-messages', expect.objectContaining({ principal, body: JSON.stringify(read) }))
    expect(capture).not.toHaveBeenCalled()
    gateway.mockResolvedValueOnce(Response.json({ ...reply, text: 'extra' }))
    await expect(request(read)).rejects.toThrow()
  })

  it('sends a workspace choice on the authenticated Runtime without changing the other spaces grant', async () => {
    const { request, gateway } = await setup('managed')
    const runtimeId = '00000000-0000-4000-8000-000000000001'
    const edit = { action: 'configure', field: 'crossWorkspace', value: true, scope: 'runtime', runtimeId } as ThreadMessageRequest
    const reply = { settings: { ...defaults, crossWorkspace: true },
      layers: { account: defaults, runtime: { crossWorkspace: true }, runtimeId, canManage: false } }
    gateway.mockResolvedValueOnce(Response.json(reply))
    expect(await request(edit)).toEqual(reply)
    expect(JSON.parse(gateway.mock.lastCall![1].body as string)).toEqual(edit)
  })

  it('binds browser requests to the signed caller and model calls only to the verified execution', async () => {
    const { request, gateway, scope, capture, principal, run, list } = await setup('managed')
    expect(await request({ action: 'settings' })).toEqual({ settings: defaults })
    expect(gateway).toHaveBeenCalledWith('/internal/runtime/thread-messages', expect.objectContaining({ principal, body: '{"action":"settings"}' }))
    expect(capture).not.toHaveBeenCalled()
    gateway.mockResolvedValueOnce(Response.json({ error: 'thread-message-refused' }, { status: 403 }))
    await expect(request({ action: 'settings' })).rejects.toThrow('gateway HTTP 403')
    gateway.mockResolvedValueOnce(Response.json({ settings: defaults, items: [] }))
    expect(await run()).toEqual({ settings: defaults, items: [] })
    expect(gateway.mock.lastCall![1].principal).toBe(false)
    expect(gateway.mock.lastCall![1].body).toBe(JSON.stringify({ ...discover, scopeId: 'scope' }))
    scope.unverifiedHistory = true
    await expect(run()).rejects.toThrow('execution scope unavailable or unverified')
    scope.unverifiedHistory = false
    scope.parentSessionId = destination
    await expect(run()).rejects.toThrow('refused')
    scope.parentSessionId = source
    const { execute } = await setup('managed')
    await expect(execute(discover, { session: { id: destination } } as Agent, new AbortController().signal)).rejects.toThrow('refused')
    expect(gateway).toHaveBeenCalledTimes(3)
    expect(list).not.toHaveBeenCalled()
  })

  it('never reports success for denied, oversized or incomplete delivery replies', async () => {
    const { request, gateway, prompt } = await setup('managed')
    gateway.mockResolvedValueOnce(Response.json({}, { status: 403 }))
    await expect(request(queued)).rejects.toThrow('gateway HTTP 403')
    gateway.mockResolvedValueOnce(Response.json({ settings: defaults }))
    await expect(request(queued)).rejects.toThrow()
    gateway.mockResolvedValueOnce(Response.json('x'.repeat(1024 * 1024)))
    await expect(request(queued)).rejects.toThrow()
    expect(prompt).not.toHaveBeenCalled()
  })
})

describe('live task observations', () => {
  const wait = { action: 'wait', source, target: destination, requestId: queued.requestId, timeoutMs: 1000 } as const
  const progress = { status: 'running', cursor: '1-running' }
  it('binds a wait to the original receipt without reading unrelated Sessions or issuing a second prompt', async () => {
    const { ctx, list, request, rows, prompt } = await setup()
    const promptStatus = vi.fn(async (_input: unknown, _signal: AbortSignal): Promise<{
      result: { ok: boolean; value: { progress: typeof progress | undefined } }
    }> => ({ result: { ok: true, value: { progress } } }))
    Object.assign(ctx.apiProxy.sessions, { promptStatus })
    expect(await request(wait)).toEqual({ settings: defaults })
    ctx.provide('sessions', { get: (id: string) => ({ header: rows.find(entry => entry.sessionId === id) }) } as object as Context['sessions'])
    const original = rows.shift()!
    await expect(request(wait)).rejects.toThrow('refused')
    rows.unshift(original)
    await request({ ...queued, target: destination })
    expect(await request(wait)).toEqual({ settings: defaults, progress })
    const sent = prompt.mock.calls[0]![0]
    expect(promptStatus.mock.calls[0]![0]).toMatchObject({
      payload: { sessionId: destination, requestId: sent.payload.requestId, watch: { timeoutMs: 1000 } },
    })
    promptStatus.mockResolvedValueOnce({ result: { ok: true, value: { progress: undefined } } })
    expect(await request({ ...wait, afterCursor: '0-queued' })).toEqual({ settings: defaults })
    promptStatus.mockResolvedValueOnce({ result: { ok: false, value: { progress } } })
    await expect(request(wait)).rejects.toThrow('refused')
    expect(list).not.toHaveBeenCalled()
    expect(prompt).toHaveBeenCalledOnce()
  })

  it('checks only the endpoints of eight simultaneous status reads without projecting the member list', async () => {
    const { ctx, rows, request, workspaces, list, listCandidates } = await setup()
    const targets = Array.from({ length: 8 }, (_, index) => SessionId('peer-' + String(index)))
    for (const id of targets) rows.push(row(id))
    const headers = new Map(rows.map(header => [header.sessionId, { header }]))
    ctx.provide('sessions', { get: (id: SessionId) => headers.get(id) } as object as Context['sessions'])
    const projectAll = vi.fn(() => [...headers.keys()])
    workspaces.push({ id: 'release', title: 'Release', get sessionIds() { return projectAll() } })
    const membership = vi.spyOn(ctx.workspaceRegistry, 'hasSession').mockImplementation((_workspace, id) => headers.has(id))
    const promptStatus = vi.fn(async () => ({ result: { ok: true, value: { progress } } }))
    Object.assign(ctx.apiProxy.sessions, { promptStatus })
    const snapshots = await Promise.all(targets.map(target => request({ ...wait, target, timeoutMs: 0 })))
    expect(snapshots.map(item => item.progress)).toEqual(targets.map(() => progress))
    expect(new Set(membership.mock.calls.map(([, id]) => id))).toEqual(new Set([source, ...targets]))
    expect(promptStatus).toHaveBeenCalledTimes(targets.length)
    expect(projectAll).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
    expect(listCandidates).not.toHaveBeenCalled()
  })

  it('cancels a local wait on account or workspace access changes', async () => {
    const { ctx, request, rows, configure, workspaces } = await setup()
    const original = { id: 'workspace', title: 'Source', sessionIds: [source, destination] }
    workspaces.push(original)
    ctx.provide('sessions', { get: (id: string) => ({ header: rows.find(entry => entry.sessionId === id) }) } as object as Context['sessions'])
    const placement = { kind: 'workspace' as const, workspaceId: 'workspace' as never }
    for (const event of ['archive', 'membership', 'delete', 'settings']) {
      workspaces.splice(0, workspaces.length, original)
      original.sessionIds = [source, destination]
      const ready = Promise.withResolvers<AbortSignal>()
      Object.assign(ctx.apiProxy.sessions, {
        promptStatus: (_input: unknown, signal: AbortSignal) => {
          ready.resolve(signal)
          return new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
            .then(() => ({ result: { ok: true, value: { progress } } }))
        },
      })
      const rejected = expect(request(wait)).rejects.toThrow()
      const signal = await ready.promise
      ctx.emit('workspace/catalog-changed', { kind: 'order' })
      ctx.emit('workspace/catalog-changed', { kind: 'unchanged' })
      ctx.emit('workspace/catalog-changed', { kind: 'workspace', workspaceId: 'other' as never })
      ctx.emit('workspace/catalog-changed', placement)
      ctx.emit('workspace/archive-changed', { revision: 1, archivedSessionIds: [] }, SessionId('unrelated'))
      expect(signal.aborted).toBe(false)
      if (event === 'archive') ctx.emit('workspace/archive-changed', { revision: 2, archivedSessionIds: [source] }, source)
      if (event === 'membership') {
        original.sessionIds.pop()
        ctx.emit('workspace/catalog-changed', placement)
      }
      if (event === 'delete') {
        workspaces.pop()
        ctx.emit('workspace/catalog-changed', { kind: 'order' })
      }
      if (event === 'settings') await configure('enabled', false)
      await rejected
      expect(signal.aborted).toBe(true)
    }
  })

  it('accepts only scoped, metadata-only responses from Gateway', async () => {
    const { gateway, request } = await setup('managed')
    gateway.mockResolvedValueOnce(Response.json({ settings: defaults, progress }))
    expect(await request(wait)).toEqual({ settings: defaults, progress })
    gateway.mockResolvedValueOnce(Response.json({ settings: defaults, progress: { ...progress, text: 'leak' } }))
    await expect(request(wait)).rejects.toThrow()
  })
})
