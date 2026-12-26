import { Context } from '@deepseek-ai/cordis'
import { BrowserLeaseId, BrowserProfileId } from '@deepseek-ai/dsh-browser-profile'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import * as toolPlugin from '../src/index.ts'

describe('@deepseek-ai/dsh-tool-browser-profile', () => {
  const pid = BrowserProfileId('11111111-1111-4111-8111-111111111111')
  const pid2 = BrowserProfileId('33333333-3333-4333-8333-333333333333')
  const lid = BrowserLeaseId('22222222-2222-4222-8222-222222222222')
  const rootSessionId = 'sess-root' as SessionId

  it('registers browser_profile tools, renders all states, resolves lineage, and validates inputs', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)

    const rootAgent = {
      id: rootSessionId,
      session: { id: rootSessionId, header: {} },
    }
    const childAgent = {
      id: 'sess-child' as SessionId,
      session: { id: 'sess-child' as SessionId, header: { parentSession: rootSessionId } },
    }
    const orphanChild = {
      id: 'sess-orphan' as SessionId,
      session: { id: 'sess-orphan' as SessionId, header: { parentSession: 'sess-missing-parent' as SessionId } },
    }
    const cyclicAgent = {
      id: 'sess-cycle' as SessionId,
      session: { id: 'sess-cycle' as SessionId, header: { parentSession: 'sess-cycle' as SessionId } },
    }
    ctx.provide('agents', {
      get: (id: SessionId) => id === rootSessionId ? rootAgent : id === 'sess-cycle' ? cyclicAgent : undefined,
    } as never)

    let emptyList = false
    let queuedAcquire = false
    let queuedNoHolder = false
    let vncAcquire = false
    let minimalAcquire = false
    let cancelResult = true

    const list = vi.fn(async () => emptyList
      ? []
      : [
        {
          id: pid,
          displayName: 'Google Ops',
          scope: 'system' as const,
          siteTags: ['google.com'],
          notes: 'Primary account',
          allowAgentUse: true,
          callerHoldsLease: true,
          callerQueuePosition: null,
          occupied: false,
          controlOwner: 'human' as const,
          fingerprintSummary: {
            platform: 'macOS',
            locale: 'zh-CN',
            timezoneId: 'Asia/Shanghai',
            viewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
            collisionKey: 'k1',
          },
        },
        {
          id: pid2,
          displayName: 'Queued Profile',
          scope: 'user' as const,
          siteTags: [],
          notes: null,
          allowAgentUse: false,
          callerHoldsLease: false,
          callerQueuePosition: 2,
          occupied: true,
          controlOwner: null,
          fingerprintSummary: {
            platform: 'Linux',
            locale: 'en-US',
            timezoneId: 'UTC',
            viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
            collisionKey: 'k2',
          },
        },
        {
          id: BrowserProfileId('44444444-4444-4444-8444-444444444444'),
          displayName: 'Occupied Profile',
          scope: 'system' as const,
          siteTags: [],
          notes: null,
          allowAgentUse: true,
          callerHoldsLease: false,
          callerQueuePosition: null,
          occupied: true,
          controlOwner: null,
          fingerprintSummary: {
            platform: 'Windows',
            locale: 'en-US',
            timezoneId: 'UTC',
            viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
            collisionKey: 'k3',
          },
        },
        {
          id: BrowserProfileId('55555555-5555-4555-8555-555555555555'),
          displayName: 'Idle Profile',
          scope: 'user' as const,
          siteTags: [],
          notes: null,
          allowAgentUse: true,
          callerHoldsLease: false,
          callerQueuePosition: null,
          occupied: false,
          controlOwner: null,
          fingerprintSummary: {
            platform: 'macOS',
            locale: 'zh-CN',
            timezoneId: 'Asia/Shanghai',
            viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
            collisionKey: 'k4',
          },
        },
      ])
    const acquire = vi.fn(async () => queuedAcquire
      ? { status: 'queued' as const, queueId: 'q1', position: 2, aheadCount: 1, holderUsername: queuedNoHolder ? null : 'bob' }
      : vncAcquire
        ? {
          status: 'acquired' as const,
          lease: { id: lid, fencing: 3, controlOwner: 'agent' as const, handoffReason: null },
          reused: false,
          engineKind: 'camoucat_vnc' as const,
          agentMode: 'vnc_headed' as const,
          cdpHttpEndpoint: null,
          cdpWsEndpoint: null,
        }
        : minimalAcquire
          ? {
            status: 'acquired' as const,
            lease: { id: lid, fencing: 2, controlOwner: 'agent' as const, handoffReason: null },
            reused: false,
            cdpHttpEndpoint: 'http://127.0.0.1:41002/cdp/abc',
            cdpWsEndpoint: 'ws://127.0.0.1:41002/cdp/abc/ws',
          }
          : {
            status: 'acquired' as const,
            lease: { id: lid, fencing: 2, controlOwner: 'agent' as const, handoffReason: null },
            reused: true,
            engineKind: 'chromium_lite' as const,
            agentMode: 'cdp' as const,
            cdpHttpEndpoint: 'http://127.0.0.1:41002/cdp/abc',
            cdpWsEndpoint: 'ws://127.0.0.1:41002/cdp/abc/ws',
          })
    const handoff = vi.fn(async (_id: unknown, _sid: unknown, owner: 'human' | 'agent') => ({
      id: lid,
      fencing: 2,
      controlOwner: owner,
      handoffReason: 'Complete Google 2FA',
    }))
    const release = vi.fn(async () => ({ releasedLeaseId: lid, promotedNext: false }))
    const cancelQueue = vi.fn(async () => cancelResult)

    ctx.provide('browserProfiles', { list, acquire, handoff, release, cancelQueue } as never)
    await ctx.plugin(toolPlugin)

    const runCtx = (agent: unknown): ToolRunContext => ({
      agent: agent as never,
      signal: new AbortController().signal,
      callId: 'c1' as ToolRunContext['callId'],
      rootCallId: 'c1' as ToolRunContext['callId'],
      token: Symbol() as ToolRunContext['token'],
      name: 'browser_profile_use',
      arguments: {},
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    })

    const listTool = ctx.tools.get('browser_profile_list')!
    expect(listTool.presentCall?.({})).toMatchObject({ card: 'generic', kind: 'read' })
    const listOut = await listTool.execute({}, runCtx(childAgent)) as { profiles: Array<Record<string, unknown>> }
    expect(list).toHaveBeenCalledWith(rootSessionId, expect.any(AbortSignal))
    expect(listOut.profiles).toHaveLength(4)
    const renderedList = listTool.output.render({}, listOut as never)
    expect(renderedList[0]).toMatchObject({ type: 'text' })
    expect((renderedList[0] as { text: string }).text).toContain('held-by-this-session')
    expect((renderedList[0] as { text: string }).text).toContain('queued (#2)')
    expect((renderedList[0] as { text: string }).text).toContain('occupied')
    expect((renderedList[0] as { text: string }).text).toContain('idle')

    // Held without explicit controlOwner fallback + empty list render
    expect((listTool.output.render({}, {
      profiles: [{ ...listOut.profiles[0]!, controlOwner: undefined }],
    } as never)[0] as { text: string }).text).toContain('control: human')

    emptyList = true
    const emptyOut = await listTool.execute({}, runCtx(orphanChild))
    expect(list).toHaveBeenCalledWith('sess-missing-parent', expect.any(AbortSignal))
    expect((listTool.output.render({}, emptyOut as never)[0] as { text: string }).text).toContain('No managed browser profiles')
    await listTool.execute({}, runCtx(cyclicAgent))
    expect(list).toHaveBeenCalledWith('sess-cycle', expect.any(AbortSignal))
    await expect(listTool.execute({}, runCtx(undefined))).rejects.toThrow(/owning agent session/)

    const useTool = ctx.tools.get('browser_profile_use')!
    expect(useTool.presentCall?.({ profileId: String(pid) })).toMatchObject({ card: 'generic' })
    await expect(useTool.execute({ profileId: 'not-a-uuid' }, runCtx(rootAgent))).rejects.toThrow(/invalid profileId/)

    const useOut = await useTool.execute({ profileId: String(pid), reason: 'open analytics' }, runCtx(childAgent))
    expect(JSON.stringify([useOut, useTool.output.render({ profileId: String(pid) }, useOut as never)]))
      .not.toMatch(/cdpHttpEndpoint|cdpWsEndpoint|127\.0\.0\.1|\/cdp\//u)
    expect((useTool.output.render({ profileId: String(pid) }, useOut as never)[0] as { text: string }).text).toContain('reused session lease')
    expect((useTool.output.render({ profileId: String(pid) }, {
      ...(useOut as object),
      reused: false,
    })[0] as { text: string }).text).toContain('new lease')

    vncAcquire = true
    const vncOut = await useTool.execute({ profileId: String(pid) }, runCtx(rootAgent))
    expect((useTool.output.render({ profileId: String(pid) }, vncOut as never)[0] as { text: string }).text).toContain('zero-CDP headed profile')
    expect((useTool.output.render({ profileId: String(pid) }, { ...(vncOut as object), engineKind: undefined } as never)[0] as { text: string }).text).toContain('(vnc')
    vncAcquire = false

    minimalAcquire = true
    await useTool.execute({ profileId: String(pid) }, runCtx(rootAgent))
    minimalAcquire = false

    queuedAcquire = true
    const queuedOut = await useTool.execute({ profileId: String(pid) }, runCtx(rootAgent))
    expect((useTool.output.render({ profileId: String(pid) }, queuedOut as never)[0] as { text: string }).text).toContain('by bob')
    queuedNoHolder = true
    const queuedOut2 = await useTool.execute({ profileId: String(pid) }, runCtx(rootAgent))
    expect((useTool.output.render({ profileId: String(pid) }, {
      ...(queuedOut2 as object),
      queuePosition: undefined,
      aheadCount: undefined,
    } as never)[0] as { text: string }).text).toContain('position #1')

    const handoffTool = ctx.tools.get('browser_profile_handoff')!
    expect(handoffTool.presentCall?.({ profileId: String(pid), action: 'release' })).toMatchObject({ card: 'generic' })

    const hoHuman = await handoffTool.execute({ profileId: String(pid), action: 'handoff_human', reason: '2FA' }, runCtx(childAgent))
    expect((handoffTool.output.render({ profileId: String(pid), action: 'handoff_human' }, hoHuman as never)[0] as { text: string }).text).toContain('human control')

    const hoAgent = await handoffTool.execute({ profileId: String(pid), action: 'handoff_agent' }, runCtx(rootAgent))
    expect((handoffTool.output.render({ profileId: String(pid), action: 'handoff_agent' }, hoAgent as never)[0] as { text: string }).text).toContain('Resumed agent control')

    const hoRelease = await handoffTool.execute({ profileId: String(pid), action: 'release' }, runCtx(rootAgent))
    expect((handoffTool.output.render({ profileId: String(pid), action: 'release' }, hoRelease as never)[0] as { text: string }).text).toContain('Released')

    const hoCancel1 = await handoffTool.execute({ profileId: String(pid), action: 'cancel_queue' }, runCtx(rootAgent))
    expect((handoffTool.output.render({ profileId: String(pid), action: 'cancel_queue' }, hoCancel1 as never)[0] as { text: string }).text).toContain('Cancelled queue')

    cancelResult = false
    const hoCancel2 = await handoffTool.execute({ profileId: String(pid), action: 'cancel_queue' }, runCtx(rootAgent))
    expect((handoffTool.output.render({ profileId: String(pid), action: 'cancel_queue' }, hoCancel2 as never)[0] as { text: string }).text).toContain('No active queue')

    await ctx.fiber.dispose()
  })
})
