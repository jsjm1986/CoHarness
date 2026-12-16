/** Managed SSH resolution binds the live caller, the revocation epoch, and per-mount lifetimes. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it, vi } from 'vitest'
import type { GatewayRuntime, GatewayRequestPrincipal } from '@deepseek-ai/dsh-gateway-runtime'
import { GatewaySshAuthorization } from '../src/ssh.ts'

const services: GatewaySshAuthorization[] = []
afterEach(() => { for (const service of services.splice(0)) service.dispose() })
const config = {
  host: 'builder', node: '/usr/bin/node', helper: '/opt/dsh/helper.js', helperHash: 'a'.repeat(64),
  workspace: '/srv/work', requestTimeoutMs: 5_000, bootstrapPath: '/opt/dsh/ptc.js', bootstrapHash: 'b'.repeat(64),
  maxFrameBytes: 1024, maxPending: 4, leaseMs: 10_000,
}
function fixture(identity: { kind: 'user' | 'project'; id: number } = { kind: 'project', id: 7 }) {
  let principal: GatewayRequestPrincipal | undefined =
    { claims: { user: { id: 12 }, expiresAt: Date.now() + 60_000 } } as GatewayRequestPrincipal
  let available = true
  const request = vi.fn<GatewayRuntime['request']>(async () => Response.json({ userId: 12, config }))
  const runtime = { interactive: () => principal, request, identity: { kind: identity.kind, id: identity.id, generation: 1 } }
  const service = new GatewaySshAuthorization(runtime, () => available)
  services.push(service)
  return { service, request, signal: new AbortController().signal,
    principal: (value: GatewayRequestPrincipal | undefined) => { principal = value }, available: (value: boolean) => { available = value } }
}

it('resolves coordinates for the interactive caller and returns a revocable signal', async () => {
  const f = fixture()
  const resolved = await f.service.resolve(42, f.signal)
  expect(resolved.userId).toBe(12)
  expect(resolved.config).toEqual({
    host: config.host, helper: config.helper, helperHash: config.helperHash, workspace: config.workspace,
    launch: { kind: 'node-script', node: config.node, bootstrapPath: config.bootstrapPath, bootstrapHash: config.bootstrapHash },
    requestTimeoutMs: config.requestTimeoutMs, maxFrameBytes: config.maxFrameBytes,
    maxPending: config.maxPending, leaseMs: config.leaseMs,
  })
  expect(resolved.signal.aborted).toBe(false)
  expect(JSON.parse(f.request.mock.calls[0]![1]!.body as string)).toEqual({ targetId: 42 })
  expect(f.request.mock.calls[0]![1]!.principal).toMatchObject({ claims: { user: { id: 12 } } })
  f.service.invalidate({ userId: 12 })
  expect(resolved.signal.aborted).toBe(true)
})

it.each([undefined, { claims: { purpose: 'webhook-dispatch', expiresAt: Date.now() + 60_000 } },
  { claims: { expiresAt: 0 } }])('refuses missing, restricted or expired interactive users (%j)', async (principal) => {
  const f = fixture(); f.principal(principal as GatewayRequestPrincipal | undefined)
  await expect(f.service.resolve(1, f.signal)).rejects.toMatchObject({ code: 'ssh/forbidden' })
  expect(f.request).not.toHaveBeenCalled()
})

it('requires a live revocation stream and rejects authority changes during resolution', async () => {
  const f = fixture()
  f.available(false)
  await expect(f.service.resolve(1, f.signal)).rejects.toMatchObject({ code: 'ssh/forbidden' })
  f.available(true)
  await expect(f.service.resolve(1, AbortSignal.abort())).rejects.toThrow()
  f.request.mockImplementationOnce(async () => { f.service.invalidate({ userId: 12 }); return Response.json({ userId: 12, config }) })
  await expect(f.service.resolve(1, f.signal)).rejects.toMatchObject({ code: 'ssh/forbidden' })
  f.request.mockImplementationOnce(async () => { f.available(false); return Response.json({ userId: 12, config }) })
  await expect(f.service.resolve(1, f.signal)).rejects.toMatchObject({ code: 'ssh/forbidden' })
})

it.each([null, {}, [], { userId: 99, config }, { userId: 12 }, { userId: 12, config: { host: 'x' } },
  { userId: 12, config: { ...config, extra: 'key' } }])('refuses malformed or wrong-user replies (%j)', async (value) => {
  const f = fixture(); f.request.mockResolvedValueOnce(Response.json(value))
  await expect(f.service.resolve(1, f.signal)).rejects.toMatchObject({ code: 'ssh/forbidden' })
})

it.each([null, 'refused'])('refuses a denied resolution without a live grant (%j)', async (body) => {
  const f = fixture(); f.request.mockResolvedValueOnce(new Response(body, { status: 403 }))
  await expect(f.service.resolve(1, f.signal)).rejects.toMatchObject({ code: 'ssh/forbidden' })
})

it.each(['throw', 'reject'] as const)('preserves SSH refusal when unused body cancellation fails by %s', async (kind) => {
  const f = fixture()
  const response = new Response('denied', { status: 403 })
  const body = response.body!
  vi.spyOn(body, 'cancel').mockImplementation(() => {
    if (kind === 'throw') throw new Error('body cancellation failed')
    return Promise.reject(new Error('body cancellation failed'))
  })
  f.request.mockResolvedValueOnce(response)
  await expect(f.service.resolve(1, f.signal)).rejects.toMatchObject({ code: 'ssh/forbidden' })
})

it('narrows revocation to the invalidated subject', async () => {
  const f = fixture()
  const first = await f.service.resolve(1, f.signal)
  const second = await f.service.resolve(2, f.signal)
  f.service.invalidate({ userId: 99 })
  f.service.invalidate({ projectId: 8 })
  expect(first.signal.aborted).toBe(false)
  expect(second.signal.aborted).toBe(false)
  f.service.invalidate({ projectId: 7 })
  expect(first.signal.aborted).toBe(true)
  expect(second.signal.aborted).toBe(true)
})

it('notifies listeners and revokes every grant on a broadcast invalidation', async () => {
  const f = fixture()
  const resolved = await f.service.resolve(1, f.signal)
  const seen: unknown[] = []
  using _sub = f.service.onInvalidated((subject) => { seen.push(subject) })
  f.service.invalidate()
  expect(seen).toEqual([{}])
  expect(resolved.signal.aborted).toBe(true)
  const fresh = await f.service.resolve(1, f.signal)
  expect(fresh.signal.aborted).toBe(false)
})

it('cancels every grant when its provider is disposed', async () => {
  const f = fixture()
  const resolved = await f.service.resolve(1, f.signal)
  f.service.dispose()
  expect(resolved.signal.aborted).toBe(true)
  await expect(f.service.resolve(1, f.signal)).rejects.toThrow()
})

it('resolves a minimal configuration under the provider lifetime and releases the mount explicitly', async () => {
  const minimal = {
    host: 'builder', node: '/usr/bin/node', helper: '/opt/dsh/helper.js', helperHash: 'a'.repeat(64),
    workspace: '/srv/work',
  }
  const f = fixture()
  f.request.mockResolvedValueOnce(Response.json({ userId: 12, config: minimal }))
  const resolved = await f.service.resolve(1)
  expect(resolved.config).toEqual({
    host: minimal.host, helper: minimal.helper, helperHash: minimal.helperHash, workspace: minimal.workspace,
    launch: { kind: 'node-script', node: minimal.node },
  })
  resolved.release?.()
  expect(resolved.signal.aborted).toBe(true)
})

it('carries a declared password credential reference into the released configuration', async () => {
  const f = fixture()
  f.request.mockResolvedValueOnce(Response.json({ userId: 12, config: { ...config, passwordRef: 'SSH_BUILDER_PASSWORD' } }))
  await expect(f.service.resolve(1, f.signal)).resolves.toMatchObject({ config: { passwordRef: 'SSH_BUILDER_PASSWORD' } })
})

it('scopes grants to the caller alone under a user runtime identity', async () => {
  const f = fixture({ kind: 'user', id: 9 })
  const resolved = await f.service.resolve(1, f.signal)
  f.service.invalidate({ projectId: 7 })
  expect(resolved.signal.aborted).toBe(false)
  f.service.invalidate({ userId: 12 })
  expect(resolved.signal.aborted).toBe(true)
})

it('notifies live listeners that disposal revoked every mount', () => {
  const f = fixture()
  const seen: unknown[] = []
  f.service.onInvalidated((subject) => { seen.push(subject) })
  f.service.dispose()
  expect(seen).toEqual([{}])
})

it('isolates dedicated task grants from personal SSH, credential references, stale actors and subsequent revocations', async () => {
  const f = fixture()
  const personal = fixture({ kind: 'user', id: 12 })
  const { host, node, helper, helperHash, workspace } = config
  const response = {
    userId: 12, verificationId: '4c51c6e8-657b-4ffd-bdfa-18482586b12a', revision: '2', config: { host, node, helper, helperHash, workspace },
    verificationTasks: [{ name: 'unit', argv: ['npm', 'test'] }],
  }
  const input = { agent: { id: SessionId('test') } as Agent, callId: 'call' as ToolCallId, action: 'verify' as const }
  const resolve = vi.fn(async () => ({ actor: 12, response }))
  await expect(personal.service.verification(7, input, f.signal, resolve)).rejects.toMatchObject({ code: 'ssh/forbidden' })
  expect(resolve).not.toHaveBeenCalled()
  for (const value of [{ ...response, userId: 13 }, { ...response, config }, { ...response, verificationTasks: [] }]) {
    await expect(f.service.verification(7, input, f.signal, async () => ({ actor: 12, response: value }))).rejects.toMatchObject({ code: 'ssh/forbidden' })
  }
  const authorized = await f.service.verification(7, input, f.signal, resolve)
  expect(resolve).toHaveBeenCalledWith({ targetId: 7, sessionId: 'test', callId: 'call', action: 'verify' }, expect.any(AbortSignal))
  expect(authorized).toMatchObject({ verificationId: response.verificationId, verificationTasks: response.verificationTasks })
  expect(f.request).not.toHaveBeenCalled()
  f.service.invalidate({ userId: 12 })
  expect(authorized.signal.aborted).toBe(true)
})
