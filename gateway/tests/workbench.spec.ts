import { generateKeyPairSync } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GatewayPrincipalSigner } from '../src/principal.ts'
import { createGatewayWorkbenchCatalogHandler } from '../src/workbench.ts'
import type { GatewayCollaborationService, GatewayInstanceService } from '../src/services.ts'
import type { UserRow } from '../src/auth.ts'

afterEach(() => { vi.unstubAllGlobals() })

describe('workbench account catalog', () => {
  it('joins cached roots from exact personal Runtimes without starting either computer', async () => {
    const ensureRunning = vi.fn()
    const runtime = (id: string, name: string) => ({ kind: 'personal' as const,
      runtimeId: id as import('../src/runtime-catalog.ts').RuntimeId,
      nodeId: id as import('../src/runtime-catalog.ts').RuntimeNodeId, nodeName: name })
    const a = runtime('11111111-1111-4111-8111-111111111111', 'Mac')
    const b = runtime('22222222-2222-4222-8222-222222222222', 'Ubuntu')
    const personal = vi.fn(async () => [a, b].map(target => ({ runtime: target, status: 'active', observedState: 'stopped',
      syncedAt: '2026-11-02T00:00:00.000Z', items: [], conversations: [{ sessionId: 'same-id',
        title: target.nodeName, updatedAt: 1, blank: false, cwd: '/home/me' }] })))
    const handler = createGatewayWorkbenchCatalogHandler({ instances: { ensureRunning } as unknown as GatewayInstanceService,
      collaboration: { listAccountConversations: async () => [] } as unknown as GatewayCollaborationService,
      principals: new GatewayPrincipalSigner(generateKeyPairSync('ed25519').privateKey, 'test', 30_000),
      workspaceCatalog: { personal }, maxResponseBytes: 1024 * 1024, upstreamTimeoutMs: 30_000 })
    const user: UserRow = { id: 1, username: 'me', displayName: 'Me', role: 'user', status: 'active',
      homePath: '/home/me', mustChangePassword: false, autoReviewEligible: false }
    const result = await handler(user, new AbortController().signal)
    expect(result.items.map(item => item.runtime)).toEqual([a, b])
    expect(result.items.every(item => item.creatorUserId === user.id && item.canWrite)).toBe(true)
    expect(result.personalComplete).toBe(false)
    expect(ensureRunning).not.toHaveBeenCalled()
  })
  it('combines personal runtime roots with project metadata and releases its lease', async () => {
    const operationRef = vi.fn(async () => {})
    const instances = {
      ensureRunning: async () => ({ port: 42000, generation: 3 }),
      operationRef,
    } as unknown as GatewayInstanceService
    const collaboration = {
      listAccountConversations: async () => [{
        sessionId: 'project-root', runtime: { kind: 'project', projectId: 7, projectName: 'Demo' },
        visibility: 'project', creatorUserId: 2, creatorDisplayName: 'Alice',
        updatedAt: 5, blank: false, canWrite: false,
      }],
    } as unknown as GatewayCollaborationService
    const user: UserRow = {
      id: 1, username: 'me', displayName: 'Me', role: 'user', status: 'active',
      homePath: '/home/me', mustChangePassword: false, autoReviewEligible: false,
    }
    const fetch = vi.fn(async (url: string) => new Response(JSON.stringify({
      type: 'server-response', result: { ok: true, value: url.endsWith('/workspace.list')
        ? { items: [], archivedSessionIds: ['archived-root'] }
        : { items: [
        { sessionId: 'personal-root', updatedAt: 10, blank: false, cwd: '/home/me', projections: { values: { title: 'Personal' } } },
        { sessionId: 'forked-peer', parentSessionId: 'personal-root', updatedAt: 9, blank: false, cwd: '/home/me', projections: { values: { title: 'Forked' } } },
        { sessionId: 'child', parentSessionId: 'personal-root', origin: 'subagent', updatedAt: 11, blank: false },
        { sessionId: 'archived-root', updatedAt: 12, blank: false },
      ] } },
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const handler = createGatewayWorkbenchCatalogHandler({
      instances, collaboration,
      principals: new GatewayPrincipalSigner(generateKeyPairSync('ed25519').privateKey, 'test', 30_000),
      maxResponseBytes: 1024 * 1024, upstreamTimeoutMs: 30_000,
    })
    const { items: rows, personalComplete } = await handler(user, new AbortController().signal)
    expect(personalComplete).toBe(true)
    expect(rows.map(row => row.sessionId)).toEqual(['personal-root', 'forked-peer', 'project-root'])
    expect(rows[0]).toMatchObject({ title: 'Personal', runtime: { kind: 'personal' }, creatorUserId: 1 })
    expect(operationRef.mock.calls).toEqual([
      [{ kind: 'user', id: 1 }, 1, 3],
      [{ kind: 'user', id: 1 }, -1, 3],
    ])
  })

  it('keeps project conversations visible when a personal runtime cannot list legacy sessions', async () => {
    const projectRows = [{
      sessionId: 'project-session', runtime: { kind: 'project' as const, projectId: 7, projectName: 'Demo' },
      visibility: 'project' as const, creatorUserId: 2, creatorDisplayName: 'Alice',
      updatedAt: 5, blank: false, canWrite: false,
    }]
    const instances = {
      ensureRunning: async () => ({ port: 42000, generation: 3 }),
    } as unknown as GatewayInstanceService
    const collaboration = {
      listAccountConversations: async () => projectRows,
    } as unknown as GatewayCollaborationService
    const user: UserRow = {
      id: 1, username: 'me', displayName: 'Me', role: 'user', status: 'active',
      homePath: '/home/me', mustChangePassword: false, autoReviewEligible: false,
    }
    const archiveRequest = new AbortController()
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/session.list')) return Promise.resolve(new Response('legacy session list failed', { status: 500 }))
      const signal = init!.signal!
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          archiveRequest.abort()
          reject(signal.reason)
        }, { once: true })
      })
    }))
    const handler = createGatewayWorkbenchCatalogHandler({
      instances, collaboration,
      principals: new GatewayPrincipalSigner(generateKeyPairSync('ed25519').privateKey, 'test', 30_000),
      maxResponseBytes: 1024 * 1024, upstreamTimeoutMs: 30_000,
    })

    await expect(handler(user, new AbortController().signal)).resolves.toEqual({ items: projectRows, personalComplete: false })
    expect(archiveRequest.signal.aborted).toBe(true)
  })

  it.each(['unavailable', 'empty', 'invalid-archive', 'cancelled'] as const)('distinguishes %s personal metadata from verified deletion', async (state) => {
    const controller = new AbortController()
    const operationRef = vi.fn(async () => {})
    const instances = {
      ensureRunning: async () => {
        if (state === 'unavailable') throw new Error('manually stopped')
        return { port: 42000, generation: 4 }
      },
      operationRef,
    } as unknown as GatewayInstanceService
    const user: UserRow = {
      id: 1, username: 'me', displayName: 'Me', role: 'user', status: 'active',
      homePath: '/home/me', mustChangePassword: false, autoReviewEligible: false,
    }
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (state === 'cancelled') {
        controller.abort()
        throw new Error('request cancelled')
      }
      const value = url.endsWith('/workspace.list')
        ? { archivedSessionIds: state === 'invalid-archive' ? [123] : [] }
        : { items: [] }
      return new Response(JSON.stringify({ result: { ok: true, value } }))
    }))
    const handler = createGatewayWorkbenchCatalogHandler({
      instances,
      collaboration: { listAccountConversations: async () => [] } as unknown as GatewayCollaborationService,
      principals: new GatewayPrincipalSigner(generateKeyPairSync('ed25519').privateKey, 'test', 30_000),
      maxResponseBytes: 1024 * 1024, upstreamTimeoutMs: 30_000,
    })
    if (state === 'cancelled') {
      await expect(handler(user, controller.signal)).rejects.toThrow('request cancelled')
    } else {
      await expect(handler(user, controller.signal)).resolves.toEqual({ items: [], personalComplete: state === 'empty' })
    }
    expect(operationRef.mock.calls).toEqual(state === 'unavailable' ? [] : [
      [{ kind: 'user', id: 1 }, 1, 4],
      [{ kind: 'user', id: 1 }, -1, 4],
    ])
  })
})
