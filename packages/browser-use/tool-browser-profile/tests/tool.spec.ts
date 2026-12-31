import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { BrowserLeaseId, BrowserProfileId } from '@deepseek-ai/dsh-browser-profile'
import { createUserMessage, ToolCallId, type MessageSourceMap, type UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { AgentToolRegistry, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import * as toolPlugin from '../src/index.ts'

describe('@deepseek-ai/dsh-tool-browser-profile', () => {
  const pid = BrowserProfileId('11111111-1111-4111-8111-111111111111')
  const pid2 = BrowserProfileId('33333333-3333-4333-8333-333333333333')
  const lid = BrowserLeaseId('22222222-2222-4222-8222-222222222222')
  const rootSessionId = 'sess-root' as SessionId

  it('only suggests available browser tools and removes the guidance on unload', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      const tools = new AgentToolRegistry()
      ctx.tools.setRoot(tools)
      ctx.provide('browserProfiles', {} as Context['browserProfiles'])
      const fork = ctx.plugin(toolPlugin)
      await fork.await()
      const scope = { id: rootSessionId } as Agent
      const prompt = async () => renderPrompt(await ctx.systemPrompt.assemble({ scope }))
      expect(await prompt()).not.toContain('Browser Use')
      tools.set(scope, ['browser_action'])
      const publicOnly = await prompt()
      expect(publicOnly).toContain('Browser Use')
      expect(publicOnly).toContain('Do not fetch the same page with shell or HTTP tools')
      expect(publicOnly).not.toContain('browser_profile_list')
      tools.set(scope, ['browser_action', 'browser_profile_list'])
      expect(await prompt()).toContain('browser_profile_list')
      await fork.dispose()
      expect(await prompt()).not.toContain('Browser Use')
    } finally { await ctx.fiber.dispose() }
  })

  it('only reminds the initiating turn once and never treats page content as a handback', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      const act = vi.fn<Context['browserProfiles']['act']>().mockResolvedValue({ kind: 'returned' })
      ctx.provide('browserProfiles', { act } as never)
      await ctx.plugin(toolPlugin)
      const steer = vi.fn<Agent['steer']>()
      const nextTurn: UserMessage[] = []
      const inbox: Pick<Agent['inbox'], 'nextStep' | 'nextTurn'> = { nextStep: [], nextTurn }
      const fixture: Pick<Agent, 'id' | 'session' | 'steer'> & { inbox: typeof inbox } = {
        id: rootSessionId, session: Session.create(rootSessionId), steer, inbox,
      }
      const agent = fixture as Agent
      const events = agentEvents(ctx, agent)
      const signal = new AbortController().signal
      let seq = 0
      const prompt = (text: string, source: MessageSourceMap['user' | 'fixture'] = { kind: 'user' }) => {
        ctx.emit('session/event', agent.session, {
          type: 'user/message', seq: SessionSeq(seq++), time: 0, surfaceOp: 'append',
          data: createUserMessage({ source, content: [{ type: 'text', text }] }),
        })
      }
      const end = () => {
        ctx.emit('session/event', agent.session, {
          type: 'turn/end', seq: SessionSeq(seq++), time: 0, data: { turn: 1, reason: { kind: 'completed' } },
        })
      }
      const stop = (current = signal) => events.serial('agent/turn-stopping', { turn: 1, signal: current })
      const concludeTurn = vi.fn<ToolRunContext['concludeTurn']>()
      const click = () => {
        const callId = ToolCallId('click')
        const args = { action: 'click', ref: 'e7' }
        return ctx.tools.get('browser_action')!.execute(args, {
          agent, signal, callId, rootCallId: callId, name: 'browser_action', arguments: args,
          token: Symbol() as ToolRunContext['token'], deferContext: vi.fn(), concludeTurn,
        })
      }
      act.mockResolvedValueOnce({ kind: 'stopped' })
      await click()
      expect(concludeTurn).toHaveBeenCalledOnce()
      prompt('核对结果')
      act.mockResolvedValueOnce('Browser control is back with you.')
      await click()
      await stop()
      expect(steer).not.toHaveBeenCalled()
      const result = await click()
      expect(result).toHaveProperty('page', expect.stringContaining('The requested click did not run.'))
      expect(result).toHaveProperty('page', expect.stringContaining('核对结果'))
      expect(result).not.toHaveProperty('page', expect.stringContaining('e7'))
      await stop()
      prompt('Continue checking the selected profile')
      await click()
      await stop()
      expect(steer).toHaveBeenCalledTimes(1)
      expect(steer.mock.calls[0]?.[0]).toMatchObject({ source: { kind: 'browser-return' } })
      end()
      expect(await click()).not.toHaveProperty('page', expect.stringContaining('核对结果'))
      prompt('Check the receipt')
      await click()
      prompt('Stop here')
      await stop()
      await click()
      await stop(AbortSignal.abort())
      end()
      prompt('Look again')
      await click()
      ctx.emit('session/event', agent.session, { type: 'tool/call' } as SessionEvent)
      await stop()
      ctx.emit('session/event', agent.session, { type: 'step/end' } as SessionEvent)
      prompt('Wrong profile', { kind: 'fixture' })
      expect(await click()).toHaveProperty('page', expect.stringContaining('Look again'))
      nextTurn.push(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'A newer task' }] }))
      await stop()
      expect(steer).toHaveBeenCalledTimes(1)
    } finally { await ctx.fiber.dispose() }
  })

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
    let legacyQueue = false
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
          engineKind: 'camoucat_vnc' as const,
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
      ? {
        status: 'queued' as const, profileId: pid,
        ...legacyQueue ? {} : { requestedControl: 'human' as const, reused: true },
        queueId: 'q1', position: 2, aheadCount: 1, holderUsername: queuedNoHolder ? null : 'bob',
      }
      : vncAcquire
        ? {
          status: 'acquired' as const,
          lease: { id: lid, fencing: 3, controlOwner: 'agent' as const, handoffReason: null },
          reused: false,
          engineKind: 'camoucat_vnc' as const,
          agentMode: 'vnc_headed' as const,
        }
        : minimalAcquire
          ? {
            status: 'acquired' as const,
            lease: { id: lid, fencing: 2, controlOwner: 'agent' as const, handoffReason: null },
            reused: false,
          }
          : {
            status: 'acquired' as const,
            lease: { id: lid, fencing: 2, controlOwner: 'agent' as const, handoffReason: null },
            reused: true,
            engineKind: 'chromium_lite' as const,
            agentMode: 'cdp' as const,
          })
    const handoff = vi.fn(async () => ({
      id: lid,
      fencing: 2,
      controlOwner: 'human',
      handoffReason: 'Complete Google 2FA',
    }))
    const release = vi.fn(async () => ({ releasedLeaseId: lid as BrowserLeaseId | null, promotedNext: false }))
    const cancelQueue = vi.fn(async () => cancelResult)

    const act = vi.fn(async () => 'Saved')
    ctx.provide('browserProfiles', { list, acquire, act, handoff, release, cancelQueue } as never)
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
    expect(listOut.profiles[2]).toMatchObject({ allowAgentUse: true, engineKind: 'camoucat_vnc' })
    const renderedList = listTool.output.render({}, listOut as never)
    expect(renderedList[0]).toMatchObject({ type: 'text' })
    expect((renderedList[0] as { text: string }).text).toContain('held-by-this-session')
    expect((renderedList[0] as { text: string }).text).toContain('queued (#2)')
    expect((renderedList[0] as { text: string }).text).toContain('occupied, human-only')
    expect((renderedList[0] as { text: string }).text).toContain('idle')
    expect(listTool.output.render({}, {
      profiles: [{ ...listOut.profiles[0]!, scope: 'temporary' }],
    })[0]).toHaveProperty('text', expect.stringContaining('no saved account'))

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
    expect(await useTool.execute({}, runCtx(rootAgent))).toMatchObject({ status: 'acquired', profileId: 'temporary' })
    minimalAcquire = false

    queuedAcquire = true
    const queuedOut = await useTool.execute({ profileId: String(pid) }, runCtx(rootAgent))
    expect((useTool.output.render({ profileId: String(pid) }, queuedOut as never)[0] as { text: string }).text).toContain('by bob')
    queuedNoHolder = true
    const queuedOut2 = await useTool.execute({}, runCtx(rootAgent))
    expect(queuedOut2).toMatchObject({ status: 'queued', profileId: pid, requestedControl: 'human' })
    expect(useTool.output.render({}, queuedOut2 as never)[0]).toHaveProperty('text', expect.stringContaining('human control'))
    expect((useTool.output.render({}, {
      ...(queuedOut2 as object),
      queuePosition: undefined,
      aheadCount: undefined,
    } as never)[0] as { text: string }).text).toContain('position #1')

    legacyQueue = true
    const legacy = await useTool.execute({}, runCtx(rootAgent))
    expect(legacy).toEqual({ status: 'queued', profileId: pid, queuePosition: 2, aheadCount: 1 })
    expect(useTool.output.render({}, legacy as never)[0]).toEqual({
      type: 'text',
      text: `Profile ${pid} is currently occupied. Queued at position #2 (1 ahead).`
        + ' Wait for the user in the sidebar. Do not send page actions.',
    })

    const handoffTool = ctx.tools.get('browser_profile_handoff')!
    expect(handoffTool.presentCall?.({ profileId: String(pid), action: 'release' })).toMatchObject({ card: 'generic' })

    const hoHuman = await handoffTool.execute({ profileId: String(pid), action: 'handoff_human', reason: '2FA' }, runCtx(childAgent))
    expect((handoffTool.output.render({ profileId: String(pid), action: 'handoff_human' }, hoHuman as never)[0] as { text: string }).text).toContain('human control')

    await expect(handoffTool.execute({ profileId: String(pid), action: 'handoff_agent' }, runCtx(rootAgent))).rejects.toThrow(/must be one of/)
    expect(handoff).toHaveBeenCalledTimes(1)
    handoff.mockResolvedValueOnce({ id: lid, fencing: 3, controlOwner: 'agent', handoffReason: '' })
    const returned = await handoffTool.execute({ action: 'handoff_human' }, runCtx(rootAgent))
    expect(handoffTool.output.render({}, returned as never)[0]).toHaveProperty('text', expect.stringContaining('fresh snapshot'))
    const pageTool = ctx.tools.get('browser_action')!
    const action = { action: 'click', ref: 'e2' }
    const result = await pageTool.execute({ profileId: String(pid), ...action }, runCtx(childAgent))
    expect(act).toHaveBeenCalledWith(pid, rootSessionId, action, expect.any(AbortSignal), childAgent.id)
    expect(pageTool.output.render({}, result as never)).toEqual([{ type: 'text', text: 'Saved' }])
    expect(pageTool.presentCall?.({ profileId: String(pid), action: 'snapshot' })).toMatchObject({ kind: 'read' })
    expect(pageTool.presentCall?.(action)).toMatchObject({ kind: 'other' })

    const open = { action: 'open', url: 'https://example.org/' }
    await pageTool.execute(open, runCtx(childAgent))
    expect(act).toHaveBeenLastCalledWith('default', rootSessionId, open, expect.any(AbortSignal), childAgent.id)
    await pageTool.execute({ ...open, profileId: 'temporary' }, runCtx(childAgent))
    expect(act).toHaveBeenLastCalledWith('temporary', rootSessionId, open, expect.any(AbortSignal), childAgent.id)
    await expect(pageTool.execute({ ...open, profileId: '' }, runCtx(rootAgent))).rejects.toThrow(/invalid profileId/)
    const hoRelease = await handoffTool.execute({ profileId: String(pid), action: 'release' }, runCtx(rootAgent))
    expect((handoffTool.output.render({ profileId: String(pid), action: 'release' }, hoRelease as never)[0] as { text: string }).text).toContain('Released')
    release.mockResolvedValueOnce({ releasedLeaseId: null, promotedNext: false })
    const none = await handoffTool.execute({ action: 'release' }, runCtx(rootAgent))
    expect(handoffTool.output.render({}, none as never)[0]).toHaveProperty('text', expect.stringContaining('No active browser lease'))

    const hoCancel1 = await handoffTool.execute({ profileId: String(pid), action: 'cancel_queue' }, runCtx(rootAgent))
    expect((handoffTool.output.render({ profileId: String(pid), action: 'cancel_queue' }, hoCancel1 as never)[0] as { text: string }).text).toContain('Cancelled queue')

    cancelResult = false
    const hoCancel2 = await handoffTool.execute({ profileId: String(pid), action: 'cancel_queue' }, runCtx(rootAgent))
    expect((handoffTool.output.render({ profileId: String(pid), action: 'cancel_queue' }, hoCancel2 as never)[0] as { text: string }).text).toContain('No active queue')

    await ctx.fiber.dispose()
  })
})
