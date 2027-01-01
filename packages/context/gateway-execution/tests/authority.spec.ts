import { readFile } from 'node:fs/promises'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import type { ToolExecution, ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { GoalId, type GoalView } from '@deepseek-ai/dsh-goal'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import type { ConnectionHttpHandler } from '@deepseek-ai/dsh-client-connection'
import UserQuestions, { type ProjectDecisionId } from '@deepseek-ai/dsh-user-questions'
import type { GatewayRequestPrincipal, GatewayRuntimeRequestInit } from '@deepseek-ai/dsh-gateway-runtime'
import type { PluginSelectionId } from '@deepseek-ai/dsh-plugin-manager/types'
import type { ExecutionInputId, ExecutionQuestionId, ExecutionScopeId, ExecutionState } from '@deepseek-ai/dsh-execution-authority'
import { createUserMessage, MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { WebhookDeliveryId, WebhookRuleId, WebhookSourceId } from '@deepseek-ai/dsh-webhook'
import { TeamId, TeamMessageId } from '@deepseek-ai/dsh-experimental-agent-team'
import SessionStore, { Session, SessionId, SessionLogOffset, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { parseSessionHeader, parseSessionLog, prepareSessionSnapshotFixtureForComparison } from '@deepseek-ai/dsh-llm-replay'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { SessionObservation, SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import GatewayExecution, { type Config } from '../src/index.ts'
import GatewayResourceBudget from '@deepseek-ai/dsh-gateway-runtime/resource-budget'
import type { ResourceLease } from '@deepseek-ai/dsh-resource-budget'
import { executionScope, inputDigest } from '../src/input.ts'
import { mountMemory } from '../../../memory/memory/tests/harness.ts'

const A = '00000000-0000-4000-8000-000000000001' as ExecutionInputId
const B = '00000000-0000-4000-8000-000000000002' as ExecutionInputId
const state = (revision = '1', both = false): ExecutionState => ({
  revision, inputs: both ? [A, B] : [A], actors: both ? [{ userId: 1 }, { userId: 2 }] : [{ userId: 1 }],
  primaryActorUserId: both ? 2 : 1, unverifiedHistory: false,
})
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

type JobNotice = { type: 'settled'; job: { owner: SessionId } } | { type: 'output'; owner?: SessionId }

async function fixture(options: { kind?: 'user' | 'project'; config?: Config; watchCancel?: () => Promise<undefined>; modelTimings?: boolean; webhook?: boolean } = {}) {
  const ctx = new Context()
  const sessions = ctx.plugin(SessionStore)
  const projections = ctx.plugin(SessionProjectionRegistry)
  const agents = new Map<SessionId, Agent>()
  const owners = new Map<SessionId, Agent>()
  let initiator: Agent | undefined
  let preset = 'workspace-write'
  let sandboxMode = 'workspace-write'
  let webhookHandler: ConnectionHttpHandler | undefined
  ctx.provide('agents', { get: (id: SessionId) => agents.get(id), list: () => [...agents.values()],
    roots: () => [...agents.values()].filter(agent => !owners.has(agent.id)),
    isOwnedBy: (id: SessionId, owner: Agent) => owners.get(id) === owner, currentInitiator: () => initiator,
    create: async ({ setup }: { setup: (scope: Context) => Promise<void> }) => {
      await setup(ctx)
      return { agent, dispose: async () => {} }
    } } as never)
  const observeSession = vi.fn<SessionQueryEngine['observeSession']>()
  ctx.provide('sessionQuery', { observeSession } as never)
  ctx.provide('permissionPresets', { current: () => preset, resolve: () => ({}), set: () => {} } as never)
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: sandboxMode }) } as never)
  if (options.webhook === true) {
    ctx.provide('connection', { http: { handlePrefix(_path: string, handler: ConnectionHttpHandler) {
      webhookHandler = handler
      return async () => { webhookHandler = undefined }
    } } } as never)
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'fixture', model: 'fixture' }) } as never)
    ctx.provide('agentPresets', { resolve: async () => ({ id: 'standard' }),
      standingKeyFor: async () => ({}), mount: async () => ({}) } as never)
    ctx.provide('workspaceRegistry', { create: async () => ({
      path: '/workspace', attachSession: async () => {}, detachSession: async () => {},
    }) } as never)
    ctx.provide('sessionTitle', { rename: () => {} } as never)
  }
  let stream!: ReadableStreamDefaultController<Uint8Array>
  let current = state()
  let principal: GatewayRequestPrincipal | undefined
  let requestPrincipal: GatewayRequestPrincipal | undefined
  let authorize: (() => Promise<ExecutionState>) | undefined
  const requests: { path: string; body: Record<string, unknown> }[] = []
  const responses = new Map<string, (body: Record<string, unknown>, init?: GatewayRuntimeRequestInit) => Promise<Response>>()
  const watchCancel = options.watchCancel
  const ready = options.config?.verificationHosts ? { type: 'ready', verification: true } : { type: 'ready' }
  const request = vi.fn(async (path: string, options?: GatewayRuntimeRequestInit) => {
    if (new URL(path, 'http://gateway.test').pathname.endsWith('/watch')) {
      const respond = responses.get('/watch')
      if (respond !== undefined) return respond({}, options)
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        stream = controller
        controller.enqueue(new TextEncoder().encode(JSON.stringify(ready) + '\n'))
        options?.signal?.addEventListener('abort', () => { controller.error(options.signal?.reason) }, { once: true })
      }, ...watchCancel === undefined ? {} : { cancel: watchCancel } })
      return new Response(body)
    }
    const body = typeof options?.body === 'string' ? JSON.parse(options.body) as Record<string, unknown> : {}
    requests.push({ path, body })
    const respond = responses.get(path.slice(path.lastIndexOf('/')))
    if (respond !== undefined) return respond(body, options)
    if (path.endsWith('/register-session')) return new Response(null, { status: 204 })
    if (path.endsWith('/authorize') && authorize !== undefined) return Response.json(await authorize())
    return Response.json(current)
  })
  ctx.provide('gatewayRuntime', { identity: { kind: options.kind ?? 'user', id: 1 },
    modelTimings: options.modelTimings === true,
    interactive: () => principal, current: () => principal ?? requestPrincipal, request } as never)
  const fiber = ctx.plugin(GatewayExecution, options.config)
  cleanups.push(async () => { agents.clear(); await fiber.dispose(); await projections.dispose(); await sessions.dispose() })
  await fiber.await()
  const session = ctx.sessions.create(SessionId('parent'))
  const cancel = vi.fn()
  const agent = { id: session.id, session, ctx, status: 'running', inbox: { nextStep: [], nextTurn: [] }, cancel, whenIdle: () => Promise.resolve() } as unknown as Agent
  agents.set(agent.id, agent)
  await vi.waitFor(async () => { expect(await ctx.executionAuthority.authorize('execute', agent)).toEqual(current) })
  return { ctx, agent, agents, owners, requests, request, stream, responses, observeSession, fiber, cancel,
    async dispatchWebhook(permissionPreset = 'read-only') {
      if (webhookHandler === undefined) throw new Error('Webhook route not installed')
      const req = Object.assign(new IncomingMessage(new Socket()), { method: 'POST' })
      const res = new ServerResponse(req)
      const dispatch = webhookHandler(req, res)
      req.push(Buffer.from(JSON.stringify({
        ruleId: 'fixture', delivery: { kind: 'github', source: 'fixture', deliveryId: 'fixture', receivedAt: 1, event: {} },
        request: { workspacePath: '/workspace', title: 'Fixture', prompt: 'Fixture', agentPreset: 'standard', permissionPreset },
      })))
      req.push(null)
      await dispatch
      return res.statusCode
    },
    setPrincipal(value: GatewayRequestPrincipal | undefined) { principal = value },
    setRequestPrincipal(value: GatewayRequestPrincipal | undefined) { requestPrincipal = value },
    setState(value: ExecutionState) { current = value },
    setAuthorize(value: () => Promise<ExecutionState>) { authorize = value },
    setInitiator(value: Agent | undefined) { initiator = value },
    setMode(value: string, sandbox: string = value) { preset = value; sandboxMode = sandbox },
  }
}

function principal(): GatewayRequestPrincipal {
  return {
    assertion: 'verified-interactive',
    claims: {
      version: 1, issuer: 'harness-gateway', audience: 'dsh-runtime', organization: 'acme',
      user: { id: 1, username: 'admin', displayName: 'Admin', role: 'admin' }, scope: { kind: 'personal' },
      runtime: { kind: 'user', id: 1, generation: 1 }, issuedAt: Date.now(), expiresAt: Date.now() + 60_000, nonce: 'authority-test',
    },
  }
}

function dispatch(): GatewayRequestPrincipal {
  const caller = principal()
  return {
    assertion: 'verified-dispatch',
    claims: { ...caller.claims, purpose: 'webhook-dispatch', nonce: 'dispatch-test' },
  }
}

/** A running qualified scope proves that one watch update has finished its recheck. */
async function revocationWitness(f: Awaited<ReturnType<typeof fixture>>) {
  const session = f.ctx.sessions.create(SessionId('revocation-witness'))
  const cancel = vi.fn<Agent['cancel']>()
  const agent: Agent = { ...f.agent, id: session.id, session, cancel, status: 'running' }
  f.agents.set(agent.id, agent)
  await f.ctx.executionAuthority.authorize('memory', agent)
  return { cancel }
}

function webhookSource() {
  return {
    kind: 'webhook' as const, provider: 'github', source: WebhookSourceId('owner/repo'),
    deliveryId: WebhookDeliveryId('delivery-1'), ruleId: WebhookRuleId('rule-1'),
    form: 'notice' as const, summary: 'github webhook handled by rule-1',
  }
}

function observation(
  header: SessionHeader, events: readonly SessionEvent[] = [], inheritedEventCount = SessionLogOffset(0),
): SessionObservation {
  const result: SessionObservation = {
    source: 'prepared', header, events, inheritedEventCount,
    get data() {
      return Session.create(header.id, events, header, inheritedEventCount).snapshotData(SessionLogOffset(events.length))
    },
    cursor: events.length === 0 ? -1 : SessionSeq(events.length - 1),
    [Symbol.dispose]: vi.fn(), retain: () => result,
  }
  return result
}

describe('managed execution identity', () => {
  it('rechecks authority after reconnecting before stamping new work and releases cancelled callers', async () => {
    const f = await fixture({ config: { reconnectDelayMs: 1 } })
    const watch = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    f.responses.set('/watch', async (_body, init) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        watch.resolve(controller)
        init?.signal?.addEventListener('abort', () => { controller.error(init.signal?.reason) }, { once: true })
      },
    })))
    f.stream.error(new Error('lost authorization watch'))
    const reconnect = await watch.promise
    const signal = new AbortController()
    const input = createUserMessage({ content: [{ type: 'text', text: 'inventory' }], source: { kind: 'user' } })
    f.setPrincipal({ ...principal(), signal: signal.signal })
    const stopped = f.ctx.executionAuthority.stamp(f.agent.session, input)
    signal.abort()
    await expect(stopped).rejects.toThrow('unavailable')
    f.setPrincipal(principal())
    const stamp = f.ctx.executionAuthority.stamp(f.agent.session, input)
    await nextTurn()
    expect(f.requests.filter(row => row.path.endsWith('/input'))).toHaveLength(0)
    f.responses.set('/input', async () => Response.json({ inputId: A }))
    reconnect.enqueue(new TextEncoder().encode('{"type":"ready"}\n'))
    expect((await stamp).source).toMatchObject({ gatewayExecutionInput: A })
    expect(f.requests.filter(row => row.path.endsWith('/input'))).toHaveLength(1)
  })

  it.each([true, false])('adopts a prepared personal draft with combined input admission enabled=%s', async (combined) => {
    const f = await fixture(), caller = principal()
    const session = f.ctx.sessions.create(SessionId('prepared-draft'), { meta: { draft: true } })
    const agent = { ...f.agent, id: session.id, session }
    f.agents.set(agent.id, agent)
    const before = f.requests.length
    f.setPrincipal({ ...caller, claims: { ...caller.claims, personalDraft: 'prepare' } })
    await f.ctx.serial('agent/created', { agent, source: 'startup' })
    expect(f.requests.slice(before)).toEqual([])
    f.setPrincipal(combined ? { ...caller, claims: { ...caller.claims, personalDraft: 'admit-input' } } : caller)
    f.responses.set('/input', async () => Response.json({ inputId: A }))
    const message = createUserMessage({ content: [{ type: 'text', text: 'first input' }], source: { kind: 'user' } })
    expect((await f.ctx.executionAuthority.stamp(session, message)).source).toMatchObject({ gatewayExecutionInput: A })
    expect(f.requests.slice(before).map(row => row.path)).toEqual(combined
      ? ['/internal/runtime/execution/input']
      : ['/internal/runtime/execution/register-session', '/internal/runtime/execution/input'])
    expect(f.requests.at(-1)?.body.registerRoot).toBe(combined ? true : undefined)
    await f.ctx.executionAuthority.stamp(session, message)
    expect(f.requests.at(-1)?.body).not.toHaveProperty('registerRoot')
  })

  it('mounts desktop policy with live root routing and keeps a child lease until the whole root is idle', async () => {
    const f = await fixture({ config: { desktop: 'display-0', desktopPollMs: 60_000 } })
    const session = f.ctx.sessions.create(SessionId('desktop-child'))
    const child = { ...f.agent, id: session.id, session } as Agent
    const unrelatedSession = f.ctx.sessions.create(SessionId('unrelated'))
    f.agents.set(unrelatedSession.id, { ...f.agent, id: unrelatedSession.id, session: unrelatedSession })
    f.agents.set(child.id, child)
    f.owners.set(child.id, f.agent)
    f.responses.set('/acquire', async () => Response.json({ status: 'granted', grantId: 'grant', fencing: 1, grantTtlMs: 300_000 }))
    f.responses.set('/heartbeat', async () => Response.json({ status: 'held' }))
    f.responses.set('/release', async () => Response.json({ released: true }))
    await expect(f.ctx.computerUseAuthorization.run({ agent: child, signal: new AbortController().signal } as ToolExecution,
      async () => 'effect')).resolves.toBe('effect')
    expect(f.requests.find(row => row.path.endsWith('/desktop/acquire'))?.body)
      .toMatchObject({ sessionId: child.id, ownerSessionIds: [f.agent.id], desktop: 'display-0' })
    Object.assign(f.agent, { status: 'idle' })
    await f.ctx.serial('agent/status', { agent: f.agent, status: 'idle' } as never)
    expect(f.requests.some(row => row.path.endsWith('/desktop/release'))).toBe(false)
    Object.assign(child, { status: 'idle' })
    await f.ctx.serial('agent/status', { agent: child, status: 'idle' } as never)
    await vi.waitFor(() => {
      expect(f.requests.find(row => row.path.endsWith('/desktop/release'))?.body)
        .toEqual({ sessionId: f.agent.id, ownerSessionIds: [], desktop: 'display-0', grantId: 'grant' })
    })
    f.agents.delete(child.id)
    f.owners.delete(child.id)
    await f.ctx.serial('agent/disposed', { agent: child } as never)
  })

  it('waits for a participant to apply, announces the root and records its viewer', async () => {
    const f = await fixture({ config: { desktop: 'display-0', desktopPollMs: 60_000 } })
    const announced: SessionId[] = [], policy = f.ctx.computerUseAuthorization
    f.ctx.on('computer-use/activity', (id) => { announced.push(id) })
    const status = { rootSessionId: f.agent.id, nodeId: 'node', desktop: 'display-0', userId: 1, eligible: true, confirmed: true,
      occupancy: { available: true, inUse: false, heldByThisSession: false, queued: 0 }, idleTtlMs: 1_800_000 }
    let applied = false
    f.responses.set('/desktop-authorize', async () => applied ? Response.json(state())
      : Response.json({ error: 'desktop-application-required', message: 'apply first' }, { status: 403 }))
    f.responses.set('/desktop-confirmation', async () => Response.json(status))
    f.responses.set('/desktop-confirm', async () => { applied = true; return Response.json({ saved: true }) })
    f.responses.set('/acquire', async () => Response.json({ status: 'granted', grantId: 'grant', fencing: 1, grantTtlMs: 300_000 }))
    f.responses.set('/heartbeat', async () => Response.json({ status: 'held' }))
    f.responses.set('/view-start', async () => Response.json({ recorded: true }))
    const run = policy.run({ agent: f.agent, signal: new AbortController().signal } as ToolExecution, async () => 'result')
    await vi.waitFor(() => { expect(policy.activity?.(f.agent, 1)).toEqual({ phase: 'applying' }) })
    expect(policy.activity?.(f.agent, 2)).toBeUndefined()
    f.setPrincipal(principal())
    await policy.confirmation?.set(f.agent, status, true, new AbortController().signal)
    await expect(run).resolves.toBe('result')
    expect(policy.activity?.(f.agent, 2)).toEqual({ phase: 'held' })
    expect(announced).toEqual([f.agent.id, f.agent.id])
    expect(await policy.preview?.(f.agent, 1, new AbortController().signal, async () => 'frame')).toBe('frame')
    const started = f.request.mock.calls.find(([path]) => path.endsWith('/view-start'))?.[1]?.principal
    expect(typeof started === 'object' ? started.assertion : undefined).toBe('verified-interactive')
  })

  it.each(['held', 'released'] as const)('applies a withdrawn application to a running turn only while the desktop is %s', async (phase) => {
    const f = await fixture({ config: { desktop: 'display-0', desktopPollMs: 60_000, ...(phase === 'released' ? { desktopIdleMs: 1 } : {}) } })
    const witness = await revocationWitness(f)
    let refused = false
    f.responses.set('/desktop-authorize', async () => refused ? Response.json({ error: 'desktop-application-required' }, { status: 403 }) : Response.json(state()))
    f.responses.set('/acquire', async () => Response.json({ status: 'granted', grantId: 'grant', fencing: 1, grantTtlMs: 300_000 }))
    f.responses.set('/heartbeat', async () => Response.json({ status: 'held' }))
    f.responses.set('/release', async () => Response.json({ released: true }))
    await f.ctx.computerUseAuthorization.run({ agent: f.agent, signal: new AbortController().signal } as ToolExecution, async () => 'result')
    if (phase === 'released') await vi.waitFor(() => { expect(f.ctx.computerUseAuthorization.activity?.(f.agent, 1)).toBeUndefined() })
    refused = true
    f.setAuthorize(async () => { throw new Error('witness revoked') })
    f.responses.set('/authorize', async body => body.capability === 'memory' ? new Response(null, { status: 403 }) : Response.json(state()))
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    await vi.waitFor(() => { expect(witness.cancel).toHaveBeenCalled() })
    if (phase === 'held') await vi.waitFor(() => { expect(f.cancel).toHaveBeenCalledOnce() })
    else expect(f.cancel).not.toHaveBeenCalled()
  })

  it.each([['not json', 403], ['{"error":"execution-forbidden"}', 403], ['{"error":"desktop-application-required"}', 500]] as const)(
    'keeps the ordinary refusal for %s with status %s', async (body, status) => {
      const f = await fixture({ config: { desktop: 'display-0' } }), effect = vi.fn()
      f.responses.set('/desktop-authorize', async () => new Response(body, { status }))
      await expect(f.ctx.computerUseAuthorization.run({ agent: f.agent, signal: new AbortController().signal } as ToolExecution, effect))
        .rejects.toThrow('refused execution authorization')
      expect(effect).not.toHaveBeenCalled()
    })

  it.each([null, 'denied'])('refuses a rejected desktop coordinator response and cancels its admission (%s)', async (body) => {
    const f = await fixture({ config: { desktop: 'display-0' } })
    f.responses.set('/acquire', async () => new Response(body, { status: 403 }))
    f.responses.set('/cancel', async () => Response.json({ cancelled: true }))
    const effect = vi.fn()
    await expect(f.ctx.computerUseAuthorization.run({ agent: f.agent, signal: new AbortController().signal } as ToolExecution,
      effect)).rejects.toThrow('Desktop coordination failed (403)')
    expect(effect).not.toHaveBeenCalled()
    expect(f.requests.at(-1)?.path).toBe('/internal/runtime/desktop/cancel')
  })

  it('keeps desktop ownership while an idle root has a running job and reports cleanup failure', async () => {
    const f = await fixture({ config: { desktop: 'display-0', desktopPollMs: 60_000 } })
    const callbacks: Array<(event: JobNotice) => void> = []
    const job = { owner: f.agent.id, status: 'running' }
    f.ctx.provide('jobs', { list: () => [job], events: { subscribe: (_filter: unknown, callback: (event: JobNotice) => void) => {
      callbacks.push(callback); return () => {}
    } } } as never)
    await vi.waitFor(() => { expect(callbacks).toHaveLength(2) })
    f.responses.set('/acquire', async () => Response.json({ status: 'granted', grantId: 'grant', fencing: 1, grantTtlMs: 300_000 }))
    f.responses.set('/heartbeat', async () => Response.json({ status: 'held' }))
    f.responses.set('/release', async () => new Response(null, { status: 503 }))
    await f.ctx.computerUseAuthorization.run({ agent: f.agent, signal: new AbortController().signal } as ToolExecution, async () => 'result')
    Object.assign(f.agent, { status: 'idle' })
    await f.ctx.serial('agent/status', { agent: f.agent, status: 'idle' } as never)
    for (const callback of callbacks) callback({ type: 'output', owner: f.agent.id })
    expect(f.requests.some(row => row.path.endsWith('/release'))).toBe(false)
    for (const callback of callbacks) callback({ type: 'settled', job: { owner: f.agent.id } })
    await f.ctx.serial('agent/status', { agent: f.agent, status: 'idle' } as never)
    job.status = 'completed'
    for (const callback of callbacks) callback({ type: 'settled', job: { owner: f.agent.id } })
    await vi.waitFor(() => { expect(f.requests.some(row => row.path.endsWith('/release'))).toBe(true) })
  })

  it('handles qualification invalidation before a desktop confirmation has been requested', async () => {
    const f = await fixture()
    await f.ctx.executionAuthority.authorize('desktop', f.agent)
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    await vi.waitFor(() => { expect(f.requests.filter(row => row.path.endsWith('/authorize') && row.body.capability === 'desktop')).toHaveLength(2) })
    expect(f.cancel).not.toHaveBeenCalled()
  })

  it('posts the memory capability and cancels work when its re-check is revoked', async () => {
    const f = await fixture()
    await f.ctx.executionAuthority.authorize('memory', f.agent)
    expect(f.requests.filter(row => row.path.endsWith('/authorize') && row.body.capability === 'memory')).toHaveLength(1)
    f.responses.set('/authorize', async () => new Response(null, { status: 403 }))
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    await vi.waitFor(() => { expect(f.cancel).toHaveBeenCalledOnce() })
  })

  it.each(['authorize', 'relay'] as const)('cancels %s while shared registration remains available to another caller', async (operation) => {
    const f = await fixture()
    const session = f.ctx.sessions.create(SessionId('pending-registration'))
    const agent: Agent = { ...f.agent, id: session.id, session }
    f.agents.set(agent.id, agent)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let registrationSignal: GatewayRuntimeRequestInit['signal']
    f.responses.set('/register-session', async (_body, init) => {
      registrationSignal = init?.signal
      entered.resolve(undefined)
      await release.promise
      return new Response(null, { status: 204 })
    })
    const scope = f.ctx.executionAuthority.capture(f.agent)
    const lifetime = new AbortController()
    const cancellation = new Error('cancelled while registration waits')
    const invoke = (signal?: AbortSignal) => operation === 'authorize'
      ? f.ctx.executionAuthority.authorize('memory', agent, signal)
      : f.ctx.executionAuthority.relay(session, scope, MessageId('pending-relay'), signal)
    const cancelled = vi.fn()
    const first = invoke(lifetime.signal).then(value => ({ value }), (error: unknown) => { cancelled(error); return { error } })
    await entered.promise
    const second = invoke()
    try {
      lifetime.abort(cancellation)
      await vi.waitFor(() => { expect(cancelled).toHaveBeenCalledWith(cancellation) })
      expect(registrationSignal?.aborted).toBe(false)
      expect(f.requests.filter(row => row.path.endsWith('/register-session') && row.body.sessionId === session.id)).toHaveLength(1)
      release.resolve(undefined)
      await expect(second).resolves.toMatchObject({ inputs: [A] })
      expect(f.requests.filter(row => row.path.endsWith(operation === 'authorize' ? '/authorize' : '/relay')
        && row.body.sessionId === session.id)).toHaveLength(1)
    } finally {
      release.resolve(undefined)
      await Promise.allSettled([first, second])
    }
  })

  it.each(['authorization', 'message-entry'] as const)('cancels %s while inherited execution restoration waits', async (operation) => {
    const f = await fixture()
    const session = f.ctx.sessions.create(SessionId('pending-inheritance'))
    const agent: Agent = { ...f.agent, id: session.id, session }
    f.agents.set(agent.id, agent)
    f.ctx.executionAuthority.inherit(session, f.ctx.executionAuthority.capture(f.agent))
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const lifetime = new AbortController()
    const cancellation = new Error('cancelled while inheritance waits')
    let abortReason: unknown
    f.responses.set('/inherit', async (_body, init) => {
      entered.resolve(undefined)
      let onAbort!: () => void
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => { abortReason = init?.signal?.reason; reject(cancellation) }
        init?.signal?.addEventListener('abort', onAbort, { once: true })
      })
      try {
        await Promise.race([release.promise, aborted])
        return Response.json(state())
      } finally { init?.signal?.removeEventListener('abort', onAbort) }
    })
    const cancelled = vi.fn()
    const event = session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'cancel this turn' }] }), { surfaceOp: 'append' })
    const pending = operation === 'authorization'
      ? f.ctx.executionAuthority.authorize('memory', agent, lifetime.signal)
      : f.ctx.serial('agent/message-entered', { agent, event, turn: 1, step: 1, signal: lifetime.signal } as never)
    const outcome = pending
      .then(value => ({ value }), (error: unknown) => { cancelled(error); return { error } })
    try {
      await entered.promise
      lifetime.abort(cancellation)
      await vi.waitFor(() => { expect(cancelled).toHaveBeenCalledWith(cancellation) })
      expect(abortReason).toBe(cancellation)
      expect(f.requests.filter(row => row.path.endsWith('/authorize') && row.body.sessionId === session.id)).toHaveLength(0)
    } finally {
      release.resolve(undefined)
      await outcome
    }
  })

  it.each(['authorize', 'relay'] as const)('refuses an already cancelled %s without starting Session registration', async (operation) => {
    const f = await fixture()
    const session = f.ctx.sessions.create(SessionId('already-cancelled-registration'))
    const agent: Agent = { ...f.agent, id: session.id, session }
    f.agents.set(agent.id, agent)
    const lifetime = new AbortController()
    const cancellation = new Error('cancelled before registration')
    lifetime.abort(cancellation)
    const pending = operation === 'authorize'
      ? f.ctx.executionAuthority.authorize('memory', agent, lifetime.signal)
      : f.ctx.executionAuthority.relay(session, f.ctx.executionAuthority.capture(f.agent), MessageId('cancelled-relay'), lifetime.signal)
    await expect(pending).rejects.toBe(cancellation)
    expect(f.requests.filter(row => row.body.sessionId === session.id)).toHaveLength(0)
  })

  it.each(['user', 'project', 'disconnect', 'unrelated-user'] as const)(
    'checks an idle authorization response against a concurrent %s invalidation', async (reason) => {
      const f = await fixture({ kind: 'project' })
      Object.assign(f.agent, { status: 'idle' })
      await f.ctx.serial('agent/status', { agent: f.agent, status: 'idle' } as never)
      const entered = Promise.withResolvers<undefined>()
      const release = Promise.withResolvers<undefined>()
      let revoked = false
      f.responses.set('/authorize', async (body) => {
        if (body.sessionId === f.agent.id) {
          const checked = state()
          entered.resolve(undefined)
          await release.promise
          return Response.json(checked)
        }
        if (revoked && body.capability === 'memory') return new Response(null, { status: 403 })
        return Response.json({ ...state(), inputs: [B], actors: [{ userId: reason === 'unrelated-user' ? 99 : 1 }],
          primaryActorUserId: reason === 'unrelated-user' ? 99 : 1 })
      })
      const witness = await revocationWitness(f)
      const checking = f.ctx.executionAuthority.authorize('memory', f.agent)
      const outcome = checking.then(value => ({ value }), (error: unknown) => ({ error }))
      try {
        await entered.promise
        revoked = true
        if (reason === 'disconnect') {
          f.responses.set('/watch', async () => new Response(null, { status: 503 }))
          f.stream.error(new Error('fixture update stream disconnected'))
        } else {
          const subject = reason === 'project' ? { projectId: 1 } : { userId: reason === 'unrelated-user' ? 99 : 1 }
          f.stream.enqueue(new TextEncoder().encode(JSON.stringify({ type: 'invalidate', ...subject }) + '\n'))
        }
        await vi.waitFor(() => { expect(witness.cancel).toHaveBeenCalledOnce() })
        release.resolve(undefined)
        if (reason === 'unrelated-user') expect(await outcome).toEqual({ value: state() })
        else expect(await outcome).toMatchObject({ error: { code: 'execution/forbidden' } })
        expect(f.cancel).not.toHaveBeenCalled()
      } finally {
        release.resolve(undefined)
        await outcome
      }
    },
  )

  it.each([
    ['save', 'user'], ['delete', 'user'], ['save', 'project'], ['delete', 'project'],
    ['save', 'disconnect'], ['delete', 'disconnect'], ['save', 'unrelated-user'], ['delete', 'unrelated-user'],
  ] as const)('rechecks an idle memory %s after %s revocation while its marker waits', async (operation, reason) => {
    const f = await fixture({ kind: 'project' })
    Object.assign(f.agent, { status: 'idle' })
    await f.ctx.serial('agent/status', { agent: f.agent, status: 'idle' } as never)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    let block = false
    let revoked = false
    f.responses.set('/authorize', async (body) => {
      const witness = body.sessionId === 'revocation-witness'
      if (revoked && body.capability === 'memory' && (witness || reason !== 'unrelated-user')) {
        return new Response(null, { status: 403 })
      }
      return Response.json(witness
        ? { ...state(), inputs: [B], actors: [{ userId: reason === 'unrelated-user' ? 99 : 1 }],
          primaryActorUserId: reason === 'unrelated-user' ? 99 : 1 }
        : state())
    })
    const witness = await revocationWitness(f)
    const memory = await mountMemory(f.ctx, {
      config: { space: 'project' },
      beforeOpen: (backend) => {
        const open = backend.kv.open.bind(backend.kv)
        backend.kv.open = async (descriptor) => {
          const unit = await open(descriptor)
          const put = unit.putRecord.bind(unit)
          unit.putRecord = async (table, key, value) => {
            if (block && table === 'cursors') { entered.resolve(undefined); await release.promise }
            await put(table, key, value)
          }
          return unit
        }
      },
    })
    const scope = { kind: 'project' as const }
    const input = { scope, key: 'retained', kind: 'guidance' as const, summary: 'shared fact', content: 'original body' }
    if (operation === 'delete') await memory.service.memberSave(input)
    const changed = vi.fn()
    f.ctx.on('memory/changed', changed)
    block = true
    const controller = new AbortController()
    const writer = { kind: 'agent' as const, agent: f.agent, signal: controller.signal }
    const mutation = operation === 'save' ? memory.service.save(input, writer) : memory.service.delete({ scope, key: input.key }, writer)
    const outcome = mutation.then(value => ({ value }), (error: unknown) => ({ error }))
    try {
      await entered.promise
      revoked = true
      if (reason === 'disconnect') {
        f.responses.set('/watch', async () => new Response(null, { status: 503 }))
        f.stream.error(new Error('fixture update stream disconnected'))
      } else {
        const subject = reason === 'project' ? { projectId: 1 } : { userId: reason === 'unrelated-user' ? 99 : 1 }
        f.stream.enqueue(new TextEncoder().encode(JSON.stringify({ type: 'invalidate', ...subject }) + '\n'))
      }
      await vi.waitFor(() => { expect(witness.cancel).toHaveBeenCalledOnce() })
      expect(controller.signal.aborted).toBe(false)
      release.resolve(undefined)
      if (reason === 'unrelated-user') {
        expect(await outcome).toMatchObject({ value: { ok: true } })
        expect((await memory.service.read(scope, input.key))?.content).toBe(operation === 'save' ? input.content : undefined)
      } else {
        expect(await outcome).toMatchObject({ error: { code: 'execution/forbidden' } })
        expect((await memory.service.read(scope, input.key))?.content).toBe(operation === 'save' ? undefined : input.content)
        expect(changed).not.toHaveBeenCalled()
      }
      expect(f.cancel).not.toHaveBeenCalled()
    } finally {
      release.resolve(undefined)
      await outcome
      await f.fiber.dispose()
      await f.ctx.fiber.dispose()
    }
  })

  it('checks desktop qualification and consent in one fresh request per authorization', async () => {
    const f = await fixture(), authority = f.ctx.executionAuthority as GatewayExecution
    const authorize = () => authority.authorizeDesktop(f.agent, 'display-0', new AbortController().signal)
    const before = f.requests.length

    await expect(authorize()).resolves.toEqual(state())
    f.responses.set('/desktop-authorize', async () => new Response(null, { status: 403 }))
    await expect(authorize()).rejects.toThrow('Gateway refused')

    expect(f.requests.slice(before).map(request => request.path)).toEqual([
      '/internal/runtime/execution/desktop-authorize',
      '/internal/runtime/execution/desktop-authorize',
    ])
  })

  it('discards a desktop consent result overtaken by an access invalidation', async () => {
    const f = await fixture(), authority = f.ctx.executionAuthority as GatewayExecution
    const started = Promise.withResolvers<undefined>()
    const response = Promise.withResolvers<Response>()
    f.responses.set('/desktop-authorize', () => { started.resolve(undefined); return response.promise })
    const pending = authority.authorizeDesktop(f.agent, 'display-0', new AbortController().signal)
    const outcome = pending.then(value => ({ value }), (error: unknown) => ({ error }))
    try {
      await started.promise
      f.responses.set('/authorize', async () => new Response(null, { status: 403 }))
      f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
      await vi.waitFor(() => { expect(f.cancel).toHaveBeenCalledOnce() })
      response.resolve(Response.json(state()))
      expect(await outcome).toMatchObject({ error: { code: 'execution/forbidden' } })
    } finally {
      response.resolve(Response.json(state()))
      await outcome
    }
  })

  it('sends legacy unverified history for durable restriction before refusing desktop consent', async () => {
    const f = await fixture(), authority = f.ctx.executionAuthority as GatewayExecution
    const previous = authority.capture(f.agent)
    expect(previous.scopeId).toBeUndefined()
    f.responses.set('/authorize', async () => new Response(null, { status: 403 }))
    const before = f.requests.length

    await expect(authority.runCaptured(f.agent, { ...previous, unverifiedHistory: true },
      () => authority.authorizeDesktop(f.agent, 'display-0', new AbortController().signal)))
      .rejects.toThrow('Gateway refused')
    expect(f.requests.slice(before)).toEqual([{ path: '/internal/runtime/execution/authorize',
      body: { sessionId: f.agent.id, capability: 'desktop', unverifiedHistory: true } }])
  })

  it('rechecks desktop confirmation on access invalidation even while qualification remains valid', async () => {
    const f = await fixture(), authority = f.ctx.executionAuthority as GatewayExecution
    await authority.authorizeDesktop(f.agent, 'display-0', new AbortController().signal)
    f.responses.set('/desktop-authorize', async () => new Response(null, { status: 403 }))
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    await vi.waitFor(() => { expect(f.cancel).toHaveBeenCalledOnce() })
  })

  it('rechecks desktop consent when a newly admitted legacy participant is invalidated', async () => {
    const f = await fixture(), authority = f.ctx.executionAuthority as GatewayExecution
    const signal = new AbortController().signal
    await authority.authorizeDesktop(f.agent, 'display-0', signal)
    const expanded = state('2', true)
    f.setState(expanded)
    await expect(authority.authorizeDesktop(f.agent, 'display-0', signal)).resolves.toEqual(expanded)
    f.responses.set('/desktop-authorize', async () => new Response(null, { status: 403 }))

    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":2}\n'))
    await vi.waitFor(() => { expect(f.cancel).toHaveBeenCalledOnce() })
  })

  it('uses live owners for root-shared desktop confirmation and ignores historical parentage', async () => {
    const f = await fixture()
    const session = f.ctx.sessions.create(SessionId('desktop-child'), { meta: { parentSession: f.agent.id } })
    const child = { ...f.agent, id: session.id, session } as Agent
    f.agents.set(child.id, child)
    const authority = f.ctx.executionAuthority as GatewayExecution
    const signal = new AbortController().signal
    await authority.authorizeDesktop(child, 'display-0', signal)
    expect(f.requests.at(-1)?.body).toEqual({ sessionId: child.id, desktop: 'display-0', ownerSessionIds: [] })
    f.owners.set(child.id, f.agent)
    await authority.authorizeDesktop(child, 'display-0', signal)
    expect(f.requests.at(-1)?.body).toEqual({ sessionId: child.id, desktop: 'display-0', ownerSessionIds: [f.agent.id] })
    f.responses.set('/desktop-authorize', async () => { f.owners.delete(child.id); return Response.json(state()) })
    await expect(authority.authorizeDesktop(child, 'display-0', signal)).rejects.toThrow(/ownership changed/)
  })

  it('refuses incomplete or cyclic live desktop ownership instead of consulting stored lineage', async () => {
    const f = await fixture(), authority = f.ctx.executionAuthority as GatewayExecution
    const missing = { ...f.agent, id: SessionId('missing') } as Agent
    f.owners.set(f.agent.id, missing)
    await expect(authority.authorizeDesktop(f.agent, 'display-0', new AbortController().signal)).rejects.toThrow(/ownership chain/)
    f.agents.set(missing.id, missing)
    f.owners.set(missing.id, f.agent)
    await expect(authority.authorizeDesktop(f.agent, 'display-0', new AbortController().signal)).rejects.toThrow(/ownership chain/)
  })

  it('rejects a desktop confirmation response after the caller cancels or detaches', async () => {
    const f = await fixture(), authority = f.ctx.executionAuthority as GatewayExecution
    const controller = new AbortController()
    f.responses.set('/desktop-authorize', async () => { controller.abort(new Error('cancelled')); return Response.json(state()) })
    await expect(authority.authorizeDesktop(f.agent, 'display-0', controller.signal)).rejects.toThrow()
    f.responses.set('/desktop-authorize', async () => { f.agents.delete(f.agent.id); return Response.json(state()) })
    await expect(authority.authorizeDesktop(f.agent, 'display-0', new AbortController().signal)).rejects.toThrow(/ownership changed/)
  })

  it('binds user terminal and SSH authorization to the live authorization watch', async () => {
    const f = await fixture()
    await expect(f.ctx.get('userTerminalAuthorization')!.authorize(f.agent.session.id, new AbortController().signal))
      .rejects.toMatchObject({ code: 'terminal/forbidden' })
    await expect(f.ctx.get('sshAuthorization')!.resolve(1, new AbortController().signal))
      .rejects.toMatchObject({ code: 'ssh/forbidden' })
  })

  it('reports terminal revocation drain failures during invalidation cleanup', async () => {
    const f = await fixture()
    const drainRevoked = vi.fn().mockRejectedValueOnce(new Error('drain failed')).mockResolvedValue(undefined)
    f.ctx.provide('terminalController', { drainRevoked } as never)
    const loggerError = vi.spyOn(f.ctx.logger, 'error')
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    await vi.waitFor(() => {
      expect(loggerError).toHaveBeenCalledWith('Revoked user terminal cleanup failed', expect.any(Error))
    })
  })

  it('resolves a removed live desktop owner to the caller while settling', async () => {
    const f = await fixture({ config: { desktop: 'display-0', desktopPollMs: 60_000 } })
    const childSession = f.ctx.sessions.create(SessionId('desktop-orphaned'))
    const child = { ...f.agent, id: childSession.id, session: childSession } as Agent
    const phantom = { ...f.agent, id: SessionId('phantom-root'), session: childSession } as Agent
    f.agents.set(child.id, child)
    f.agents.set(SessionId('phantom-key'), phantom)
    f.owners.set(child.id, phantom)
    Object.assign(f.agent, { status: 'idle' })
    f.responses.set('/acquire', async () => Response.json({ status: 'granted', grantId: 'grant', fencing: 1, grantTtlMs: 300_000 }))
    f.responses.set('/heartbeat', async () => Response.json({ status: 'held' }))
    f.responses.set('/release', async () => Response.json({ released: true }))
    await expect(f.ctx.computerUseAuthorization.run({ agent: f.agent, signal: new AbortController().signal } as ToolExecution,
      async () => 'effect')).resolves.toBe('effect')
    expect(f.requests.some(row => row.path.endsWith('/desktop/release'))).toBe(true)
  })

  it('applies its own desktop interval defaults when constructed outside schema resolution', async () => {
    const ctx = new Context()
    const projections = ctx.plugin(SessionProjectionRegistry)
    ctx.provide('gatewayRuntime', { identity: { kind: 'user', id: 1, generation: 1 },
      interactive: () => undefined, current: () => undefined,
      request: vi.fn(async () => new Response(null, { status: 503 })) } as never)
    ctx.provide('agents', { get: () => undefined, list: () => [], roots: () => [],
      isOwnedBy: () => false, currentInitiator: () => undefined } as never)
    ctx.provide('sessionQuery', { observeSession: vi.fn() } as never)
    ctx.provide('permissionPresets', { current: () => 'workspace-write' } as never)
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) } as never)
    await projections
    const service = new GatewayExecution(ctx, { desktop: 'display-0' })
    expect(service).toBeInstanceOf(GatewayExecution)
    expect(ctx.get('computerUseAuthorization')).toBeDefined()
    await ctx.fiber.dispose()
    await projections.dispose()
  })

  it('offers Full access only to a live administrator and removes the policy on unload', async () => {
    const f = await fixture()
    const policy = f.ctx.get('permissionPresetAuthorization')!
    expect(policy.canSelect('workspace-write')).toBe(true)
    expect(policy.canSelect('danger-full-access')).toBe(false)
    const principal = { claims: { user: { role: 'user' } } } as GatewayRequestPrincipal
    f.setPrincipal(principal)
    expect(policy.canSelect('danger-full-access')).toBe(false)
    f.setPrincipal({ ...principal, claims: { ...principal.claims, user: { ...principal.claims.user, role: 'admin' } } })
    expect(policy.canSelect('danger-full-access')).toBe(true)
    f.setPrincipal(undefined)
    expect(policy.canSelect('danger-full-access')).toBe(false)
    await cleanups.pop()!()
    expect(f.ctx.get('permissionPresetAuthorization')).toBeUndefined()
    expect(f.ctx.get('pluginManagementAuthorization')).toBeUndefined()
  })

  it('rejects a delayed authorization after another participant enters', async () => {
    const f = await fixture()
    const entered = Promise.withResolvers<undefined>()
    const reply = Promise.withResolvers<ExecutionState>()
    f.setAuthorize(() => { entered.resolve(undefined); return reply.promise })
    const pending = f.ctx.executionAuthority.authorize('plugin-management', f.agent)
    const rejected = expect(pending).rejects.toThrow(/changed while/)
    await entered.promise
    f.agent.session.append('gateway/execution', { kind: 'accepted', state: state('2', true) })
    reply.resolve(state())
    await rejected
    expect(f.ctx.executionAuthority.capture(f.agent).inputs).toEqual([A, B])
  })

  it('rejects a response from a disconnected authorization stream and cancels active work', async () => {
    const f = await fixture()
    const entered = Promise.withResolvers<undefined>()
    const reply = Promise.withResolvers<ExecutionState>()
    f.setAuthorize(() => { entered.resolve(undefined); return reply.promise })
    const pending = f.ctx.executionAuthority.authorize('plugin-management', f.agent)
    const rejected = expect(pending).rejects.toThrow(/changed while/)
    await entered.promise
    f.stream.close()
    await vi.waitFor(() => { expect(f.cancel).toHaveBeenCalledOnce() })
    reply.resolve(state())
    await rejected
  })

  it('does not reuse a seeded parent revision as the child authority revision', async () => {
    const f = await fixture()
    f.agent.session.append('gateway/execution', { kind: 'accepted', state: state('99', true) })
    const scope = f.ctx.executionAuthority.capture(f.agent)
    const seed = Array.from({ length: f.agent.session.seq }, (_, seq) => f.agent.session.eventAt(seq as never)!)
    const childSession = f.ctx.sessions.create(SessionId('child'), {
      seed, meta: { parentSession: f.agent.id, isSeeded: true }, inheritedEventCount: SessionLogOffset(seed.length),
    })
    f.ctx.executionAuthority.inherit(childSession, scope)
    const child = { ...f.agent, id: childSession.id, session: childSession } as Agent
    f.agents.set(child.id, child)
    f.setState(state('1', true))
    await expect(f.ctx.executionAuthority.authorize('execute', child)).resolves.toMatchObject({ revision: '1' })
    expect(f.ctx.executionAuthority.capture(child).inputs).toEqual([A, B])
  })

  it('marks unsigned later human input unknown even in a delegated child', async () => {
    const f = await fixture()
    f.ctx.executionAuthority.inherit(f.agent.session, f.ctx.executionAuthority.capture(f.agent))
    const message = createUserMessage({ content: [{ type: 'text', text: 'unverified editor' }], source: { kind: 'user' } })
    const event = f.agent.session.append('user/message', message, { surfaceOp: 'append' })
    await f.ctx.serial('agent/message-entered', { agent: f.agent, event, signal: new AbortController().signal } as never)
    await expect(f.ctx.executionAuthority.authorize('plugin-management', f.agent)).rejects.toThrow(/without verified human identity/)
  })

  it('verifies transformed human input against its original content digest', async () => {
    const f = await fixture()
    const message = createUserMessage({ content: [{ type: 'text', text: '@parent help' }],
      source: { kind: 'user', gatewayExecutionInput: A } })
    await f.ctx.waterfall('agent/pre-step', { agent: f.agent, messages: [message] } as never, async () => ({ kind: 'enter', messages: [message] }))
    const event = f.agent.session.append('user/message', { ...message, content: [{ type: 'text', text: 'help' }] }, { surfaceOp: 'append' })
    await f.ctx.serial('agent/message-entered', { agent: f.agent, event, signal: new AbortController().signal } as never)
    expect(f.requests.find(row => row.path.endsWith('/enter'))?.body).toMatchObject({ inputId: A, contentHash: inputDigest(message.content) })
  })

  it('checks current execution permission for the first model request in an entered input scope', async () => {
    const f = await fixture()
    const scopeId = String(A) as ExecutionScopeId
    f.setState({ ...state(), scopeId })
    const signal = new AbortController().signal
    const message = createUserMessage({ content: [{ type: 'text', text: 'Run the task' }],
      source: { kind: 'user', gatewayExecutionInput: A } })
    await f.ctx.waterfall('agent/pre-step', { agent: f.agent, messages: [message] } as never, async () => ({ kind: 'enter', messages: [message] }))
    const event = f.agent.session.append('user/message', message, { surfaceOp: 'append' })
    await f.ctx.serial('agent/message-entered', { agent: f.agent, event, turn: 1, step: 1, signal })
    f.responses.set('/authorize', async () => new Response(null, { status: 403 }))
    const request = vi.fn()
    await expect(f.ctx.waterfall('agent/request', { agent: f.agent, turn: 1, step: 1, signal } as never, request))
      .rejects.toMatchObject({ code: 'execution/forbidden' })
    expect(request).not.toHaveBeenCalled()
  })

  it.each(['guest', 'user'] as const)('attributes a project message to the verified %s share participant', async (audience) => {
    const f = await fixture()
    const base = principal()
    const scope = { kind: 'project' as const, projectId: 9, projectName: 'Shared project', mode: 'rw' as const }
    const share = { shareId: 'published', sessionId: f.agent.session.id, mode: 'rw' as const,
      expiresAt: Date.now() + 60_000, audience, actorDisplayName: 'Reader', ...(audience === 'user' ? { actorUserId: 4 } : {}) }
    f.setPrincipal({ ...base, claims: { ...base.claims, scope, share } })
    f.request.mockImplementationOnce(async () => Response.json({ inputId: A }))
    const message = createUserMessage({ content: [{ type: 'text', text: 'Question' }], source: { kind: 'user' } })
    const stamped = await f.ctx.executionAuthority.stamp(f.agent.session, message)
    expect(stamped.source).toMatchObject({ participant: { share, userId: base.claims.user.id } })
  })

  it('stamps only a live caller and preserves an earlier editor reference', async () => {
    const f = await fixture()
    const message = createUserMessage({ content: [{ type: 'text', text: 'edited' }], source: { kind: 'user', gatewayExecutionInput: A } })
    await expect(f.ctx.executionAuthority.stamp(f.agent.session, message)).rejects.toThrow(/interactive caller/)
    const base = principal()
    const caller = { ...base, claims: { ...base.claims, user: { ...base.claims.user, id: 2 } } }
    f.setPrincipal(caller)
    f.request.mockImplementationOnce(async () => Response.json({ inputId: B }))
    const edited = await f.ctx.executionAuthority.stamp(f.agent.session, message)
    expect(edited.source).toMatchObject({ gatewayExecutionInput: B })
    const call = f.request.mock.calls.at(-1)!
    const postedBody = call[1]?.body
    if (typeof postedBody !== 'string') throw new Error('expected JSON request body')
    expect(JSON.parse(postedBody)).toMatchObject({
      previousInputId: A, contentHash: inputDigest(message.content), messageId: message.id,
    })
    expect(call[1]).toMatchObject({ principal: caller })
    expect(Object.isFrozen(edited)).toBe(true)
  })

  it.each(['user', 'user-question-reply', 'fixture'] as const)('records current project attribution only for a human %s source', async (kind) => {
    const f = await fixture()
    const base = principal()
    const scope = { kind: 'project' as const, projectId: 9, projectName: 'Shared project', mode: 'rw' as const }
    const caller = { ...base, claims: { ...base.claims, scope } }
    f.setPrincipal(caller)
    f.request.mockImplementationOnce(async () => Response.json({ inputId: A }))
    const message = createUserMessage({ content: [{ type: 'text', text: 'A human contribution' }],
      source: { kind, ...(kind === 'user-question-reply' ? { callId: ToolCallId('continued'), outcome: 'answered' } : {}),
        ...(kind === 'fixture' ? {} : { participant: { userId: 99 } }) } as never })
    const stamped = await f.ctx.executionAuthority.stamp(f.agent.session, message)
    if (kind === 'fixture') expect(stamped.source).not.toHaveProperty('participant')
    else expect(stamped.source).toMatchObject({ participant: {
      userId: 1, username: 'admin', displayName: 'Admin', role: 'admin', scope,
    } })
    expect(stamped.source).toMatchObject({ gatewayExecutionInput: A })
    expect(stamped.content).toEqual(message.content)
  })

  it('stamps a managed webhook dispatch admission through its purpose-bound assertion', async () => {
    const f = await fixture({ webhook: true })
    const caller = dispatch()
    f.setRequestPrincipal(caller)
    f.responses.set('/input', async () => Response.json({ inputId: B }))
    const followup = vi.fn<Agent['followup']>()
    f.agent.followup = followup
    expect(await f.dispatchWebhook()).toBe(200)
    expect(followup).toHaveBeenCalledOnce()
    expect(followup.mock.calls[0]?.[0].source).toMatchObject({ gatewayExecutionInput: B })
    const call = f.request.mock.calls.at(-1)!
    expect(call[0]).toBe('/internal/runtime/execution/input')
    expect(call[1]).toMatchObject({ principal: caller })
    expect(JSON.parse(call[1]?.body as string)).toMatchObject({ kind: 'message' })
  })

  it('selects a privileged preset under the managed dispatch assertion', async () => {
    const f = await fixture({ webhook: true })
    const caller = dispatch()
    f.setRequestPrincipal(caller)
    f.responses.set('/input', async () => Response.json({ inputId: B }))
    const checked = Promise.withResolvers<undefined>()
    f.agent.followup = () => {
      void agentEvents(f.ctx, f.agent).waterfall('agent/background', {}, async () => {
        const input = createUserMessage({ content: [{ type: 'text', text: 'unattested' }], source: webhookSource() })
        await expect(f.ctx.executionAuthority.stamp(f.agent.session, input)).rejects.toThrow(/interactive caller/)
      }).then(() => { checked.resolve(undefined) }, checked.reject)
    }
    expect(await f.dispatchWebhook('auto')).toBe(200)
    await checked.promise
    expect(f.request).toHaveBeenLastCalledWith('/internal/runtime/execution/selection',
      expect.objectContaining({ principal: caller }))
  })

  it.each([undefined, 'terminal-admin', 'plugin-admin'] as const)(
    'refuses input stamping without an interactive caller or dispatch assertion (%s)', async (purpose) => {
      const f = await fixture()
      if (purpose !== undefined) {
        const caller = dispatch()
        f.setRequestPrincipal({ ...caller, claims: { ...caller.claims, purpose } })
      }
      const message = createUserMessage({ content: [{ type: 'text', text: 'dispatch' }], source: webhookSource() })
      await expect(f.ctx.executionAuthority.stamp(f.agent.session, message)).rejects.toThrow(/interactive caller/)
    })

  it('refuses input stamping under a purpose-bound interactive caller', async () => {
    const f = await fixture()
    f.setPrincipal(dispatch())
    const message = createUserMessage({ content: [{ type: 'text', text: 'dispatch' }], source: webhookSource() })
    await expect(f.ctx.executionAuthority.stamp(f.agent.session, message)).rejects.toThrow(/interactive caller/)
  })

  it('carries the exact sender and stable message identity into relay verification', async () => {
    const f = await fixture()
    const message = createUserMessage({ content: [{ type: 'text', text: 'child result' }], source: {
      kind: 'agent-message', form: 'relay', senderSessionId: SessionId('child'),
      gatewayExecutionScope: { parentSessionId: SessionId('child'), inputs: [B], primaryActorUserId: 2, unverifiedHistory: false },
    } })
    f.setState(state('2', true))
    const event = f.agent.session.append('user/message', message, { surfaceOp: 'append' })
    await f.ctx.serial('agent/message-entered', { agent: f.agent, event, signal: new AbortController().signal } as never)
    expect(f.requests.find(row => row.path.endsWith('/relay'))?.body).toMatchObject({ senderSessionId: 'child', inputs: [B], primaryActorUserId: 2, messageId: message.id })
    expect(f.ctx.executionAuthority.capture(f.agent).inputs).toEqual([A, B])
  })

  it('keeps an unknown relay restrictive after restoring the Session log', async () => {
    const f = await fixture()
    const message = createUserMessage({ content: [{ type: 'text', text: 'legacy child result' }], source: {
      kind: 'agent-message', form: 'relay', senderSessionId: SessionId('child'),
    } })
    f.agent.session.append('user/message', message, { surfaceOp: 'append' })
    await expect(f.ctx.executionAuthority.authorize('auto-review', f.agent)).rejects.toThrow(/without verified human identity/)
    expect(f.ctx.executionAuthority.capture(f.agent).unverifiedHistory).toBe(true)
  })

  it('cancels and awaits background work even after its Agent becomes idle', async () => {
    const f = await fixture()
    await f.ctx.executionAuthority.authorize('plugin-management', f.agent)
    Object.assign(f.agent, { status: 'idle' })
    const job = { id: 'bash-1', owner: f.agent.id, status: 'running' }
    const released = Promise.withResolvers<never>()
    const kill = vi.fn(() => { job.status = 'stopping'; return 'requested' })
    const wait = vi.fn(() => released.promise)
    f.ctx.provide('jobs', { list: () => [job], kill, wait, events: { subscribe: () => () => {} } } as never)
    f.setAuthorize(async () => { throw new Error('administrator revoked') })
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    try {
      await vi.waitFor(() => { expect(kill).toHaveBeenCalledWith('bash-1', f.agent.id, expect.stringContaining('revoked')) })
      expect(wait).toHaveBeenCalledWith('bash-1', 30_000, f.agent.id)
      expect(job.status).toBe('stopping')
      job.status = 'killed'
      released.resolve({ ...job } as never)
    } finally {
      job.status = 'killed'
      released.resolve({ ...job } as never)
    }
  })

  it('removes an idle Agent grant when its last background job settles', async () => {
    const f = await fixture()
    f.setInitiator(f.agent)
    await f.ctx.executionAuthority.authorize('plugin-management', f.agent)
    const policy = f.ctx.get('permissionPresetAuthorization')!
    expect(policy.canSelect('danger-full-access')).toBe(true)
    let notify: ((event: JobNotice) => void) | undefined
    f.ctx.provide('jobs', {
      list: () => [{ owner: SessionId('other'), status: 'running' },
        { owner: f.agent.id, status: 'completed' }],
      events: { subscribe: (_filter: unknown, listener: (event: JobNotice) => void) => {
        notify = listener
        return () => {}
      } },
    } as never)
    await vi.waitFor(() => { expect(notify).toBeDefined() })
    Object.assign(f.agent, { status: 'idle' })
    notify?.({ type: 'output' })
    notify?.({ type: 'settled', job: { owner: SessionId('other') } })
    expect(policy.canSelect('danger-full-access')).toBe(true)
    notify?.({ type: 'settled', job: { owner: f.agent.id } })
    expect(policy.canSelect('danger-full-access')).toBe(false)
  })

  it('does not accept an old privilege response after an invalidation on the same connection', async () => {
    const f = await fixture()
    const entered = Promise.withResolvers<undefined>()
    const reply = Promise.withResolvers<ExecutionState>()
    let calls = 0
    f.setAuthorize(() => {
      if (calls++ === 0) { entered.resolve(undefined); return reply.promise }
      return Promise.resolve(state())
    })
    const pending = f.ctx.executionAuthority.authorize('plugin-management', f.agent)
    const rejected = expect(pending).rejects.toThrow(/changed while/)
    await entered.promise
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    await vi.waitFor(() => { expect(calls).toBeGreaterThan(1) })
    reply.resolve(state())
    await rejected
  })

  it.each([
    ['malformed JSON', '{bad}\n'],
    ['missing type', '{}\n'],
    ['unknown type', '{"type":"unknown"}\n'],
    ['invalid user', '{"type":"invalidate","userId":0}\n'],
    ['non-numeric user', '{"type":"invalidate","userId":"1"}\n'],
    ['invalid project', '{"type":"invalidate","projectId":0}\n'],
    ['non-numeric project', '{"type":"invalidate","projectId":"1"}\n'],
    ['oversized line', `${'x'.repeat(8193)}\n`],
    ['oversized unfinished frame', 'x'.repeat(8193)],
  ])('fails closed on a %s authorization update', async (_name, payload) => {
    const f = await fixture()
    f.responses.set('/watch', async () => new Response(null, { status: 503 }))
    f.stream.enqueue(new TextEncoder().encode('{"type":"heartbeat"}\n' + payload))
    await vi.waitFor(() => { expect(f.cancel).toHaveBeenCalledOnce() })
    await expect(f.ctx.executionAuthority.authorize('execute', f.agent)).rejects.toThrow(/unavailable/)
  })

  it('cancels a rejected watch body and reconnects only after failing closed', async () => {
    const f = await fixture({ config: { reconnectDelayMs: 1 } })
    const cancelled = vi.fn()
    const refused = vi.fn(async () => {
      f.responses.delete('/watch')
      return new Response(new ReadableStream({ cancel: cancelled }), { status: 503 })
    })
    f.responses.set('/watch', refused)
    f.stream.close()
    await vi.waitFor(() => { expect(refused).toHaveBeenCalledOnce(); expect(cancelled).toHaveBeenCalledOnce() })
    expect(f.cancel).toHaveBeenCalled()
  })

  it('fails closed on malformed updates while reader cancellation remains unacknowledged', async () => {
    const cancellation = Promise.withResolvers<undefined>()
    const acknowledgement = Promise.withResolvers<undefined>()
    const f = await fixture({ config: { reconnectDelayMs: 60_000 }, watchCancel: () => {
      cancellation.resolve(undefined)
      return acknowledgement.promise
    } })
    try {
      f.stream.enqueue(new TextEncoder().encode('{bad}\n'))
      await cancellation.promise
      await nextTurn()
      expect(f.cancel).toHaveBeenCalledOnce()
      await expect(f.ctx.executionAuthority.authorize('execute', f.agent)).rejects.toThrow(/unavailable/)
    } finally { acknowledgement.resolve(undefined) }
  })

  it('reports a background job that does not release after revocation', async () => {
    const f = await fixture({ config: { jobStopTimeoutMs: 2500 } })
    await f.ctx.executionAuthority.authorize('plugin-management', f.agent)
    const job = { id: 'stuck-job', owner: f.agent.id, status: 'running' }
    const kill = vi.fn()
    const wait = vi.fn(async () => job)
    f.ctx.provide('jobs', { list: () => [job], kill, wait, events: { subscribe: () => () => {} } } as never)
    const warn = vi.spyOn(f.ctx.logger, 'warn').mockImplementation(() => {})
    f.setAuthorize(async () => { throw new Error('permission revoked') })
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith('Gateway execution cancellation did not settle: %o', expect.any(AggregateError)) })
    expect(kill).toHaveBeenCalledWith('stuck-job', f.agent.id, expect.stringContaining('revoked'))
    expect(wait).toHaveBeenCalledWith('stuck-job', 2500, f.agent.id)
    warn.mockRestore()
  })

  it.each([
    ['user', { projectId: 1 }, { userId: 1 }],
    ['project', { projectId: 2 }, { projectId: 1 }],
  ] as const)('ignores unrelated %s invalidations and rechecks the matching scope', async (kind, unrelated, matching) => {
    const f = await fixture({ kind })
    const checked = vi.fn(async () => state())
    f.setAuthorize(checked)
    const updates = [unrelated, { userId: 99 }, matching]
      .map(subject => JSON.stringify({ type: 'invalidate', ...subject }) + '\n').join('')
    f.stream.enqueue(new TextEncoder().encode(updates))
    await vi.waitFor(() => { expect(checked).toHaveBeenCalledOnce() })
    expect(f.cancel).not.toHaveBeenCalled()
  })

  it('does not restart an idle Agent with no owned jobs after invalidation', async () => {
    const f = await fixture({ config: { reconnectDelayMs: 1 } })
    Object.assign(f.agent, { status: 'idle' })
    const checked = vi.fn(async () => state())
    f.setAuthorize(checked)
    const retry = vi.fn(async () => new Response(null, { status: 503 }))
    f.responses.set('/watch', retry)
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n{bad}\n'))
    await vi.waitFor(() => { expect(retry).toHaveBeenCalled() })
    expect(checked).not.toHaveBeenCalled()
    expect(f.cancel).not.toHaveBeenCalled()
  })

  it('rechecks ordinary execution when an Agent has no cached privilege', async () => {
    const f = await fixture()
    await f.ctx.serial('agent/disposed', { agent: f.agent } as never)
    const checked = vi.fn(async () => state())
    f.setAuthorize(checked)
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    await vi.waitFor(() => { expect(checked).toHaveBeenCalledOnce() })
    expect(f.requests.at(-1)?.body).toMatchObject({ capability: 'execute' })
  })

  it('does not cancel a replacement Agent after an earlier instance loses permission', async () => {
    const f = await fixture()
    const replacement = { ...f.agent } as Agent
    const checked = Promise.withResolvers<undefined>()
    f.setAuthorize(async () => {
      f.agents.set(f.agent.id, replacement)
      checked.resolve(undefined)
      throw new Error('old instance was revoked')
    })
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    await checked.promise
    await cleanups.pop()!()
    expect(f.cancel).not.toHaveBeenCalled()
  })

  it('rejects forged empty inheritance and malformed durable references', () => {
    expect(() => executionScope({ parentSessionId: 'p', inputs: [], unverifiedHistory: false })).toThrow()
    expect(() => executionScope({ parentSessionId: 'p', inputs: [A], unverifiedHistory: false })).toThrow()
    expect(() => executionScope({ parentSessionId: 'p', inputs: [A, A], primaryActorUserId: 1, unverifiedHistory: false })).toThrow()
  })

  it.each(['user', 'project'] as const)('reports a %s Host selection without granting profile management', async (kind) => {
    const f = await fixture({ kind })
    const management = f.ctx.get('pluginManagementAuthorization')!
    const selection = { step: 'begin' as const, id: '55004d0b-a8c0-4a2d-b987-ab61c55adddf' as PluginSelectionId,
      state: { bundles: ['base'], entries: [] } }
    f.responses.set('/plugin-state', async () => Response.json({ recorded: true }))
    await management.observeSelection!(selection)
    expect(f.request).toHaveBeenLastCalledWith('/internal/runtime/plugin-state', expect.objectContaining({
      method: 'POST', principal: false, body: JSON.stringify({ selection }),
    }))
    await expect(management.authorize()).rejects.toMatchObject({ code: 'plugin-management/forbidden' })
  })

  it('rechecks interactive Full defaults and uses the actual Agent for background profile operations', async () => {
    const f = await fixture()
    const selection = f.ctx.get('permissionPresetAuthorization')!
    const management = f.ctx.get('pluginManagementAuthorization')!
    await expect(selection.authorizeDefault?.('workspace-write')).resolves.toBeUndefined()
    await expect(selection.authorizeDefault?.('danger-full-access')).rejects.toMatchObject({ code: 'plugin-management/forbidden' })
    const caller = principal()
    f.setPrincipal(caller)
    f.responses.set('/authorize', async (_body, init) => init?.principal === undefined
      ? Response.json(state()) : new Response(null, { status: 204 }))
    await selection.authorizeDefault?.('danger-full-access')
    await management.authorize()
    expect(f.request).toHaveBeenLastCalledWith('/internal/runtime/plugin-management/authorize', expect.objectContaining({ principal: caller }))
    f.setPrincipal(undefined)
    f.setInitiator(f.agent)
    expect(selection.canSelect('danger-full-access')).toBe(false)
    await management.authorize()
    expect(selection.canSelect('danger-full-access')).toBe(true)
    await f.ctx.serial('agent/status', { agent: f.agent, status: 'running' } as never)
    expect(selection.canSelect('danger-full-access')).toBe(true)
    await f.ctx.serial('agent/status', { agent: f.agent, status: 'idle' } as never)
    expect(selection.canSelect('danger-full-access')).toBe(false)
    await management.authorize()
    await f.ctx.serial('agent/disposed', { agent: f.agent } as never)
    expect(selection.canSelect('danger-full-access')).toBe(false)
  })

  it('forwards a member principal to the Gateway policy endpoint instead of rejecting locally', async () => {
    const f = await fixture()
    const member = principal()
    member.claims.user.role = 'user'
    f.setPrincipal(member)
    f.responses.set('/authorize', async (_body, init) => init?.principal === undefined
      ? Response.json(state()) : new Response(null, { status: 204 }))
    await f.ctx.get('pluginManagementAuthorization')?.authorize()
    expect(f.request).toHaveBeenLastCalledWith('/internal/runtime/plugin-management/authorize', expect.objectContaining({ principal: member }))
    f.responses.set('/authorize', async (_body, init) => init?.principal === undefined
      ? Response.json(state()) : new Response(null, { status: 403 }))
    await expect(f.ctx.get('pluginManagementAuthorization')?.authorize()).rejects.toMatchObject({ code: 'plugin-management/forbidden' })
  })

  it('drains a refused profile authorization response before reporting denial', async () => {
    const f = await fixture()
    f.setPrincipal(principal())
    const cancelled = vi.fn()
    f.responses.set('/authorize', async (_body, init) => init?.principal === undefined
      ? Response.json(state())
      : new Response(new ReadableStream({ cancel: cancelled }), { status: 403 }))
    await expect(f.ctx.get('pluginManagementAuthorization')?.authorize()).rejects.toMatchObject({
      code: 'plugin-management/forbidden',
    })
    expect(cancelled).toHaveBeenCalledOnce()
  })

  it('checks privileged selections without adding ordinary selection traffic', async () => {
    const f = await fixture()
    const policy = f.ctx.get('permissionPresetAuthorization')!
    const before = f.requests.length
    await policy.authorizeSelection?.(f.agent, 'workspace-write')
    expect(f.requests).toHaveLength(before)
    await policy.authorizeSelection?.(f.agent, 'danger-full-access')
    expect(f.requests.at(-1)?.body).toMatchObject({ sessionId: f.agent.id, capability: 'plugin-management' })
    f.setPrincipal(principal())
    f.responses.set('/selection', async () => new Response(null, { status: 204 }))
    await policy.authorizeSelection?.(f.agent, 'auto')
    expect(f.requests.at(-1)).toMatchObject({ path: '/internal/runtime/execution/selection', body: { capability: 'auto-review' } })
    f.responses.set('/selection', async () => new Response(null, { status: 403 }))
    await expect(policy.authorizeSelection?.(f.agent, 'danger-full-access')).rejects.toMatchObject({ code: 'execution/forbidden' })
  })

  it.each([
    ['workspace-write', 'execute'], ['danger-full-access', 'plugin-management'], ['auto', 'auto-review'],
  ])('checks %s before a model request and an allowed owned tool', async (mode, capability) => {
    const f = await fixture()
    f.setMode(mode)
    const signal = new AbortController().signal
    const model = { provider: 'test-provider', model: 'test-model' }
    const continuation = vi.fn(async () => model)
    await expect(f.ctx.waterfall('agent/request', { agent: f.agent, signal } as never, continuation)).resolves.toBe(model)
    expect(f.requests.at(-1)?.body).toMatchObject({ capability })
    expect(continuation).toHaveBeenCalledOnce()
    const allowed = { kind: 'allow' as const }
    const exec = { agent: f.agent, signal } as never
    await expect(f.ctx.waterfall('tools/pre-execute', exec, async () => allowed)).resolves.toBe(allowed)
    const before = f.requests.length
    const denied = { kind: 'deny' as const, reason: 'owned guard refusal' }
    await expect(f.ctx.waterfall('tools/pre-execute', exec, async () => denied)).resolves.toBe(denied)
    await f.ctx.waterfall('tools/pre-execute', { signal } as never, async () => allowed)
    expect(f.requests).toHaveLength(before)
    f.setAuthorize(async () => { throw new Error('revoked before dispatch') })
    await expect(f.ctx.waterfall('agent/request', { agent: f.agent, signal } as never, continuation)).rejects.toThrow('revoked before dispatch')
    expect(continuation).toHaveBeenCalledOnce()
  })

  it('refuses tools after authority changes before the watch update arrives', async () => {
    const f = await fixture()
    const signal = new AbortController().signal
    await f.ctx.waterfall('agent/request', { agent: f.agent, signal } as never, async () => ({
      provider: 'test-provider', model: 'test-model',
    }))
    f.responses.set('/authorize', async () => new Response(null, { status: 403 }))
    const exec = { agent: f.agent, signal, token: Symbol('revoked') as ToolExecutionToken } as ToolExecution

    await expect(f.ctx.waterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' as const })))
      .rejects.toThrow(/Gateway refused/)
    expect(f.requests.at(-1)?.path).toBe('/internal/runtime/execution/authorize')
  })

  it('attests new input without inventing an earlier editor and refuses malformed attestations', async () => {
    const f = await fixture()
    const message = createUserMessage({ content: [{ type: 'text', text: 'new instruction' }], source: { kind: 'user' } })
    f.setPrincipal(principal())
    f.responses.set('/input', async () => Response.json({ inputId: A }))
    await expect(f.ctx.executionAuthority.stamp(f.agent.session, message)).resolves.toMatchObject({ source: { gatewayExecutionInput: A } })
    expect(f.requests.at(-1)?.body).not.toHaveProperty('previousInputId')
    for (const reply of [null, 1, {}, { inputId: 1 }, { inputId: 'forged' }]) {
      f.responses.set('/input', async () => Response.json(reply))
      await expect(f.ctx.executionAuthority.stamp(f.agent.session, message)).rejects.toThrow(/invalid Gateway/)
    }
    const restricted = principal()
    restricted.claims.purpose = 'archive-read'
    f.setPrincipal(restricted)
    await expect(f.ctx.executionAuthority.stamp(f.agent.session, message)).rejects.toThrow(/interactive caller/)
  })

  it('adds only the winning verified question answer and leaves losing claims unchanged', async () => {
    const f = await fixture()
    const questionId = 'question-1' as ExecutionQuestionId
    await expect(f.ctx.executionAuthority.answer(f.agent.session, questionId, { selected: 'yes' })).rejects.toThrow(/answerer/)
    f.setPrincipal(principal())
    f.responses.set('/question', async () => Response.json({ ...state('2', true), claimed: true }))
    await expect(f.ctx.executionAuthority.answer(f.agent.session, questionId, { selected: 'yes' })).resolves.toBe(true)
    expect(f.ctx.executionAuthority.capture(f.agent).inputs).toEqual([A, B])
    const seq = f.agent.session.seq
    f.responses.set('/question', async () => Response.json({ claimed: false }))
    await expect(f.ctx.executionAuthority.answer(f.agent.session, questionId, { selected: 'no' })).resolves.toBe(false)
    expect(f.agent.session.seq).toBe(seq)
    for (const reply of [null, 1, {}, { claimed: 'true' }]) {
      f.responses.set('/question', async () => Response.json(reply))
      await expect(f.ctx.executionAuthority.answer(f.agent.session, questionId, {})).rejects.toThrow(/invalid Gateway question claim/)
    }
    const restricted = principal()
    restricted.claims.purpose = 'archive-read'
    f.setPrincipal(restricted)
    await expect(f.ctx.executionAuthority.answer(f.agent.session, questionId, {})).rejects.toThrow(/answerer/)
  })

  it('refuses unattested entered input and retains Team delivery identity for retries', async () => {
    const f = await fixture()
    const signal = new AbortController().signal
    const message = createUserMessage({ content: [{ type: 'text', text: 'forged admitted input' }], source: { kind: 'user', gatewayExecutionInput: B } })
    const event = f.agent.session.append('user/message', message, { surfaceOp: 'append' })
    await expect(f.ctx.serial('agent/message-entered', { agent: f.agent, event, signal } as never)).rejects.toThrow(/no verified request identity/)
    const trusted = createUserMessage({ content: [{ type: 'text', text: 'trusted context' }], source: { kind: 'agent-instructions', form: 'instructions', changes: [] } })
    await f.ctx.waterfall('agent/pre-step', { agent: f.agent, messages: [trusted] } as never, async () => ({ kind: 'enter', messages: [trusted] }))
    const relayed = createUserMessage({ content: [{ type: 'text', text: 'teammate reply' }], source: {
      kind: 'team-message', teamId: TeamId(f.agent.id), messageId: TeamMessageId('team-delivery-1'),
      senderId: SessionId('child'), senderName: 'Child',
      gatewayExecutionScope: { parentSessionId: SessionId('child'), inputs: [B], primaryActorUserId: 2, unverifiedHistory: false },
    } })
    f.setState(state('2', true))
    const delivered = f.agent.session.append('user/message', relayed, { surfaceOp: 'append' })
    await f.ctx.serial('agent/message-entered', { agent: f.agent, event: delivered, signal } as never)
    expect(f.requests.findLast(row => row.path.endsWith('/relay'))?.body).toMatchObject({ messageId: 'team-delivery-1', senderSessionId: 'child' })
  })

  it('refuses authority removed during a pending response and never captures a replacement Agent', async () => {
    const f = await fixture()
    const entered = Promise.withResolvers<undefined>()
    const reply = Promise.withResolvers<ExecutionState>()
    f.setAuthorize(() => { entered.resolve(undefined); return reply.promise })
    const pending = f.ctx.executionAuthority.authorize('execute', f.agent)
    const rejected = expect(pending).rejects.toThrow(/changed while/)
    await entered.promise
    f.agents.delete(f.agent.id)
    reply.resolve(state())
    await rejected
    expect(() => f.ctx.executionAuthority.capture(f.agent)).toThrow(/no longer active/)
    await expect(f.ctx.executionAuthority.authorize('execute', f.agent)).rejects.toThrow(/unavailable/)
  })

  it('does not accept a completed permission response after operation cancellation', async () => {
    const f = await fixture()
    const entered = Promise.withResolvers<undefined>()
    const reply = Promise.withResolvers<ExecutionState>()
    const controller = new AbortController()
    f.setAuthorize(() => { entered.resolve(undefined); return reply.promise })
    const pending = f.ctx.executionAuthority.authorize('execute', f.agent, controller.signal)
    const rejected = expect(pending).rejects.toThrow()
    await entered.promise
    controller.abort(new Error('owned call cancelled'))
    reply.resolve(state())
    await rejected
    expect(f.request.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true)
  })

  it('drains refused response bodies before exposing an authorization error', async () => {
    const f = await fixture()
    const cancelled = vi.fn()
    f.responses.set('/authorize', async () => new Response(new ReadableStream({ cancel: cancelled }), { status: 403 }))
    await expect(f.ctx.executionAuthority.authorize('execute', f.agent)).rejects.toMatchObject({ code: 'execution/forbidden' })
    expect(cancelled).toHaveBeenCalledOnce()
    const retained = f.ctx.executionAuthority
    await cleanups.pop()!()
    await expect(retained.stamp(f.agent.session, createUserMessage({ content: [], source: { kind: 'user' } }))).rejects.toThrow()
  })

  it('captures a live fork source without discarding contributors outside a chosen transcript prefix', async () => {
    const f = await fixture()
    f.agent.session.append('gateway/execution', { kind: 'accepted', state: state('4', true) })
    f.setState(state('4', true))
    expect(await f.ctx.executionAuthority.captureSession(f.agent.id)).toEqual({
      parentSessionId: f.agent.id, inputs: [A, B], primaryActorUserId: 2, unverifiedHistory: false,
    })
    expect(f.observeSession).not.toHaveBeenCalled()
    expect(f.requests.at(-1)).toMatchObject({ path: '/internal/runtime/execution/capture', body: { sessionId: f.agent.id } })
  })

  it.each(['clean', 'accepted', 'inherit', 'human', 'context', 'other'] as const)('retains %s cold-history restrictions and releases its observation', async (kind) => {
    const f = await fixture()
    const cold = f.ctx.sessions.prepare(SessionId(`cold-${kind}`))
    const events: SessionEvent[] = []
    if (kind === 'accepted') events.push(cold.append('gateway/execution', { kind: 'accepted', state: { ...state(), unverifiedHistory: true } }))
    if (kind === 'inherit') events.push(cold.append('gateway/execution', { kind: 'inherit', scope: {
      parentSessionId: f.agent.id, inputs: [A], primaryActorUserId: 1, unverifiedHistory: true,
    } }))
    if (kind === 'human' || kind === 'context') events.push(cold.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'restored input' }],
      source: kind === 'human' ? { kind: 'user' } : { kind: 'agent-instructions', form: 'instructions', changes: [] },
    }), { surfaceOp: 'append' }))
    if (kind === 'other') events.push(cold.append('turn/start', { turn: 1 }))
    const observed = observation(cold.header, events)
    f.observeSession.mockResolvedValueOnce(observed)
    const captured = await f.ctx.executionAuthority.captureSession(cold.id)
    expect(captured.unverifiedHistory).toBe(kind === 'accepted' || kind === 'inherit' || kind === 'human')
    expect(observed[Symbol.dispose]).toHaveBeenCalledOnce()
    expect(f.ctx.sessions.get(cold.id)).toBeUndefined()
  })

  it('captures an empty cold source as unknown and does not create privileged identity', async () => {
    const f = await fixture()
    const cold = f.ctx.sessions.prepare(SessionId('empty-cold'))
    f.observeSession.mockResolvedValueOnce(observation(cold.header))
    f.responses.set('/capture', async () => Response.json({ revision: '0', inputs: [], actors: [], unverifiedHistory: false }))
    await expect(f.ctx.executionAuthority.captureSession(cold.id)).resolves.toEqual({
      parentSessionId: cold.id, inputs: [], unverifiedHistory: true,
    })
  })

  it('starts a cold fork capture from its own execution history', async () => {
    const f = await fixture()
    const fork = f.ctx.sessions.prepare(SessionId('cold-fork'))
    const inherited = fork.append('gateway/execution', { kind: 'accepted', state: state() })
    const observed = observation({ ...fork.header, isSeeded: true }, [inherited], SessionLogOffset(1))
    f.observeSession.mockResolvedValueOnce(observed)
    await f.ctx.executionAuthority.captureSession(fork.id)
    expect(f.requests.at(-1)).toMatchObject({ path: '/internal/runtime/execution/capture', body: { sessionId: fork.id } })
    expect(f.requests.at(-1)?.body).not.toHaveProperty('scopeId')
    expect(observed[Symbol.dispose]).toHaveBeenCalledOnce()
  })

  it('registers a shared cold ancestor once before admitting concurrent children', async () => {
    const f = await fixture()
    const parent = f.ctx.sessions.prepare(SessionId('cold-ancestor'))
    const observed = observation(parent.header)
    f.observeSession.mockResolvedValue(observed)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    f.responses.set('/register-session', async (body) => {
      if (body.sessionId === parent.id) { entered.resolve(undefined); await release.promise }
      return new Response(null, { status: 204 })
    })
    const children = ['left', 'right'].map((name) => {
      const session = f.ctx.sessions.create(SessionId(name), { meta: { parentSession: parent.id } })
      const agent = { ...f.agent, id: session.id, session } as Agent
      f.agents.set(agent.id, agent)
      return agent
    })
    const left = f.ctx.serial('agent/created', { agent: children[0] } as never)
    await entered.promise
    const right = f.ctx.serial('agent/created', { agent: children[1] } as never)
    try {
      expect(f.requests.filter(row => row.path.endsWith('/register-session') && row.body.sessionId !== f.agent.id))
        .toEqual([{ path: '/internal/runtime/execution/register-session', body: { sessionId: parent.id, isSeeded: false } }])
    } finally { release.resolve(undefined) }
    await Promise.all([left, right])
    const registered = f.requests.filter(row => row.path.endsWith('/register-session')).map(row => row.body.sessionId)
    expect(registered.filter(id => id === parent.id)).toHaveLength(1)
    expect(registered.indexOf(parent.id)).toBeLessThan(registered.indexOf('left'))
    expect(registered.indexOf(parent.id)).toBeLessThan(registered.indexOf('right'))
    expect(observed[Symbol.dispose]).toHaveBeenCalledOnce()
  })

  it('flushes an unpublished project header before registration and retries a refused registration', async () => {
    const f = await fixture({ kind: 'project' })
    const child = f.ctx.sessions.prepare(SessionId('project-draft'))
    const agent = { ...f.agent, id: child.id, session: child } as Agent
    const flushed = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const flush = vi.spyOn(f.ctx.sessions, 'flush').mockImplementation(async (session) => {
      expect(session).toBe(child)
      flushed.resolve(undefined)
      await release.promise
      return true
    })
    let attempts = 0
    f.responses.set('/register-session', async () => new Response(null, { status: attempts++ === 0 ? 503 : 204 }))
    const first = f.ctx.serial('agent/created', { agent } as never)
    const refused = expect(first).rejects.toMatchObject({ code: 'execution/forbidden' })
    await flushed.promise
    expect(f.requests.filter(row => row.body.sessionId === child.id)).toHaveLength(0)
    release.resolve(undefined)
    await refused
    await f.ctx.serial('agent/created', { agent } as never)
    expect(attempts).toBe(2)
    expect(flush).toHaveBeenCalledTimes(2)
    flush.mockRestore()
  })

  it.each(['self', 'ancestor-alias'] as const)('rejects a %s cold lineage cycle and releases every observation', async (kind) => {
    const f = await fixture()
    const id = SessionId('cycle')
    const observed = observation({ ...f.agent.session.header, id, parentSession: kind === 'self' ? id : SessionId('parent-alias') })
    f.observeSession.mockResolvedValue(observed)
    await expect(f.ctx.executionAuthority.captureSession(id)).rejects.toThrow(/lineage contains a cycle/)
    expect(observed[Symbol.dispose]).toHaveBeenCalledTimes(kind === 'self' ? 1 : 2)
  })

  it('refuses participant removal and same-revision rewriting, while preserving a newer accepted result', async () => {
    const f = await fixture()
    f.setPrincipal(principal())
    const answer = () => f.ctx.executionAuthority.answer(f.agent.session, 'question' as ExecutionQuestionId, {})
    f.responses.set('/question', async () => Response.json({ ...state('1', true), claimed: true }))
    await expect(answer()).rejects.toThrow(/without advancing/)
    f.agent.session.append('gateway/execution', { kind: 'accepted', state: state('3', true) })
    f.responses.set('/question', async () => Response.json({ ...state('2', true), claimed: true }))
    await expect(answer()).resolves.toBe(true)
    expect(f.ctx.sessionProjections.stateOf(f.agent.session, 'gateway-execution')?.state.revision).toBe('3')
    f.responses.set('/question', async () => Response.json({ ...state('4'), claimed: true }))
    await expect(answer()).rejects.toThrow(/participants cannot be removed/)
    f.agent.session.append('gateway/execution', { kind: 'accepted', state: { ...state('5', true), unverifiedHistory: true } })
    f.responses.set('/question', async () => Response.json({ ...state('6', true), claimed: true }))
    await expect(answer()).rejects.toThrow(/participants cannot be removed/)
  })

  it('keeps a seeded session unknown until its own verified inheritance is recorded', async () => {
    const f = await fixture()
    const session = f.ctx.sessions.create(SessionId('seeded'), {
      seed: [], meta: { isSeeded: true }, inheritedEventCount: SessionLogOffset(0),
    })
    const agent = { ...f.agent, id: session.id, session } as Agent
    f.agents.set(agent.id, agent)
    expect(f.ctx.executionAuthority.capture(agent)).toMatchObject({ inputs: [], unverifiedHistory: true })
    await expect(f.ctx.executionAuthority.authorize('auto-review', agent)).rejects.toThrow(/without verified human identity/)
  })

  it('retains recipient attribution when an unknown legacy relay has no primary actor', async () => {
    const f = await fixture()
    f.setState({ ...state('2'), unverifiedHistory: true })
    const scope = await f.ctx.executionAuthority.relay(f.agent.session, {
      parentSessionId: SessionId('legacy-child'), inputs: [], unverifiedHistory: true,
    }, MessageId('legacy-delivery'))
    expect(scope).toEqual({ parentSessionId: f.agent.id, inputs: [A], primaryActorUserId: 1, unverifiedHistory: true })
  })
})


describe('immutable current execution', () => {
  const firstId = '10000000-0000-4000-8000-000000000001' as ExecutionScopeId
  const secondId = '10000000-0000-4000-8000-000000000002' as ExecutionScopeId
  const first = (): ExecutionState => ({ ...state('3'), scopeId: firstId })
  const second = (): ExecutionState => ({ revision: '5', scopeId: secondId, inputs: [B],
    actors: [{ userId: 2 }], primaryActorUserId: 2, unverifiedHistory: false })
  const record = (f: Awaited<ReturnType<typeof fixture>>, current: ExecutionState) => {
    if (!f.ctx.sessionProjections.stateOf(f.agent.session, 'gateway-execution')?.scopedProtocol) {
      f.agent.session.append('gateway/scoped-execution', { version: 1 })
    }
    f.agent.session.append('gateway/execution', { kind: 'accepted', state: current })
    f.setState(current)
  }

  function scopedReplies(f: Awaited<ReturnType<typeof fixture>>, initial: ExecutionState[]) {
    const states = new Map(initial.map(state => [state.scopeId, state]))
    let counter = 10
    f.responses.set('/capture', async body => Response.json(states.get(body.scopeId as ExecutionScopeId) ?? state()))
    f.responses.set('/authorize', async body => Response.json(states.get(body.scopeId as ExecutionScopeId) ?? state()))
    f.responses.set('/combine', async (body) => {
      const sources = (body.scopeIds as ExecutionScopeId[]).map(id => states.get(id)!)
      const inputs = [...new Set(sources.flatMap(source => source.inputs))]
      const actors = [...new Map(sources.flatMap(source => source.actors).map(actor => [actor.userId, actor])).values()]
      const primary = sources.findLast(source => source.primaryActorUserId !== undefined)?.primaryActorUserId
      const current: ExecutionState = { revision: String(++counter),
        scopeId: `20000000-0000-4000-8000-${String(counter).padStart(12, '0')}` as ExecutionScopeId,
        inputs, actors,
        unverifiedHistory: body.unverified === true || inputs.length === 0 || sources.some(source => source.unverifiedHistory),
        ...(primary === undefined ? {} : { primaryActorUserId: primary }) }
      states.set(current.scopeId, current)
      return Response.json(current)
    })
    return states
  }

  async function enterMessage(f: Awaited<ReturnType<typeof fixture>>, message: ReturnType<typeof createUserMessage>, turn: number) {
    const signal = new AbortController().signal
    await f.ctx.waterfall('agent/pre-step', { agent: f.agent, messages: [message], turn, step: 1, signal } as never,
      async () => ({ kind: 'enter' as const, messages: [message] }))
    const event = f.agent.session.append('user/message', message, { surfaceOp: 'append' })
    await f.ctx.serial('agent/message-entered', { agent: f.agent, event, turn, step: 1, signal } as never)
  }

  it('clears the waking tool scope before background admission and rechecks the delivered scope', async () => {
    const f = await fixture()
    scopedReplies(f, [first(), second()])
    const authority = f.ctx.executionAuthority
    const origin = { parentSessionId: f.agent.id, scopeId: firstId, inputs: [A], primaryActorUserId: 1, unverifiedHistory: false }
    await authority.runCaptured(f.agent, origin, async () => {
      await agentEvents(f.ctx, f.agent).waterfall('agent/background', {}, async () => {
        expect(authority.current()).toBeUndefined()
        await enterMessage(f, createUserMessage({ content: [{ type: 'text', text: 'background input' }],
          source: { kind: 'tool-jobs', form: 'notice', summary: 'ready', gatewayExecutionScope: {
            ...origin, scopeId: secondId, inputs: [B], primaryActorUserId: 2,
          } } }), 1)
        expect(authority.capture(f.agent).inputs).toEqual([B])
        f.responses.set('/authorize', async () => new Response(null, { status: 403 }))
        await expect(authority.authorize('execute', f.agent, new AbortController().signal)).rejects.toThrow(/Gateway refused/)
      })
      expect(authority.current()?.scopeId).toBe(firstId)
    })
  })

  it('combines entered inputs within a turn and starts a fresh root turn from its own receipt', async () => {
    const f = await fixture()
    const replies = [first(), second()]
    f.responses.set('/enter', async () => Response.json(replies.shift()))
    const message = (input: ExecutionInputId) => createUserMessage({ content: [{ type: 'text', text: 'input' }],
      source: { kind: 'user', gatewayExecutionInput: input } })
    await enterMessage(f, message(A), 1)
    await enterMessage(f, message(B), 2)
    expect(f.requests.filter(row => row.path.endsWith('/enter')).map(row => row.body.currentScopeId)).toEqual([null, null])
    expect(f.ctx.executionAuthority.capture(f.agent).scopeId).toBe(secondId)
    scopedReplies(f, [first(), second()])
    await enterMessage(f, createUserMessage({ content: [{ type: 'text', text: 'old job result' }],
      source: { kind: 'tool-jobs', form: 'notice', summary: 'completed', gatewayExecutionScope: {
        parentSessionId: f.agent.id, scopeId: firstId, inputs: [A], primaryActorUserId: 1, unverifiedHistory: false,
      } } }), 2)
    expect(f.ctx.executionAuthority.capture(f.agent).inputs).toEqual([B, A])
    await enterMessage(f, createUserMessage({ content: [{ type: 'text', text: 'unverified human' }], source: { kind: 'user' } }), 2)
    await expect(f.ctx.executionAuthority.authorize('auto-review', f.agent)).rejects.toThrow(/without verified/)
  })

  it('records a goal activation from its exact Remote initiator and restores its automatic round origin', async () => {
    const f = await fixture()
    record(f, first())
    scopedReplies(f, [first(), second()])
    f.setPrincipal(principal())
    f.responses.set('/input', async () => Response.json({ inputId: B }))
    f.responses.set('/enter', async () => Response.json(second()))
    const goal: GoalView = { id: GoalId('goal-1'), revision: 1, objective: 'work', phase: 'active',
      maxGoalRounds: 3, roundsStarted: 0, createdAt: 0, updatedAt: 0, activation: 'armed' }
    await f.ctx.executionAuthority.runRequest(f.agent, { command: 'goal' }, () => {
      f.agent.session.append('goal/change', { kind: 'goal/change', version: 1, operation: 'create', goal,
        roundsStarted: 0, createdAt: 0, updatedAt: 0 })
      f.ctx.emit('goal/changed', { agent: f.agent, change: { operation: 'create', ref: goal, goal } })
    })
    const round = createUserMessage({ content: [{ type: 'text', text: 'continue' }],
      source: { kind: 'goal', goalId: goal.id, revision: 1, round: 1 } })
    const prepared: unknown = await f.ctx.waterfall('agent/pre-step', { agent: f.agent, messages: [round] } as never,
      async () => ({ kind: 'enter' as const, messages: [round] }))
    expect(prepared).toMatchObject({ kind: 'enter', messages: [{ source: { gatewayExecutionScope: { scopeId: secondId } } }] })
    const stale = createUserMessage({ content: round.content, source: { kind: 'goal', goalId: goal.id, revision: 2, round: 1 } })
    const unknown: unknown = await f.ctx.waterfall('agent/pre-step', { agent: f.agent, messages: [stale] } as never,
      async () => ({ kind: 'enter' as const, messages: [stale] }))
    expect(unknown).toMatchObject({ messages: [{ source: { gatewayExecutionScope: { inputs: [], unverifiedHistory: true } } }] })
    f.ctx.emit('goal/changed', { agent: f.agent, change: { operation: 'resume', ref: { id: goal.id, revision: 2 },
      goal: { ...goal, revision: 2 } } })
    expect(f.ctx.sessionProjections.stateOf(f.agent.session, 'gateway-execution')?.continuation?.scope.unverifiedHistory).toBe(true)
    const continuation = f.ctx.sessionProjections.stateOf(f.agent.session, 'gateway-execution')?.continuation
    f.ctx.emit('goal/changed', { agent: f.agent, change: { operation: 'clear', ref: goal } })
    f.agents.set(f.agent.id, { ...f.agent })
    f.ctx.emit('goal/changed', { agent: f.agent, change: { operation: 'create', ref: goal, goal } })
    expect(f.ctx.sessionProjections.stateOf(f.agent.session, 'gateway-execution')?.continuation).toBe(continuation)
  })

  it('serializes concurrent answers and preserves a later steering input in the same execution', async () => {
    const f = await fixture()
    record(f, first())
    const original = f.ctx.executionAuthority.capture(f.agent)
    f.setPrincipal(principal())
    const one = { ...state('7', true), scopeId: '30000000-0000-4000-8000-000000000001' as ExecutionScopeId }
    const two = { ...state('8', true), scopeId: '30000000-0000-4000-8000-000000000002' as ExecutionScopeId }
    const database = scopedReplies(f, [first(), second(), one, two])
    f.responses.set('/question', async body => Response.json({ ...(body.questionId === 'one' ? one : two), claimed: true }))
    await Promise.all(['one', 'two'].map(id => f.ctx.executionAuthority.answer(f.agent.session, id as ExecutionQuestionId, {}, original)))
    expect(f.requests.findLast(row => row.path.endsWith('/combine'))?.body.scopeIds).toEqual([one.scopeId, two.scopeId])
    expect(f.ctx.executionAuthority.capture(f.agent).inputs).toEqual([A, B])
    const later = { ...state('20', true), scopeId: '30000000-0000-4000-8000-000000000003' as ExecutionScopeId }
    const added = { ...one, scopeId: '30000000-0000-4000-8000-000000000004' as ExecutionScopeId }
    record(f, later)
    database.set(later.scopeId, later)
    database.set(added.scopeId, added)
    f.responses.set('/question', async () => Response.json({ ...added, claimed: true }))
    await f.ctx.executionAuthority.answer(f.agent.session, 'three' as ExecutionQuestionId, {}, {
      parentSessionId: f.agent.id, scopeId: firstId, inputs: [A], primaryActorUserId: 1, unverifiedHistory: false,
    })
    expect(f.ctx.executionAuthority.capture(f.agent).inputs).toContain(B)
  })

  it('does not lend historical authority to an unsolicited new wake or a rejected step', async () => {
    const f = await fixture()
    record(f, first())
    scopedReplies(f, [first()])
    const message = createUserMessage({ content: [{ type: 'text', text: 'unattributed wake' }],
      source: { kind: 'time-context', form: 'notice', summary: 'clock' } })
    const rejected = { kind: 'reject' as const }
    expect(await f.ctx.waterfall('agent/pre-step', { agent: f.agent, messages: [message] } as never, async () => rejected)).toBe(rejected)
    await enterMessage(f, message, 3)
    f.responses.set('/authorize', async () => new Response(null, { status: 403 }))
    const execute = vi.fn(async () => ({ provider: 'fixture', model: 'fixture' }))
    await expect(f.ctx.waterfall('agent/request', { agent: f.agent, signal: new AbortController().signal } as never, execute))
      .rejects.toThrow(/Gateway refused/)
    expect(execute).not.toHaveBeenCalled()
    expect(f.ctx.executionAuthority.capture(f.agent)).toMatchObject({ inputs: [], unverifiedHistory: true })
  })

  it('retains scoped cold inheritance without replacing the child’s later accepted execution', async () => {
    const f = await fixture()
    const parentScope = { parentSessionId: f.agent.id, scopeId: firstId, inputs: [A], primaryActorUserId: 1, unverifiedHistory: false }
    const childSession = f.ctx.sessions.create(SessionId('scoped-child'), { meta: { parentSession: f.agent.id } })
    childSession.append('gateway/scoped-execution', { version: 1 })
    childSession.append('gateway/execution', { kind: 'inherit', scope: parentScope })
    childSession.append('gateway/execution', { kind: 'accepted', state: second() })
    const child = { ...f.agent, id: childSession.id, session: childSession } as Agent
    f.agents.set(child.id, child)
    f.owners.set(child.id, f.agent)
    f.responses.set('/inherit', async () => Response.json(first()))
    await f.ctx.serial('agent/created', { agent: child } as never)
    expect(f.ctx.executionAuthority.capture(child).scopeId).toBe(secondId)
    const id = SessionId('cold-scoped')
    const cold = f.ctx.sessions.prepare(id)
    cold.append('user/message', createUserMessage({ content: [], source: { kind: 'user' } }), { surfaceOp: 'append' })
    cold.append('gateway/scoped-execution', { version: 1 })
    cold.append('gateway/execution', { kind: 'inherit', scope: { ...parentScope, unverifiedHistory: true } })
    cold.append('gateway/execution', { kind: 'accepted', state: second() })
    cold.append('gateway/continuation', { key: 'goal:cold:1', scope: parentScope })
    const snapshot = observation(cold.header, cold.snapshotEvents())
    f.observeSession.mockResolvedValue(snapshot)
    f.responses.set('/capture', async (body) => { expect(body.scopeId).toBe(secondId); return Response.json(second()) })
    expect(await f.ctx.executionAuthority.captureSession(id)).toMatchObject({ scopeId: secondId, unverifiedHistory: false })
    expect(snapshot[Symbol.dispose]).toHaveBeenCalledOnce()
  })

  it('admits a scoped fork even when its chosen transcript prefix precedes the parent marker', async () => {
    const f = await fixture()
    const boundary = f.agent.session.seq - 1 as SessionSeq
    record(f, first())
    const child = f.ctx.sessions.fork(f.agent.session, boundary, SessionId('early-cut'))
    expect(child.snapshotEvents().some(event => event.type === 'gateway/scoped-execution')).toBe(false)
    f.ctx.executionAuthority.inherit(child, f.ctx.executionAuthority.capture(f.agent))
    const events = child.snapshotEvents()
    const marker = events.find(event => event.type === 'gateway/scoped-execution')
    const inherited = events.findLast(event => event.type === 'gateway/execution')
    expect(marker?.ignorable).toBeUndefined()
    expect(marker!.seq).toBeLessThan(inherited!.seq)
    expect(f.ctx.sessionProjections.stateOf(child, 'gateway-execution')?.inheritance?.scopeId).toBe(firstId)
  })

  it('rejects a cold scoped execution whose log omitted its required reader admission', async () => {
    const f = await fixture()
    const cold = f.ctx.sessions.prepare(SessionId('unmarked-cold'))
    cold.append('gateway/execution', { kind: 'accepted', state: first() })
    const snapshot = observation(cold.header, cold.snapshotEvents())
    f.observeSession.mockResolvedValue(snapshot)
    await expect(f.ctx.executionAuthority.captureSession(cold.id)).rejects.toThrow('requires its reader admission event')
    expect(snapshot[Symbol.dispose]).toHaveBeenCalledOnce()
  })

  it('reads a released v3 child but refuses to erase its missing delegated authority with a fresh human prompt', async () => {
    const f = await fixture()
    const text = await readFile(new URL('../../../../snapshots/sdk/subagent-spawn-in-process/session.1.v3.jsonl', import.meta.url), 'utf8')
    const physical = JSON.parse(text.split('\n')[0]!) as { version: number; parentSession: string }
    expect(physical.version).toBe(3)
    const migrated = prepareSessionSnapshotFixtureForComparison(text)
    const header = JSON.parse(migrated.split('\n')[0]!) as SessionHeader
    const events = parseSessionLog(text)
    expect(events.some(event => event.type === 'gateway/execution')).toBe(false)
    expect(events.some(event => event.type === 'user/message')).toBe(true)
    const session = Session.fromRestore(header.id, events, { ...header, cwd: process.cwd() },
      parseSessionHeader(text).inheritedEventCount, 'detached')
    expect(session.header.parentSession).toBe(physical.parentSession)
    const child = { ...f.agent, id: session.id, session } as Agent
    const parentSession = f.ctx.sessions.create(SessionId(physical.parentSession))
    const parent = { ...f.agent, id: parentSession.id, session: parentSession } as Agent
    f.agents.set(parent.id, parent)
    f.agents.set(child.id, child)
    f.owners.set(child.id, parent)
    const detach = f.ctx.sessions.enter(session)
    cleanups.push(async () => { await detach() })
    f.ctx.sessions.announce(session)
    await f.ctx.serial('agent/created', { agent: parent } as never)
    await f.ctx.serial('agent/created', { agent: child } as never)
    const childFixture = { ...f, agent: child }
    const message = createUserMessage({ content: [{ type: 'text', text: 'resume under the new caller' }],
      source: { kind: 'user', gatewayExecutionInput: B } })
    await expect(enterMessage(childFixture, message, 2)).rejects.toThrow('delegated execution scope is unavailable')
    expect(f.requests.some(request => request.path.endsWith('/enter'))).toBe(false)
    expect(f.ctx.executionAuthority.capture(child)).toMatchObject({ inputs: [], unverifiedHistory: true })

    const inherited = { ...first(), scopeId: secondId }
    f.responses.set('/inherit', async (body) => {
      expect(body).toMatchObject({ parentSessionId: parent.id, inputs: [A], scoped: true })
      return Response.json(inherited)
    })
    session.append('gateway/execution', { kind: 'inherit', scope: { parentSessionId: parent.id,
      inputs: [A], primaryActorUserId: 1, unverifiedHistory: false } })
    f.responses.set('/enter', async (body) => {
      expect(body.currentScopeId).toBe(secondId)
      return Response.json({ ...state('8', true), scopeId: firstId })
    })
    await enterMessage(childFixture, { ...message, id: MessageId('verified-followup') }, 3)
    expect(f.ctx.executionAuthority.capture(child)).toMatchObject({ inputs: [A, B], unverifiedHistory: false })
    expect(await readFile(new URL('../../../../snapshots/sdk/subagent-spawn-in-process/session.1.v3.jsonl', import.meta.url), 'utf8')).toBe(text)
  })

  it('does not activate a late child delivery until an operation actually receives it', async () => {
    const f = await fixture()
    record(f, second())
    const parent = f.ctx.executionAuthority.capture(f.agent)
    const states = scopedReplies(f, [first(), second()])
    f.responses.set('/relay', async () => Response.json(first()))
    const child = { ...parent, parentSessionId: SessionId('child'), scopeId: firstId, inputs: [A], primaryActorUserId: 1 }
    const delivered = await f.ctx.executionAuthority.relay(f.agent.session, child, MessageId('delayed'))
    expect(delivered.scopeId).toBe(firstId)
    expect(f.ctx.executionAuthority.capture(f.agent).scopeId).toBe(secondId)
    await f.ctx.executionAuthority.runCaptured(f.agent, parent,
      () => f.ctx.executionAuthority.relay(f.agent.session, child, MessageId('collected')))
    expect(f.ctx.executionAuthority.capture(f.agent).inputs).toEqual([B, A])
    const merged = f.ctx.executionAuthority.capture(f.agent)
    f.responses.set('/combine', async () => Response.json(states.get(merged.scopeId)))
    await f.ctx.executionAuthority.runCaptured(f.agent, parent,
      () => f.ctx.executionAuthority.relay(f.agent.session, child, MessageId('collected')))
    expect(f.ctx.executionAuthority.capture(f.agent).scopeId).toBe(merged.scopeId)
  })

  it('rejects missing scope responses and keeps a newer root when an old answer finishes its merge', async () => {
    const f = await fixture()
    record(f, first())
    const original = f.ctx.executionAuthority.capture(f.agent)
    f.setPrincipal(principal())
    f.responses.set('/question', async () => Response.json({ ...state(), claimed: true }))
    await expect(f.ctx.executionAuthority.answer(f.agent.session, 'missing' as ExecutionQuestionId, {}, original))
      .rejects.toThrow(/omitted the captured execution scope/)
    const combined = { ...state('9', true), scopeId: '30000000-0000-4000-8000-000000000009' as ExecutionScopeId }
    record(f, combined)
    f.responses.set('/question', async () => Response.json({ ...first(), claimed: true }))
    const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
    f.responses.set('/combine', async () => { entered.resolve(undefined); await release.promise; return Response.json(combined) })
    const pending = f.ctx.executionAuthority.answer(f.agent.session, 'old-answer' as ExecutionQuestionId, {}, original)
    await entered.promise
    record(f, second())
    release.resolve(undefined)
    expect(await pending).toBe(true)
    expect(f.ctx.executionAuthority.capture(f.agent).scopeId).toBe(secondId)
  })

  it('keeps independent question claims after a failed response and refuses a missing merged scope', async () => {
    const f = await fixture()
    record(f, first())
    scopedReplies(f, [first(), second()])
    await f.ctx.executionAuthority.authorize('plugin-management', f.agent)
    const original = f.ctx.executionAuthority.capture(f.agent)
    f.setPrincipal(principal())
    f.responses.set('/question', async body => Response.json({ ...(body.questionId === 'bad' ? state() : second()), claimed: true }))
    const claims = await Promise.allSettled(['bad', 'good'].map(id =>
      f.ctx.executionAuthority.answer(f.agent.session, id as ExecutionQuestionId, {}, original)))
    expect(claims.map(result => result.status)).toEqual(['rejected', 'fulfilled'])
    expect(f.ctx.executionAuthority.capture(f.agent).scopeId).toBe(secondId)
    f.responses.set('/question', async () => Response.json({ ...first(), claimed: true }))
    f.responses.set('/combine', async () => Response.json(state('9', true)))
    await expect(f.ctx.executionAuthority.answer(f.agent.session, 'merge' as ExecutionQuestionId, {}, original))
      .rejects.toThrow('omitted the merged execution scope')
    expect(f.ctx.executionAuthority.capture(f.agent).scopeId).toBe(secondId)
    const acceptedCount = f.agent.session.snapshotEvents().filter(event => event.type === 'gateway/execution').length
    f.responses.set('/question', async () => Response.json({ ...second(), claimed: true }))
    await expect(f.ctx.executionAuthority.answer(f.agent.session, 'unscoped' as ExecutionQuestionId, {}))
      .rejects.toThrow('question execution scope is unavailable')
    f.responses.set('/combine', async () => Response.json(second()))
    await enterMessage(f, createUserMessage({ content: [], source: { kind: 'user',
      gatewayExecutionScope: f.ctx.executionAuthority.capture(f.agent) } }), 3)
    expect(f.agent.session.snapshotEvents().filter(event => event.type === 'gateway/execution')).toHaveLength(acceptedCount)
  })

  it('does not publish a legacy answer that arrives after a new independent scope was admitted', async () => {
    const f = await fixture()
    const original = f.ctx.executionAuthority.capture(f.agent)
    expect(original.scopeId).toBeUndefined()
    f.setPrincipal(principal())
    const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
    f.responses.set('/question', async () => {
      entered.resolve(undefined)
      await release.promise
      return Response.json({ ...state('20', true), claimed: true })
    })
    const answer = f.ctx.executionAuthority.answer(f.agent.session, 'legacy-in-flight' as ExecutionQuestionId, {}, original)
    const refused = expect(answer).rejects.toThrow('question execution scope is unavailable')
    await entered.promise
    record(f, second())
    release.resolve(undefined)
    await refused
    expect(f.ctx.executionAuthority.capture(f.agent).scopeId).toBe(secondId)
  })

  it('does not attach a late answer to a replacement Agent with the same Session id', async () => {
    const f = await fixture()
    record(f, first())
    const origin = f.ctx.executionAuthority.capture(f.agent)
    const replacementSession = Session.create(f.agent.id)
    const replacement = { ...f.agent, session: replacementSession } as Agent
    f.agents.set(f.agent.id, replacement)
    f.setPrincipal(principal())
    f.responses.set('/question', async () => Response.json({ ...second(), claimed: true }))
    expect(await f.ctx.executionAuthority.answer(f.agent.session, 'closed-origin' as ExecutionQuestionId, {}, origin)).toBe(true)
    expect(f.ctx.executionAuthority.capture(replacement)).toMatchObject({ inputs: [], unverifiedHistory: true })
    expect(f.ctx.sessionProjections.stateOf(f.agent.session, 'gateway-execution')?.state.scopeId).toBe(secondId)
  })

  it('inherits a running same-Session job and leaves a legacy origin explicitly unknown', async () => {
    const f = await fixture()
    record(f, first())
    const old = f.ctx.executionAuthority.capture(f.agent)
    record(f, second())
    scopedReplies(f, [first(), second()])
    const current = f.ctx.executionAuthority.capture(f.agent)
    await f.ctx.executionAuthority.runCaptured(f.agent, current,
      () => f.ctx.executionAuthority.relay(f.agent.session, old, MessageId('collect-active-job')))
    expect(f.ctx.executionAuthority.capture(f.agent).inputs).toEqual([B, A])
    const unknown = await f.ctx.executionAuthority.relay(f.agent.session, {
      parentSessionId: f.agent.id, inputs: [A], primaryActorUserId: 1, unverifiedHistory: false,
    }, MessageId('collect-unverifiable-job'))
    expect(unknown).toMatchObject({ inputs: [], unverifiedHistory: true })
  })

  it('keeps a scoped desktop confirmation from replacing an independent current execution', async () => {
    const f = await fixture()
    record(f, first())
    const old = f.ctx.executionAuthority.capture(f.agent)
    record(f, second())
    scopedReplies(f, [first(), second()])
    f.responses.set('/desktop-authorize', async (body) => {
      expect(body.scopeId).toBe(firstId)
      return Response.json(first())
    })
    const authority = f.ctx.executionAuthority as GatewayExecution
    expect(await f.ctx.executionAuthority.runCaptured(f.agent, old,
      () => authority.authorizeDesktop(f.agent, 'display-0', new AbortController().signal))).toMatchObject({ scopeId: firstId })
    expect(f.ctx.executionAuthority.capture(f.agent).scopeId).toBe(secondId)
  })

  it('refuses captured resource work after its Agent was replaced under the same Session id', async () => {
    const f = await fixture()
    record(f, first())
    f.responses.set('/register', async () => Response.json({ nextSequence: 1, policy: {
      sampleMs: 20, staleMs: 500, cpuTarget: 0.85, eventLoopTargetMs: 100, linuxMemoryReserveRatio: 0.1,
      maxQueued: 16, maxQueuedPerUser: 8, maxQueuedPerProject: 8, maxQueuedBytes: 64 * 1024, maxWaitMs: 10_000,
    } }))
    f.responses.set('/request', async () => Response.json({ state: 'active' }))
    f.responses.set('/statuses', async () => Response.json([{ state: 'active' }]))
    f.responses.set('/finish', async () => Response.json({}))
    const budget = await f.ctx.plugin(GatewayResourceBudget, { requestTimeoutMs: 1000, cleanupTimeoutMs: 3000 })
    cleanups.push(async () => { await budget.dispose() })
    const authority = f.ctx.executionAuthority, scope = authority.capture(f.agent)
    await authority.runCaptured(f.agent, scope, async () => {
      f.agents.set(f.agent.id, { ...f.agent })
      let lease: ResourceLease | undefined
      try {
        await expect(f.ctx.resourceBudget.acquire({ kind: 'model', sessionId: f.agent.id }).then((value) => {
          lease = value
          return value
        })).rejects.toThrow('execution owner is no longer active')
      } finally { await lease?.release() }
    })
    expect(f.requests.filter(request => request.path.endsWith('/resources/request'))).toHaveLength(0)
  })

  it('retains a captured callback and nested PTC identity while a newer request becomes current', async () => {
    const f = await fixture()
    record(f, first())
    const authority = f.ctx.executionAuthority
    const earlier = authority.capture(f.agent)
    expect(authority.current()).toBeUndefined()
    const entered = Promise.withResolvers<undefined>(), resume = Promise.withResolvers<undefined>()
    const oldWork = authority.runCaptured(f.agent, earlier, async () => {
      entered.resolve(undefined)
      await resume.promise
      expect(authority.current()).toEqual(earlier)
      return authority.capture(f.agent)
    })
    await entered.promise
    const token = Symbol('outer') as ToolExecutionToken
    const exec = { agent: f.agent, token, signal: new AbortController().signal } as ToolExecution
    await f.ctx.waterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' as const }))
    await expect(authority.authorize('execute', f.agent, exec.signal, exec)).resolves.toMatchObject({ scopeId: firstId })
    const otherSession = f.ctx.sessions.create(SessionId('other-tool-owner'))
    const other = { ...f.agent, id: otherSession.id, session: otherSession } as Agent
    f.agents.set(other.id, other)
    await expect(f.ctx.waterfall('tools/pre-execute', { ...exec, agent: other }, async () => ({ kind: 'allow' as const })))
      .rejects.toThrow('tool execution owner changed')
    record(f, second())
    resume.resolve(undefined)
    expect((await oldWork).scopeId).toBe(firstId)
    expect(authority.capture(f.agent).scopeId).toBe(secondId)
    f.responses.set('/authorize', async body => body.scopeId === firstId && body.capability === 'auto-review'
      ? new Response(null, { status: 403 }) : Response.json(body.scopeId === firstId ? first() : second()))
    f.setMode('auto')
    const nested = { ...exec, token: Symbol('nested') as ToolExecutionToken, parent: { token: token, host: undefined } }
    await expect(f.ctx.waterfall('tools/pre-execute', nested, async () => ({ kind: 'allow' as const })))
      .rejects.toThrow(/Gateway refused/)
    await expect(authority.authorize('auto-review', f.agent)).resolves.toMatchObject({ scopeId: secondId })
    expect(await f.ctx.waterfall('tools/execute', exec, async () => ({ isError: false as const,
      value: authority.capture(f.agent).scopeId ?? null, content: [] }))).toMatchObject({ value: firstId })
    await f.ctx.waterfall('tools/post-execute', exec, { isError: false, value: null, content: [] }, async () => ({ kind: 'accept' as const }))
    await expect(f.ctx.waterfall('tools/pre-execute', { ...nested, token: Symbol('another') as ToolExecutionToken }, async () => ({ kind: 'allow' as const })))
      .rejects.toThrow(/parent tool execution identity/)
    await expect(f.ctx.waterfall('tools/execute', exec, async () => ({ isError: false as const, value: null, content: [] })))
      .rejects.toThrow(/tool execution identity/)
    expect(() => authority.runCaptured(f.agent, { ...earlier, parentSessionId: SessionId('wrong') }, () => null)).toThrow(/owner/)
  })

  it('leaves unowned calls unchanged and revokes only tools owned by the disposed Agent', async () => {
    const f = await fixture()
    record(f, first())
    scopedReplies(f, [first()])
    const unowned = { token: Symbol('unowned') as ToolExecutionToken, signal: new AbortController().signal } as ToolExecution
    const value = { isError: false as const, value: 'unowned', content: [] }
    expect(await f.ctx.waterfall('tools/execute', unowned, async () => value)).toBe(value)
    const otherSession = f.ctx.sessions.create(SessionId('other'))
    const other = { ...f.agent, id: otherSession.id, session: otherSession } as Agent
    f.agents.set(other.id, other)
    otherSession.append('gateway/scoped-execution', { version: 1 })
    otherSession.append('gateway/execution', { kind: 'accepted', state: first() })
    const own = { ...unowned, agent: f.agent, token: Symbol('own') as ToolExecutionToken }
    const foreign = { ...unowned, agent: other, token: Symbol('foreign') as ToolExecutionToken }
    for (const exec of [own, foreign]) await f.ctx.waterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' as const }))
    const started = Promise.withResolvers<undefined>()
    const finished = f.ctx.waterfall('tools/execute', own, async () => {
      started.resolve(undefined)
      await new Promise<undefined>((resolve) => { own.signal.addEventListener('abort', () => { resolve(undefined) }, { once: true }) })
      return { ...value, value: 'released' }
    })
    await started.promise
    await f.ctx.serial('agent/disposed', { agent: f.agent } as never)
    expect((await finished).value).toBe('released')
    expect(await f.ctx.waterfall('tools/execute', foreign, async () => value)).toBe(value)
    await expect(f.ctx.waterfall('tools/execute', own, async () => value)).rejects.toThrow('tool execution identity is unavailable')
    await f.ctx.waterfall('tools/post-execute', foreign, value, async () => ({ kind: 'accept' as const }))
  })

  it('attests an interactive Remote initiator without changing another active request', async () => {
    const f = await fixture()
    record(f, first())
    f.setPrincipal(principal())
    f.responses.set('/input', async () => Response.json({ inputId: B }))
    f.responses.set('/enter', async () => Response.json(second()))
    const result = await f.ctx.executionAuthority.runRequest(f.agent, { endpoint: 'goals/resume', args: { agentId: f.agent.id } }, () => {
      return f.ctx.executionAuthority.capture(f.agent)
    })
    expect(result.scopeId).toBe(secondId)
    expect(f.ctx.executionAuthority.capture(f.agent).scopeId).toBe(firstId)
    expect(f.requests.findLast(row => row.path.endsWith('/enter'))?.body).toMatchObject({ currentScopeId: null, inputId: B })
    f.setPrincipal(undefined)
    expect(await f.ctx.executionAuthority.runRequest(f.agent, {}, () => 'local callback')).toBe('local callback')
  })

  it('keeps the delegated participants when a human command targets a child or an already captured root operation', async () => {
    const f = await fixture()
    record(f, first())
    const origin = f.ctx.executionAuthority.capture(f.agent)
    const childSession = f.ctx.sessions.create(SessionId('command-child'), { meta: { parentSession: f.agent.id } })
    const child = { ...f.agent, id: childSession.id, session: childSession } as Agent
    f.agents.set(child.id, child)
    f.owners.set(child.id, f.agent)
    f.setPrincipal(principal())
    f.responses.set('/input', async () => Response.json({ inputId: B }))
    const command = vi.fn(() => 'executed')
    await expect(f.ctx.executionAuthority.runRequest(child, { command: 'resume' }, command))
      .rejects.toThrow('delegated execution scope is unavailable')
    expect(command).not.toHaveBeenCalled()
    expect(f.requests.some(request => request.path.endsWith('/enter'))).toBe(false)
    f.ctx.executionAuthority.inherit(childSession, origin)
    f.responses.set('/inherit', async () => Response.json(first()))
    const mixed = { ...state('8', true), scopeId: secondId }
    f.responses.set('/enter', async (body) => {
      expect(body.currentScopeId).toBe(firstId)
      return Response.json(mixed)
    })
    f.responses.set('/authorize', async () => new Response(null, { status: 403 }))
    await expect(f.ctx.executionAuthority.runRequest(child, { command: 'resume' }, async () => {
      expect(f.ctx.executionAuthority.capture(child).inputs).toEqual([A, B])
      await f.ctx.executionAuthority.authorize('auto-review', child)
      return command()
    })).rejects.toThrow('Gateway refused')
    record(f, second())
    const inherited = await f.ctx.executionAuthority.runCaptured(f.agent, origin, () =>
      f.ctx.executionAuthority.runRequest(f.agent, { command: 'nested-resume' }, () => f.ctx.executionAuthority.capture(f.agent)))
    expect(inherited.inputs).toEqual([A, B])
    expect(f.ctx.executionAuthority.capture(f.agent).inputs).toEqual([B])
    expect(command).not.toHaveBeenCalled()
  })

  it('keeps late question answers on their captured execution and reconstructs the selected scope after cold read', async () => {
    const f = await fixture()
    record(f, first())
    const old = f.ctx.executionAuthority.capture(f.agent)
    record(f, second())
    f.setPrincipal(principal())
    const answer = { ...state('7', true), scopeId: '10000000-0000-4000-8000-000000000003' as ExecutionScopeId }
    f.responses.set('/question', async () => Response.json({ ...answer, claimed: true }))
    expect(await f.ctx.executionAuthority.answer(f.agent.session, 'question' as ExecutionQuestionId, { yes: true }, old)).toBe(true)
    expect(f.ctx.executionAuthority.capture(f.agent).scopeId).toBe(secondId)
    expect(f.ctx.executionAuthority.runCaptured(f.agent, old, () => f.ctx.executionAuthority.capture(f.agent)).scopeId).toBe(answer.scopeId)
    f.responses.set('/capture', async (body) => { expect(body.scopeId).toBe(secondId); return Response.json(second()) })
    expect((await f.ctx.executionAuthority.captureSession(f.agent.id)).scopeId).toBe(secondId)
  })

  it('revokes only an old job while the independent current request retains its qualification', async () => {
    const f = await fixture()
    record(f, first())
    const old = f.ctx.executionAuthority.capture(f.agent)
    f.responses.set('/authorize', async body => Response.json(body.scopeId === firstId ? first() : second()))
    await f.ctx.executionAuthority.authorize('auto-review', f.agent)
    record(f, second())
    await f.ctx.executionAuthority.authorize('auto-review', f.agent)
    const current = f.ctx.executionAuthority.capture(f.agent)
    const jobs = [
      { id: 'old', owner: f.agent.id, status: 'running', executionScope: old },
      { id: 'current', owner: f.agent.id, status: 'running', executionScope: current },
    ]
    const kill = vi.fn((id: string) => { jobs.find(job => job.id === id)!.status = 'killed' })
    const wait = vi.fn(async (id: string) => jobs.find(job => job.id === id))
    f.ctx.provide('jobs', { list: () => jobs, events: { subscribe: () => () => {} }, kill, wait } as never)
    const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
    f.responses.set('/authorize', async (body) => {
      if (body.scopeId === firstId) return new Response(null, { status: 403 })
      entered.resolve(undefined)
      await release.promise
      return Response.json(second())
    })
    const checkingCurrent = f.ctx.executionAuthority.authorize('auto-review', f.agent)
    await entered.promise
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    await vi.waitFor(() => { expect(kill).toHaveBeenCalledOnce(); expect(wait).toHaveBeenCalledOnce() })
    expect(kill.mock.calls[0]?.[0]).toBe('old')
    expect(f.cancel).not.toHaveBeenCalled()
    release.resolve(undefined)
    await expect(checkingCurrent).resolves.toMatchObject({ scopeId: secondId })
    expect(jobs[1]?.status).toBe('running')
    f.stream.error(new Error('all authorization updates unavailable'))
    await vi.waitFor(() => { expect(kill).toHaveBeenCalledTimes(2); expect(f.cancel).toHaveBeenCalledOnce() })
    expect(jobs[1]?.status).toBe('killed')
  })

  it('aborts a revoked detached tool without cancelling another current execution', async () => {
    const f = await fixture()
    record(f, first())
    scopedReplies(f, [first(), second()])
    const original = new AbortController(), token = Symbol('detached') as ToolExecutionToken
    const exec = { agent: f.agent, token, signal: original.signal } as ToolExecution
    await f.ctx.waterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' as const }))
    const entered = Promise.withResolvers<undefined>()
    const execution = f.ctx.waterfall('tools/execute', exec, async () => {
      entered.resolve(undefined)
      await new Promise<void>((resolve) => { exec.signal.addEventListener('abort', () =>{  resolve() }, { once: true }) })
      return { isError: true as const, error: { message: 'revoked' }, content: [] }
    })
    await entered.promise
    record(f, second())
    f.responses.set('/authorize', async body => body.scopeId === firstId ? new Response(null, { status: 403 }) : Response.json(second()))
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    const result = await execution
    await f.ctx.waterfall('tools/post-execute', exec, result, async () => ({ kind: 'accept' as const }))
    expect(result.isError).toBe(true)
    expect(f.cancel).not.toHaveBeenCalled()
    expect(exec.signal).toBe(original.signal)
    expect(original.signal.aborted).toBe(false)
    await expect(f.ctx.executionAuthority.authorize('auto-review', f.agent)).resolves.toMatchObject({ scopeId: secondId })
  })

  it('keeps pending human input visible when its current execution loses permission', async () => {
    const f = await fixture()
    record(f, first())
    const pending = createUserMessage({ source: { kind: 'user', gatewayExecutionInput: B }, content: [{ type: 'text', text: 'next request' }] })
    Object.assign(f.agent, { inbox: { nextStep: [], nextTurn: [pending] } })
    f.responses.set('/authorize', async () => new Response(null, { status: 403 }))
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    await vi.waitFor(() => { expect(f.cancel).toHaveBeenCalledOnce() })
    const cancelled = f.cancel.mock.calls[0]?.[0] as { kind: string; reason: string }
    expect(cancelled.kind).toBe('hook')
    expect(cancelled.reason).toContain('Send a new message to continue.')
    expect(f.cancel.mock.calls[0]?.[1]).toEqual({ keepInbox: true })
    expect(f.agent.inbox.nextTurn).toEqual([pending])
  })

  it('checks an uncached old job scope without cancelling another Agent or current scope', async () => {
    const f = await fixture()
    record(f, second())
    scopedReplies(f, [first(), second()])
    await f.ctx.executionAuthority.authorize('auto-review', f.agent)
    const otherSession = f.ctx.sessions.create(SessionId('unrelated-agent'))
    const cancelOther = vi.fn()
    const other = { ...f.agent, id: otherSession.id, session: otherSession, cancel: cancelOther } as Agent
    otherSession.append('gateway/scoped-execution', { version: 1 })
    otherSession.append('gateway/execution', { kind: 'accepted', state: second() })
    f.agents.set(other.id, other)
    const exec = { agent: other, token: Symbol('other-tool') as ToolExecutionToken, signal: new AbortController().signal } as ToolExecution
    await f.ctx.waterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' as const }))
    const job = { id: 'uncached-old', status: 'running', owner: f.agent.id,
      executionScope: { parentSessionId: f.agent.id, scopeId: firstId, inputs: [A], primaryActorUserId: 1, unverifiedHistory: false } }
    const kill = vi.fn(() => { job.status = 'killed' })
    const wait = vi.fn(async () => job)
    f.ctx.provide('jobs', { list: () => [job], events: { subscribe: () => () => {} }, kill, wait } as never)
    f.responses.set('/authorize', async body => body.scopeId === firstId ? new Response(null, { status: 403 }) : Response.json(second()))
    f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    await vi.waitFor(() => { expect(wait).toHaveBeenCalledOnce() })
    expect(kill).toHaveBeenCalledWith(job.id, f.agent.id, expect.stringContaining('revoked'))
    expect(f.cancel).not.toHaveBeenCalled()
    expect(cancelOther).not.toHaveBeenCalled()
    await f.ctx.waterfall('tools/post-execute', exec, { isError: false, value: null, content: [] }, async () => ({ kind: 'accept' as const }))
  })

  it('reports a detached revoked tool that has not released its resources', async () => {
    const f = await fixture({ config: { jobStopTimeoutMs: 20 } })
    record(f, first())
    scopedReplies(f, [first(), second()])
    const exec = { agent: f.agent, token: Symbol('stalled-tool') as ToolExecutionToken, signal: new AbortController().signal } as ToolExecution
    await f.ctx.waterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' as const }))
    const entered = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
    const executing = f.ctx.waterfall('tools/execute', exec, async () => {
      entered.resolve(undefined)
      await release.promise
      return { isError: false as const, value: null, content: [] }
    })
    await entered.promise
    record(f, second())
    const warn = vi.spyOn(f.ctx.logger, 'warn').mockImplementation(() => {})
    f.responses.set('/authorize', async body => body.scopeId === firstId ? new Response(null, { status: 403 }) : Response.json(second()))
    try {
      f.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
      await vi.waitFor(() => { expect(warn).toHaveBeenCalledWith('Gateway execution cancellation did not settle: %o', expect.any(AggregateError)) })
      const error = warn.mock.calls[0]?.[1] as AggregateError
      expect(error.errors).toHaveLength(1)
      expect(error.errors[0]).toEqual(new Error('A revoked tool call has not released its resources.'))
      expect(f.cancel).not.toHaveBeenCalled()
    } finally {
      release.resolve(undefined)
      const result = await executing
      await f.ctx.waterfall('tools/post-execute', exec, result, async () => ({ kind: 'accept' as const }))
      warn.mockRestore()
    }
  })

  it('correlates enter and authorize operation IDs on model-input-timing when headers are present', async () => {
    const f = await fixture({ modelTimings: true })
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const emitInputTurn = async (turn: number, withHeaders: boolean): Promise<Record<string, unknown>> => {
      const enterHeaders = withHeaders ? { 'x-dsh-operation-id': '00000000-0000-4000-8000-000000000101' } : undefined
      const authHeaders = withHeaders ? { 'x-dsh-operation-id': '00000000-0000-4000-8000-000000000202' } : undefined
      f.responses.set('/enter', async () => Response.json(state(), enterHeaders === undefined ? undefined : { headers: enterHeaders }))
      f.responses.set('/authorize', async () => Response.json(state(), authHeaders === undefined ? undefined : { headers: authHeaders }))
      const message = createUserMessage({ source: { kind: 'user', gatewayExecutionInput: A }, content: [{ type: 'text', text: `hello-${String(turn)}` }] })
      f.ctx.emit('agent/inbox/inserted', { agent: f.agent, message } as never)
      f.ctx.emit('agent/inbox/claimed', { agent: f.agent, message } as never)
      const signal = new AbortController().signal
      await f.ctx.waterfall('system-prompt/assemble', {} as never, { agent: f.agent, signal } as never, async () => ({} as never))
      await f.ctx.waterfall('agent/pre-step', { agent: f.agent, messages: [message], signal } as never, async () => ({ kind: 'enter' as const, messages: [message] }))
      await f.ctx.serial('agent/message-entered', { agent: f.agent, event: { data: message }, turn, step: 0, signal } as never)
      await f.ctx.waterfall('agent/request', { agent: f.agent, turn, step: 0, signal } as never, async () => undefined as never)
      f.ctx.emit('agent/assistant-stream', { agent: f.agent, frame: { type: 'start', turn, step: 0 } } as never)
      const prefix = '[model-input-timing] '
      const raw = String(info.mock.calls.at(-1)?.[0])
      expect(raw.startsWith(prefix)).toBe(true)
      return JSON.parse(raw.slice(prefix.length)) as Record<string, unknown>
    }
    try {
      const correlated = await emitInputTurn(1, true)
      expect(correlated.enterOperationId).toBe('00000000-0000-4000-8000-000000000101')
      expect(correlated.authorizeOperationId).toBe('00000000-0000-4000-8000-000000000202')
      const plain = await emitInputTurn(2, false)
      expect(plain).not.toHaveProperty('enterOperationId')
      expect(plain).not.toHaveProperty('authorizeOperationId')
    } finally {
      info.mockRestore()
    }
  })
})

it('invalidates dedicated verification independently of SSH mounts and ordinary execution', async () => {
  const ordinary = await fixture({ kind: 'project' })
  expect(ordinary.ctx.get('verificationAuthorization')).toBeUndefined()
  const personal = await fixture({ config: { verificationHosts: true } })
  expect(personal.ctx.get('verificationAuthorization')).toBeUndefined()
  const project = await fixture({ kind: 'project', config: { verificationHosts: true } })
  const updates = project.ctx.get('verificationAuthorization')
  if (!updates) throw new Error('missing verification authority')
  const changed = vi.fn(), ssh = vi.fn()
  const onChange = updates.onInvalidated(changed)
  const onSsh = project.ctx.get('sshAuthorization')!.onInvalidated(ssh)
  try {
    expect(project.request.mock.calls.some(([path]) => path.endsWith('/execution/watch?projectQuestions=1&verification=1'))).toBe(true)
    const call = { agent: project.agent, callId: ToolCallId('verify'), action: 'verify' as const }
    const signal = new AbortController().signal
    await expect(updates.resolveForTool(7, call, signal)).rejects.toThrow('one verified project operator')
    const scopeId = '30000000-0000-4000-8000-000000000003' as ExecutionScopeId
    project.setAuthorize(async () => ({ ...state('2'), scopeId }))
    const config = { host: 'ci-b', node: '/bin/node', helper: '/opt/helper.js', helperHash: 'a'.repeat(64), workspace: '/git/base' }
    project.responses.set('/verification-host', async (body) => {
      expect(body).toEqual({ sessionId: project.agent.id, scopeId, callId: 'verify', targetId: 7, action: 'verify' })
      return Response.json({
        userId: 1, revision: '2', verificationId: '4c51c6e8-657b-4ffd-bdfa-18482586b12a', config,
        verificationTasks: [{ name: 'unit', argv: ['npm', 'test'] }],
      })
    })
    const grant = await updates.resolveForTool(7, call, signal)
    expect(grant.signal.aborted).toBe(false)
    project.stream.enqueue(new TextEncoder().encode('{"type":"verification/changed"}\n'))
    await nextTurn()
    expect(changed).toHaveBeenCalledOnce()
    expect(grant.signal.aborted).toBe(true)
    expect(ssh).not.toHaveBeenCalled()
    await expect(project.ctx.executionAuthority.authorize('execute', project.agent)).resolves.toBeDefined()
    project.stream.enqueue(new TextEncoder().encode('{"type":"invalidate","userId":1}\n'))
    await nextTurn()
    expect(changed).toHaveBeenCalledTimes(2)
    expect(ssh).toHaveBeenCalledOnce()
  } finally {
    onChange[Symbol.dispose]()
    onSsh[Symbol.dispose]()
  }
})

it('negotiates hints only for project watches and keeps the original watch active after a decision change', async () => {
  const project = await fixture({ kind: 'project' })
  const hint = Promise.withResolvers<undefined>()
  project.ctx.on('project-questions/changed', () => { hint.resolve(undefined) })
  const count = project.request.mock.calls.filter(([path]) => path.includes('/execution/watch')).length
  expect(project.request.mock.calls.some(([path]) => path.endsWith('/execution/watch?projectQuestions=1'))).toBe(true)
  project.stream.enqueue(new TextEncoder().encode('{"type":"project-questions/changed"}\n'))
  await hint.promise
  await expect(project.ctx.executionAuthority.authorize('execute', project.agent)).resolves.toBeDefined()
  expect(project.request.mock.calls.filter(([path]) => path.includes('/execution/watch'))).toHaveLength(count)
  const personal = await fixture()
  expect(personal.request.mock.calls.some(([path]) => path.endsWith('/execution/watch'))).toBe(true)
})

it('rejects an ordinary historical human message before a project execution input can enter', async () => {
  const f = await fixture({ kind: 'project' })
  const authority = f.ctx.executionAuthority
  if (authority.enterProjectReply === undefined) throw new Error('the managed authority must verify project replies')
  const count = () => f.requests.filter(request => request.path.endsWith('/enter')).length
  const before = count()
  const msg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'a separate message' }] })
  const event = f.agent.session.append('user/message', msg, { surfaceOp: 'append' })
  await expect(authority.enterProjectReply(f.agent, event, 'scope' as ExecutionScopeId, 1, new AbortController().signal)).rejects.toThrow()
  expect(count()).toBe(before)
})

it('retains every adopted answerer in a shared turn and refuses replacement of its original work scope', async () => {
  const f = await fixture({ kind: 'project' })
  await f.ctx.plugin(UserQuestions)
  const oldScope = '20000000-0000-4000-8000-000000000001' as ExecutionScopeId
  const enteredA = '20000000-0000-4000-8000-000000000002' as ExecutionScopeId
  const enteredB = '20000000-0000-4000-8000-000000000003' as ExecutionScopeId
  const combined = '20000000-0000-4000-8000-000000000004' as ExecutionScopeId
  const session = f.agent.session
  const signal = new AbortController().signal
  const authority = f.ctx.executionAuthority
  if (authority.enterProjectReply === undefined) throw new Error('the managed authority must verify project replies')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const decisions = [A, B].map((input, index) => {
    const id = 'decision-' + String(index) as ProjectDecisionId
    const callId = ToolCallId('ask-' + String(index))
    session.append('project-question/opened', { decisionId: id, callId, scopeId: oldScope, questions: [{ id: 'when', question: 'When?' }] })
    return { input, callId, id }
  })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const replies = decisions.map(({ input, callId, id }) => session.append('user/message', createUserMessage({
    source: { kind: 'user-question-reply', callId, outcome: 'answered', gatewayExecutionInput: input, projectDecision: { id, version: 2 } },
    content: [{ type: 'text', text: 'Monday' }],
  }), { surfaceOp: 'append' }))
  session.append('turn/start', { turn: 2 })
  for (const reply of replies) {
    const source = reply.data.source
    if (source.kind !== 'user-question-reply' || source.projectDecision === undefined) throw new Error('the fixture requires an adopted answer')
    session.append('project-question/continuation', { turn: 2, decisionId: source.projectDecision.id, version: 2, adoptedEventSeq: reply.seq })
  }
  f.responses.set('/enter', async body => Response.json(body.inputId === A ? { ...state('2'), scopeId: enteredA }
    : { ...state('3'), scopeId: enteredB, primaryActorUserId: 2, actors: [{ userId: 2 }], inputs: [B] }))
  f.responses.set('/combine', async () => Response.json({ ...state('4', true), scopeId: combined }))
  const [first] = replies
  if (first === undefined) throw new Error('the fixture requires a first answer')
  await expect(authority.enterProjectReply(f.agent, first, enteredB, 2, signal)).rejects.toThrow('original project work')
  expect(f.requests.filter(request => request.path.endsWith('/enter'))).toHaveLength(0)
  for (const reply of replies) await authority.enterProjectReply(f.agent, reply, oldScope, 2, signal)
  expect(f.requests.filter(request => request.path.endsWith('/enter')).map(request => request.body.currentScopeId)).toEqual([oldScope, oldScope])
  expect(f.requests.find(request => request.path.endsWith('/combine'))?.body.scopeIds).toEqual([enteredA, enteredB])
  expect(authority.capture(f.agent)).toMatchObject({ scopeId: combined, inputs: [A, B] })
})
