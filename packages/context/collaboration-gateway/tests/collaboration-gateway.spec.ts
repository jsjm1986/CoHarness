import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { GatewayRequestPrincipal } from '@deepseek-ai/dsh-gateway-runtime'
import { SessionId } from '@deepseek-ai/dsh-session'
import { collaborationCapabilities } from '@deepseek-ai/dsh-collaboration'
import GatewayCollaboration from '../src/index.ts'

const PRINCIPAL: GatewayRequestPrincipal = {
  assertion: 'assertion',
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

describe('GatewayCollaboration', () => {
  it('invalidates retained authorities when the provider unloads', async () => {
    const request = vi.fn(() => Promise.resolve(new Response(JSON.stringify({
      access: {
        sessionId: 'session-1',
        rootSessionId: 'session-1',
        mode: 'rw',
        canRead: true,
        canWrite: true,
        canManage: false,
        projectId: 41,
        visibility: 'project',
        creatorUserId: 9,
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const runtime = {
      requireCurrent: () => PRINCIPAL,
      request,
      sessionCreation: () => undefined,
    }
    const ctx = new Context()
    ctx.provide('gatewayRuntime', runtime)
    const fiber = ctx.plugin(GatewayCollaboration)
    await fiber.await()
    const authority = ctx.collaboration.capture()
    expect(authority.signal.aborted).toBe(false)

    await expect(authority.authorize(SessionId('session-1'), 'read')).resolves.toMatchObject({ canRead: true })
    expect(request).toHaveBeenCalledTimes(1)
    await fiber.dispose()
    expect(authority.signal.aborted).toBe(true)
    await expect(authority.authorize(SessionId('session-1'), 'read'))
      .rejects.toMatchObject({ code: 'gateway-unavailable' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('reads verified replacement signatures from one retained handle without changing participant permissions', async () => {
    let current = PRINCIPAL
    const socket = new AbortController()
    const principal: GatewayRequestPrincipal = {
      get assertion() { return current.assertion }, get claims() { return current.claims }, signal: socket.signal,
    }
    const request = vi.fn(async (_path: string, init: { principal?: GatewayRequestPrincipal }) => {
      expect(init.principal?.assertion).toBe(current.assertion)
      return new Response(JSON.stringify({ sessionIds: ['session-1'] }), { headers: { 'content-type': 'application/json' } })
    })
    const ctx = new Context()
    ctx.provide('gatewayRuntime', { requireCurrent: () => principal, request, sessionCreation: () => undefined })
    const fiber = ctx.plugin(GatewayCollaboration)
    await fiber.await()
    try {
      const authority = ctx.collaboration.capture()
      current = { assertion: 'verified-replacement', claims: { ...PRINCIPAL.claims, expiresAt: 20, nonce: 'replacement' } }
      expect(authority.expiresAt).toBe(20)
      expect(authority.participant.role).toBe('user')
      await expect(authority.readableSessionIds([SessionId('session-1')])).resolves.toEqual(new Set(['session-1']))
      socket.abort()
      await expect(authority.readableSessionIds([SessionId('session-1')])).rejects.toMatchObject({ code: 'gateway-unavailable' })
      expect(request).toHaveBeenCalledTimes(1)
    } finally { await fiber.dispose() }
  })

  it('refuses personal fast paths after their retained event socket closes', async () => {
    const socket = new AbortController()
    const principal: GatewayRequestPrincipal = { ...PRINCIPAL, claims: { ...PRINCIPAL.claims, scope: { kind: 'personal' } }, signal: socket.signal }
    const request = vi.fn()
    const ctx = new Context()
    ctx.provide('gatewayRuntime', { requireCurrent: () => principal, request, sessionCreation: () => undefined })
    const fiber = ctx.plugin(GatewayCollaboration)
    await fiber.await()
    try {
      const authority = ctx.collaboration.capture()
      socket.abort()
      await expect(authority.readableSessionIds([])).rejects.toMatchObject({ code: 'gateway-unavailable' })
      await expect(authority.claimInteraction(SessionId('session-1'), 'approval', 'request-1', {})).rejects.toMatchObject({ code: 'gateway-unavailable' })
      expect(request).not.toHaveBeenCalled()
    } finally { await fiber.dispose() }
  })

  it('forwards pending creation authorizations for blank-session ACL checks', async () => {
    const request = vi.fn((path: string, init?: RequestInit) => {
      if (typeof init?.body !== 'string') throw new Error('expected a JSON request body')
      const body = JSON.parse(init.body) as Record<string, unknown>
      if (path.endsWith('/authorize')) {
        expect(body).toMatchObject({
          sessionId: 'pending-root',
          action: 'write',
          creationAuthorization: 'creation-authorization',
        })
        return Promise.resolve(new Response(JSON.stringify({
          access: {
            sessionId: 'pending-root',
            rootSessionId: 'pending-root',
            mode: 'rw',
            canRead: true,
            canWrite: true,
            canManage: true,
            projectId: 41,
            visibility: 'private',
            creatorUserId: 9,
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } }))
      }
      expect(body).toEqual({
        sessionIds: ['pending-root', 'stored-root'],
        creationAuthorizations: [{
          sessionId: 'pending-root',
          authorization: 'creation-authorization',
        }],
      })
      return Promise.resolve(new Response(JSON.stringify({
        sessionIds: ['pending-root', 'stored-root'],
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
    })
    const runtime = {
      requireCurrent: () => PRINCIPAL,
      request,
      sessionCreation: (sessionId: string) => sessionId === 'pending-root'
        ? Promise.resolve('creation-authorization')
        : undefined,
    }
    const ctx = new Context()
    ctx.provide('gatewayRuntime', runtime)
    const fiber = ctx.plugin(GatewayCollaboration)
    await fiber.await()
    const authority = ctx.collaboration.capture()

    await expect(authority.authorize(SessionId('pending-root'), 'write'))
      .resolves.toMatchObject({ canWrite: true, visibility: 'private' })
    await expect(authority.readableSessionIds([
      SessionId('pending-root'),
      SessionId('stored-root'),
    ])).resolves.toEqual(new Set([SessionId('pending-root'), SessionId('stored-root')]))
    expect(request).toHaveBeenCalledTimes(2)
    await fiber.dispose()
  })

  it('chunks large readable-session requests and deduplicates ids', async () => {
    const ids = Array.from({ length: 5_001 }, (_, index) => SessionId(`session-${String(index)}`))
    const request = vi.fn((path: string, init?: RequestInit) => {
      expect(path).toBe('/internal/runtime/collaboration/readable')
      if (typeof init?.body !== 'string') throw new Error('test request body is not a string')
      const body = JSON.parse(init.body) as { sessionIds: string[] }
      expect(body.sessionIds.length).toBeLessThanOrEqual(5_000)
      return Promise.resolve(new Response(JSON.stringify({ sessionIds: body.sessionIds }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }))
    })
    const runtime = {
      requireCurrent: () => PRINCIPAL,
      request,
      sessionCreation: () => undefined,
    }
    const ctx = new Context()
    ctx.provide('gatewayRuntime', runtime)
    const fiber = ctx.plugin(GatewayCollaboration)
    await fiber.await()
    const authority = ctx.collaboration.capture()

    const result = await authority.readableSessionIds([...ids, ids[0] as SessionId])
    expect(result).toEqual(new Set(ids))
    expect(request).toHaveBeenCalledTimes(2)
    await fiber.dispose()
  })

  it.each([null, { 's-shared': { visibility: 'project', projectId: -1 } }])('refuses malformed batch metadata', async (metadata) => {
    const ctx = new Context()
    ctx.provide('gatewayRuntime', { requireCurrent: () => PRINCIPAL, sessionCreation: () => undefined,
      request: async () => Response.json({ sessionIds: ['s-shared'], metadata }),
    })
    try {
      await ctx.plugin(GatewayCollaboration)
      await expect(ctx.collaboration.capture().readableSessions!([SessionId('s-shared')])).rejects.toThrow('invalid readable session metadata')
    } finally { await ctx.fiber.dispose() }
  })

  it('returns batch visibility and projectId metadata from readableSessions in one round-trip', async () => {
    const request = vi.fn((path: string) => {
      expect(path).toBe('/internal/runtime/collaboration/readable')
      return Promise.resolve(new Response(JSON.stringify({
        sessionIds: ['s-shared', 's-private'],
        metadata: {
          's-shared': { visibility: 'project', projectId: 41 },
          's-private': { visibility: 'private', projectId: 41 },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
    })
    const ctx = new Context()
    ctx.provide('gatewayRuntime', { requireCurrent: () => PRINCIPAL, request, sessionCreation: () => undefined })
    const fiber = ctx.plugin(GatewayCollaboration)
    await fiber.await()
    const authority = ctx.collaboration.capture()

    const meta = await authority.readableSessions?.([SessionId('s-shared'), SessionId('s-private'), SessionId('s-hidden')])
    expect(request).toHaveBeenCalledTimes(1)
    expect(meta?.get(SessionId('s-shared'))).toEqual({ visibility: 'project', projectId: 41 })
    expect(meta?.get(SessionId('s-private'))).toEqual({ visibility: 'private', projectId: 41 })
    expect(meta?.has(SessionId('s-hidden'))).toBe(false)
    await fiber.dispose()
  })
})

it('derives scope-level capabilities without contacting the gateway', async () => {
  const request = vi.fn()
  const runtime = {
    requireCurrent: () => PRINCIPAL,
    request,
    sessionCreation: () => undefined,
  }
  const ctx = new Context()
  ctx.provide('gatewayRuntime', runtime)
  const fiber = ctx.plugin(GatewayCollaboration)
  await fiber.await()

  const authority = ctx.collaboration.capture()
  expect(authority.capabilities()).toEqual({ actions: ['read', 'write', 'approve'] })
  expect(request).not.toHaveBeenCalled()

  const personal = {
    ...PRINCIPAL,
    claims: { ...PRINCIPAL.claims, scope: { kind: 'personal' } },
  } as GatewayRequestPrincipal
  const managed = {
    ...PRINCIPAL,
    claims: { ...PRINCIPAL.claims, scope: { kind: 'project', projectId: 41, projectName: 'Compiler', mode: 'rw', canManage: true } },
  } as GatewayRequestPrincipal
  const readOnly = {
    ...PRINCIPAL,
    claims: { ...PRINCIPAL.claims, scope: { kind: 'project', projectId: 41, projectName: 'Compiler', mode: 'ro' } },
  } as GatewayRequestPrincipal
  await fiber.dispose()
  expect(collaborationCapabilities({ userId: 9, username: 'lin', displayName: 'Lin', role: 'user', scope: personal.claims.scope })).toEqual({ actions: ['read', 'write', 'approve', 'manage'] })
  expect(collaborationCapabilities({ userId: 9, username: 'lin', displayName: 'Lin', role: 'user', scope: managed.claims.scope })).toEqual({ actions: ['read', 'write', 'approve', 'manage'] })
  expect(collaborationCapabilities({ userId: 9, username: 'lin', displayName: 'Lin', role: 'user', scope: readOnly.claims.scope })).toEqual({ actions: ['read'] })
})
