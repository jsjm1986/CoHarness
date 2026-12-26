import { Context } from '@deepseek-ai/cordis'
import { BrowserProfileError, BrowserProfileId } from '@deepseek-ai/dsh-browser-profile'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it, vi } from 'vitest'
import { GatewayBrowserProfiles } from '../src/index.ts'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('GatewayBrowserProfiles', () => {
  const sessionId = 'sess-root-1' as SessionId
  const profileId = BrowserProfileId('11111111-1111-4111-8111-111111111111')

  it('rejects external session-share principals fail-closed before calling Gateway', async () => {
    const ctx = new Context()
    const request = vi.fn()
    ctx.provide('gatewayRuntime', {
      interactive: () => ({
        assertion: 'signed',
        claims: { share: { shareId: 'share-1' } },
      }),
      request,
    } as never)
    await ctx.plugin(GatewayBrowserProfiles, { timeoutMs: 5_000 })

    await expect(ctx.browserProfiles.list(sessionId)).rejects.toSatisfy((error: unknown) =>
      error instanceof BrowserProfileError && error.code === 'BROWSER_PROFILE_FORBIDDEN',
    )
    expect(request).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('lists authorized profiles, acquires Filtered CDP or queue status, hands off, releases, and cancels queue', async () => {
    const ctx = new Context()
    const interactivePrincipal = { assertion: 'signed-ok', claims: {} }
    let mode: 'acquired' | 'acquired-minimal' | 'acquired-vnc' | 'acquired-vnc-minimal' | 'queued' | 'queued-no-holder' = 'acquired'
    let releaseNull = false
    const request = vi.fn(async (path: string) => {
      if (path.startsWith('/internal/runtime/browser-profiles?')) {
        return jsonResponse({
          items: [
            {
              id: String(profileId),
              displayName: 'Google Ops',
              scope: 'system',
              engineKind: 'camoucat_vnc',
              siteTags: ['google.com', 123],
              notes: 'Org account',
              allowAgentUse: true,
              callerHoldsLease: true,
              callerQueuePosition: 2,
              occupied: true,
              controlOwner: 'agent',
              lastExitRisk: 'high_datacenter',
              fingerprintSummary: {
                platform: 'macOS',
                locale: 'zh-CN',
                timezoneId: 'Asia/Shanghai',
                viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
                collisionKey: 'k1',
                enforcementLevel: 'cpp_kernel',
              },
            },
            {
              id: '33333333-3333-4333-8333-333333333333',
              displayName: 'Minimal Personal',
              scope: 'user',
              siteTags: [],
              notes: null,
              allowAgentUse: false,
              callerHoldsLease: false,
              callerQueuePosition: null,
              occupied: false,
              controlOwner: null,
              fingerprintSummary: {
                viewport: {},
              },
            },
          ],
        })
      }
      if (path.endsWith('/lease/acquire')) {
        if (mode === 'queued') {
          return jsonResponse({ status: 'queued', queueId: 'q1', position: 2, aheadCount: 1, holderUsername: 'bob' })
        }
        if (mode === 'queued-no-holder') {
          return jsonResponse({ status: 'queued', queueId: 'q2', position: 1, aheadCount: 0, holderUsername: null })
        }
        if (mode === 'acquired-vnc') {
          return jsonResponse({
            status: 'acquired',
            lease: { id: '22222222-2222-4222-8222-222222222222', fencing: 4, controlOwner: 'agent', handoffReason: null },
            reused: true,
            engineKind: 'camoucat_vnc',
            agentMode: 'vnc_headed',
            vncBackend: 'docker_xvfb',
            cdpHttpEndpoint: null,
            cdpWsEndpoint: null,
          })
        }
        if (mode === 'acquired-vnc-minimal') {
          return jsonResponse({
            status: 'acquired',
            lease: { id: '22222222-2222-4222-8222-222222222222', fencing: 4, controlOwner: 'agent', handoffReason: null },
            reused: false,
            agentMode: 'vnc_headed',
          })
        }
        if (mode === 'acquired-minimal') {
          return jsonResponse({
            status: 'acquired',
            lease: { id: '22222222-2222-4222-8222-222222222222', fencing: 3, controlOwner: 'agent', handoffReason: null },
            reused: false,
            cdpHttpEndpoint: 'http://127.0.0.1:41001/cdp/tok',
            cdpWsEndpoint: 'ws://127.0.0.1:41001/cdp/tok/ws',
          })
        }
        return jsonResponse({
          status: 'acquired',
          lease: { id: '22222222-2222-4222-8222-222222222222', fencing: 3, controlOwner: 'agent', handoffReason: null },
          reused: false,
          engineKind: 'chromium_lite',
          agentMode: 'cdp',
          cdpHttpEndpoint: 'http://127.0.0.1:41001/cdp/tok',
          cdpWsEndpoint: 'ws://127.0.0.1:41001/cdp/tok/ws',
        })
      }
      if (path.endsWith('/lease/handoff')) {
        return jsonResponse({
          lease: { id: '22222222-2222-4222-8222-222222222222', fencing: 3, controlOwner: 'human', handoffReason: '2FA required' },
        })
      }
      if (path.endsWith('/lease/release')) {
        return jsonResponse(releaseNull
          ? { releasedLeaseId: null, promotedLease: null }
          : { releasedLeaseId: '22222222-2222-4222-8222-222222222222', promotedLease: { id: 'next' } })
      }
      if (path.endsWith('/queue/cancel')) {
        return jsonResponse({ cancelled: true })
      }
      return jsonResponse({ error: 'unexpected' }, 404)
    })
    ctx.provide('gatewayRuntime', {
      interactive: () => interactivePrincipal,
      request,
    } as never)
    await ctx.plugin(GatewayBrowserProfiles, { timeoutMs: 5_000 })

    const ac = new AbortController()
    const list = await ctx.browserProfiles.list(sessionId, ac.signal)
    expect(list).toHaveLength(2)
    expect(list[0]?.displayName).toBe('Google Ops')
    expect(list[0]?.siteTags).toEqual(['google.com'])
    expect(list[1]?.fingerprintSummary.platform).toBe('unknown')
    expect(list[1]?.fingerprintSummary.viewport).toEqual({ width: 1280, height: 720, deviceScaleFactor: 1 })

    const acq = await ctx.browserProfiles.acquire(profileId, sessionId, 'check ads', ac.signal)
    expect(acq.status).toBe('acquired')
    if (acq.status === 'acquired') {
      expect(acq.cdpHttpEndpoint).toContain('/cdp/tok')
      expect(acq.lease.controlOwner).toBe('agent')
      expect(acq.agentMode).toBe('cdp')
    }

    mode = 'acquired-minimal'
    const acqMin = await ctx.browserProfiles.acquire(profileId, sessionId)
    expect(acqMin.status).toBe('acquired')

    mode = 'acquired-vnc'
    const acqVnc = await ctx.browserProfiles.acquire(profileId, sessionId)
    expect(acqVnc.status).toBe('acquired')
    if (acqVnc.status === 'acquired') {
      expect(acqVnc.agentMode).toBe('vnc_headed')
      expect(acqVnc.engineKind).toBe('camoucat_vnc')
      expect(acqVnc.vncBackend).toBe('docker_xvfb')
      expect(acqVnc.cdpHttpEndpoint).toBeNull()
    }

    mode = 'acquired-vnc-minimal'
    const acqVncMin = await ctx.browserProfiles.acquire(profileId, sessionId)
    expect(acqVncMin.status).toBe('acquired')

    mode = 'queued'
    const q1 = await ctx.browserProfiles.acquire(profileId, sessionId)
    expect(q1).toEqual({ status: 'queued', queueId: 'q1', position: 2, aheadCount: 1, holderUsername: 'bob' })

    mode = 'queued-no-holder'
    const q2 = await ctx.browserProfiles.acquire(profileId, sessionId)
    expect(q2).toEqual({ status: 'queued', queueId: 'q2', position: 1, aheadCount: 0, holderUsername: null })

    const handed = await ctx.browserProfiles.handoff(profileId, sessionId, 'human', '2FA required', ac.signal)
    expect(handed.controlOwner).toBe('human')
    expect(handed.handoffReason).toBe('2FA required')
    await ctx.browserProfiles.handoff(profileId, sessionId, 'agent')

    const rel = await ctx.browserProfiles.release(profileId, sessionId, 'done', ac.signal)
    expect(String(rel.releasedLeaseId)).toBe('22222222-2222-4222-8222-222222222222')
    expect(rel.promotedNext).toBe(true)

    releaseNull = true
    const rel2 = await ctx.browserProfiles.release(profileId, sessionId)
    expect(rel2.releasedLeaseId).toBeNull()
    expect(rel2.promotedNext).toBe(false)

    expect(await ctx.browserProfiles.cancelQueue(profileId, sessionId, ac.signal)).toBe(true)
    expect(await ctx.browserProfiles.cancelQueue(profileId, sessionId)).toBe(true)
    await ctx.fiber.dispose()
  })

  it('maps every HTTP failure status and rejects malformed Gateway payloads', async () => {
    const ctx = new Context()
    let nextResponse: Response = jsonResponse({})
    ctx.provide('gatewayRuntime', {
      interactive: () => undefined,
      request: vi.fn(async () => nextResponse),
    } as never)
    await ctx.plugin(GatewayBrowserProfiles, { timeoutMs: 5_000 })

    const statusCases: Array<[number, string, unknown]> = [
      [400, 'BROWSER_PROFILE_INVALID', { message: 'bad input' }],
      [403, 'BROWSER_PROFILE_FORBIDDEN', { error: 'denied' }],
      [404, 'BROWSER_PROFILE_NOT_FOUND', 'not-json'],
      [409, 'BROWSER_PROFILE_CONFLICT', { error: 'busy' }],
      [503, 'BROWSER_PROFILE_UNAVAILABLE', { message: 'disabled' }],
      [500, 'BROWSER_PROFILE_TRANSPORT', {}],
    ]
    for (const [status, expectedCode, body] of statusCases) {
      nextResponse = typeof body === 'string'
        ? new Response(body, { status })
        : jsonResponse(body, status)
      await expect(ctx.browserProfiles.list(sessionId)).rejects.toSatisfy((error: unknown) =>
        error instanceof BrowserProfileError && error.code === expectedCode,
      )
    }

    // Malformed list payloads
    nextResponse = jsonResponse({ items: 'bad' })
    await expect(ctx.browserProfiles.list(sessionId)).rejects.toThrow(/Invalid browser profile list/)
    nextResponse = jsonResponse({ items: [null] })
    await expect(ctx.browserProfiles.list(sessionId)).rejects.toThrow(/Invalid browser profile response/)

    // Malformed acquire payloads
    nextResponse = jsonResponse(null)
    await expect(ctx.browserProfiles.acquire(profileId, sessionId)).rejects.toThrow(/Invalid lease acquire/)
    nextResponse = jsonResponse({ status: 'queued' })
    await expect(ctx.browserProfiles.acquire(profileId, sessionId)).rejects.toThrow(/Invalid queue response/)
    nextResponse = jsonResponse({ status: 'weird' })
    await expect(ctx.browserProfiles.acquire(profileId, sessionId)).rejects.toThrow(/Unexpected lease acquire/)
    nextResponse = jsonResponse({ status: 'acquired' })
    await expect(ctx.browserProfiles.acquire(profileId, sessionId)).rejects.toThrow(/Unexpected lease acquire/)
    nextResponse = jsonResponse({ status: 'acquired', lease: { id: 123 }, cdpHttpEndpoint: 'http://x', cdpWsEndpoint: 'ws://x' })
    await expect(ctx.browserProfiles.acquire(profileId, sessionId)).rejects.toThrow(/Invalid lease response/)

    // Malformed handoff / release payloads
    nextResponse = jsonResponse('bad')
    await expect(ctx.browserProfiles.handoff(profileId, sessionId, 'human')).rejects.toThrow(/Invalid lease handoff/)
    nextResponse = jsonResponse('bad')
    await expect(ctx.browserProfiles.release(profileId, sessionId)).rejects.toThrow(/Invalid lease release/)

    await ctx.fiber.dispose()
  })
})
