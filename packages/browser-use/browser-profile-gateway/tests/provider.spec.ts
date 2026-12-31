import { agentCarrier, agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, UserMessage } from '@deepseek-ai/dsh-session'
import { Context } from '@deepseek-ai/cordis'
import { BrowserProfileError, BrowserProfileId } from '@deepseek-ai/dsh-browser-profile'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AskUserQuestionAnswerItem, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import { describe, expect, it, vi } from 'vitest'
import { GatewayBrowserProfiles } from '../src/index.ts'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('GatewayBrowserProfiles', () => {
  const testConfig = { timeoutMs: 5_000, waitIntervalMs: 250 }
  const sessionId = 'sess-root-1' as SessionId
  const profileId = BrowserProfileId('11111111-1111-4111-8111-111111111111')

  const other = BrowserProfileId('33333333-3333-4333-8333-333333333333')
  const auto = BrowserProfileId('default')
  const saved = {
    id: profileId, displayName: '发货联调 R26', scope: 'system', allowAgentUse: true, siteTags: [], fingerprintSummary: { viewport: {} },
  }

  function instruction(text: string, kind = 'user', rpcId?: string): UserMessage {
    return {
      role: 'user', id: 'browser-instruction' as UserMessage['id'],
      source: { kind, ...(rpcId ? { rpcId } : {}) } as UserMessage['source'],
      content: text ? [{ type: 'text', text }] : [],
    }
  }

  function instruct(ctx: Context, text: string, kind = 'user', step = 1, rpcId?: string) {
    const messages = [instruction(text, kind, rpcId)]
    return agentEvents(ctx, { id: sessionId } as Agent).waterfall('agent/pre-step',
      { messages, turn: 1, step, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }))
  }

  const east = { ...saved, displayName: 'Dispatch QA East' }
  const west = { ...saved, displayName: 'Dispatch QA West', id: other }
  const options = [{ label: east.displayName }, { label: west.displayName }, { label: '都不是，我取消' }]
  const question = { id: 'profile', question: 'Which browser?', options }
  const picked = { id: question.id, selected: [east.displayName] }
  const agent = { id: sessionId, session: { id: sessionId } } as Agent

  it('uses the confirmed full name in this turn, rechecking access and acquiring the original ID before opening', async () => {
    const ctx = new Context()
    try {
      const view = { leaseId: '22222222-2222-4222-8222-222222222222', targetId: 'A'.repeat(32) }
      const request = vi.fn<(path: string) => Promise<Response>>()
        .mockResolvedValueOnce(jsonResponse({ items: [west, east] }))
        .mockResolvedValueOnce(jsonResponse({ items: [east, west] }))
        .mockResolvedValueOnce(jsonResponse({ status: 'acquired', agentMode: 'cdp', lease: { id: view.leaseId, fencing: 1, controlOwner: 'agent' } }))
        .mockResolvedValueOnce(jsonResponse({ page: 'East', view }))
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      const answer = { answers: [picked] }
      ctx.on('user-questions/request', async () => answer)
      await ctx.plugin(GatewayBrowserProfiles)
      await instruct(ctx, '请用浏览器身份「Dispatch」打开订单')
      const api = ctx.browserProfiles
      await api.list(sessionId)
      await expect(api.acquire(profileId, sessionId)).rejects.toThrow('Profile unavailable')
      expect(await ctx.waterfall(agentCarrier(agent), 'user-questions/request', { agent, questions: [question] },
        async () => ({ answers: [] }))).toBe(answer)
      expect(request).toHaveBeenCalledTimes(1)
      await expect(api.acquire(other, sessionId)).rejects.toThrow('selected browser')
      await expect(api.acquire(BrowserProfileId('temporary'), sessionId)).rejects.toThrow('selected browser')
      expect(await api.act(auto, sessionId, { action: 'open', url: 'https://example.org' })).toBe('East')
      expect(request.mock.calls.slice(2).map(([path]) => path)).toEqual(
        ['lease/acquire', 'action'].map(op => '/internal/runtime/browser-profiles/' + profileId + '/' + op))
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    ['revoked', [west], 'Profile unavailable'],
    ['replaced', [{ ...east, id: other }], 'Profile unavailable'],
    ['renamed', [{ ...east, displayName: 'Dispatch' }], 'Profile unavailable'],
    ['ambiguous', [east, { ...east, id: other }], 'Ambiguous profile'],
    ['human only', [{ ...east, allowAgentUse: false }], 'manual control'],
  ] as const)('does not open a %s identity after a human choice', async (_, items, error) => {
    const ctx = new Context()
    try {
      const request = vi.fn().mockResolvedValueOnce(jsonResponse({ items: [west, east] })).mockResolvedValueOnce(jsonResponse({ items }))
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles)
      await instruct(ctx, 'Use shared browser profile "Dispatch"')
      await ctx.browserProfiles.list(sessionId)
      await ctx.waterfall(agentCarrier(agent), 'user-questions/request', { agent, questions: [question] }, async () => ({ answers: [picked] }))
      await expect(ctx.browserProfiles.acquire(profileId, sessionId)).rejects.toThrow(error)
      expect(request).toHaveBeenCalledTimes(2)
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['（空闲，未被占用）', ' (available)'])('offers literal, ID-bound identities before accepting a choice with status %s', async (suffix) => {
    const ctx = new Context()
    try {
      const current = [{ ...east, occupied: true }, west]
      const request = vi.fn().mockResolvedValueOnce(jsonResponse({ items: current }))
        .mockResolvedValueOnce(jsonResponse({ items: [west, { ...east, id: other }] }))
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles)
      await instruct(ctx, 'Use browser profile "Dispatch"')
      await ctx.browserProfiles.list(sessionId)
      const offered = { ...question, options: [east, west].map(p => ({ label: p.displayName + suffix })) }
      const show = async (label: string) => {
        const card = { agent, questions: [offered] }
        await ctx.waterfall(agentCarrier(agent), 'user-questions/request', card, async () => {
          expect(card.questions[0]?.options).toMatchObject([
            { label: east.displayName, displayDescription: { en: 'In use', zh: '使用中' } },
            { label: west.displayName, displayDescription: { en: 'Available', zh: '空闲' } },
          ])
          return { answers: [{ ...picked, selected: [label] }] }
        })
      }
      await show(east.displayName + suffix)
      await expect(ctx.browserProfiles.acquire(auto, sessionId)).rejects.toThrow('Profile unavailable')
      expect(request).toHaveBeenCalledTimes(1)
      await show(east.displayName)
      await expect(ctx.browserProfiles.acquire(auto, sessionId)).rejects.toThrow('Profile unavailable')
      expect(request).toHaveBeenCalledTimes(2)
    } finally { await ctx.fiber.dispose() }
  })

  it('offers listed profiles only during the project turn that requested the catalog', async () => {
    const ctx = new Context()
    try {
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request: async () => jsonResponse({ items: [east, west] }) })
      ctx.provide('projectQuestionsGateway', {})
      await ctx.plugin(GatewayBrowserProfiles)
      await expect(instruct(ctx, 'List browsers')).rejects.toThrow('Project questions require the user question service')
      ctx.provide('userQuestions', { projectWork: () => new Map() })
      const offered = { ...question, options: options.slice(0, 2) }
      const catalog = () => ctx.bail(agentCarrier(agent), 'project-questions/choices', { agent, questions: [offered] })
      await instruct(ctx, 'List browsers')
      expect(catalog()).toBeUndefined()
      await ctx.browserProfiles.list(sessionId)
      expect(catalog()?.options.map(item => item.id)).toEqual([profileId, other])
      await instruct(ctx, 'Open the dashboard')
      expect(catalog()).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it('rechecks the ID from the linked project answer and blocks a substituted or temporary profile', async () => {
    const ctx = new Context()
    try {
      const current = [{ ...east, occupied: true }, west]
      const request = vi.fn().mockResolvedValueOnce(jsonResponse({ items: current }))
        .mockResolvedValueOnce(jsonResponse({ items: [west, { ...east, id: other }] }))
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      ctx.provide('projectQuestionsGateway', {} as never)
      const work = new Map<string, unknown>()
      ctx.provide('userQuestions', { projectWork: () => work } as never)
      await ctx.plugin(GatewayBrowserProfiles)
      await instruct(ctx, 'Use browser profile “Dispatch”')
      await ctx.browserProfiles.list(sessionId)
      const proposed = { ...question, options: [
        { label: east.displayName + ' — in use (occupied)' }, { label: west.displayName + ' — 空闲可用' },
      ] }
      const choices = ctx.bail(agentCarrier(agent), 'project-questions/choices', { agent, questions: [proposed] })
      expect(choices?.options).toMatchObject([
        { id: profileId, name: east.displayName, label: proposed.options[0]?.label, description: { zh: '使用中' } },
        { id: other, name: west.displayName, label: proposed.options[1]?.label, description: { en: 'Available' } },
      ])
      ctx.emit('session/event', agent.session, { type: 'turn/end' } as SessionEvent)
      work.set('old', { continuedTurn: 0, choices })
      work.set('project', { continuedTurn: 1, choices: { ...choices, options: choices?.options.slice(0, 1) } })
      await instruct(ctx, '', 'project-question-notice')
      await expect(ctx.browserProfiles.acquire(BrowserProfileId('temporary'), sessionId)).rejects.toThrow('Profile unavailable')
      expect(request).toHaveBeenCalledTimes(2)
      work.set('project', { continuedTurn: 1, choices: {
        ...choices, options: [{ ...choices?.options[0], scope: 'temporary' }],
      } })
      request.mockResolvedValueOnce(jsonResponse({ items: current }))
      await instruct(ctx, '', 'project-question-notice')
      await expect(ctx.browserProfiles.acquire(auto, sessionId)).rejects.toThrow('Ambiguous profile')
      expect(request).toHaveBeenCalledTimes(3)
    } finally { await ctx.fiber.dispose() }
  })

  it('does not interpret other questions, cancellation or ambiguous choices as profile confirmation', async () => {
    const ctx = new Context()
    try {
      const request = vi.fn(async () => jsonResponse({ items: [east, west] }))
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles)
      await instruct(ctx, 'Use browser profile "Dispatch"')
      await ctx.browserProfiles.list(sessionId)
      const check = async (item: AskUserQuestionItem, reply: AskUserQuestionAnswerItem = picked) => {
        await ctx.waterfall(agentCarrier(agent), 'user-questions/request', { agent, questions: [item] }, async () => ({ answers: [reply] }))
        await expect(ctx.browserProfiles.acquire(auto, sessionId)).rejects.toThrow('Profile unavailable')
      }
      await check(question, { ...picked, selected: ['都不是，我取消'] })
      await check(question, { ...picked, selected: ['Dispatch'] })
      await check(question, { ...picked, id: 'other' })
      await check(question, { ...picked, custom: 'use this instead' })
      await check(question, { ...picked, selected: Array<string>(1) })
      await check(question, { ...picked, selected: [east.displayName, west.displayName] })
      await check({ ...question, multiSelect: true })
      await check({ ...question, options: options.slice(0, 1) })
      await check({ ...question, options: [...options, { label: 'Dispatch QA EAST' }] })
      await check({ ...question, options: [...options, { label: 'Dispatch Unknown' }] })
      await check({ ...question, intent: { kind: 'approval', approve: east.displayName, reject: west.displayName } })
      expect(request).toHaveBeenCalledTimes(1)
      await instruct(ctx, 'Use browser profile "Dispatch QA East —"')
      await ctx.browserProfiles.list(sessionId)
      await check({ ...question, options: [{ label: 'Dispatch QA East — available' }, ...options] })
      expect(request).toHaveBeenCalledTimes(2)
    } finally { await ctx.fiber.dispose() }
  })

  it('ignores canceled, unrelated, late and sidebar-conflicting choices', async () => {
    const ctx = new Context()
    try {
      const request = vi.fn(async () => jsonResponse({ items: [west, east] }))
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles)
      const start = async (rpcId?: string) => {
        await instruct(ctx, 'Use browser profile "Dispatch"', 'user', 1, rpcId)
        await ctx.browserProfiles.list(sessionId)
      }
      const answer = async () => ({ answers: [picked] })
      const choose = async (signal?: AbortSignal) => {
        await ctx.waterfall(agentCarrier(agent), 'user-questions/request', { agent, questions: [question], ...(signal ? { signal } : {}) }, answer)
      }
      await start()
      await choose(AbortSignal.abort())
      await ctx.waterfall(agentCarrier(agent), 'user-questions/request', { questions: [question] }, answer)
      await ctx.waterfall(agentCarrier(agent), 'user-questions/request', { agent, questions: [question] }, async () => ({ answers: [] }))
      await expect(ctx.browserProfiles.acquire(auto, sessionId)).rejects.toThrow('Profile unavailable')
      await ctx.waterfall(agentCarrier(agent), 'user-questions/request', { agent, questions: [question] }, async () => {
        ctx.emit('session/event', agent.session, { type: 'turn/end' } as SessionEvent)
        await start()
        return answer()
      })
      await expect(ctx.browserProfiles.acquire(auto, sessionId)).rejects.toThrow('Profile unavailable')
      await start('browser-use.page.temporary.new.new.' + '0'.repeat(32))
      await choose()
      await expect(ctx.browserProfiles.acquire(auto, sessionId)).rejects.toThrow('Profile unavailable')
      expect(request).toHaveBeenCalledTimes(3)
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    { requestedControl: 'human', reused: true, cancel: false },
    { requestedControl: 'agent', reused: true, cancel: false },
    { requestedControl: 'human', reused: false, cancel: true },
    { requestedControl: 'agent', reused: false, cancel: true },
    { requestedControl: 'human', reused: undefined, cancel: false },
    { requestedControl: 'agent', reused: undefined, cancel: false },
  ])('handles interrupted $requestedControl queue receipts with reused=$reused', async ({ requestedControl, reused, cancel }) => {
    const ctx = new Context()
    try {
      const stop = new AbortController()
      const request = vi.fn(async (path: string, init: { body: string }) => {
        if (path.endsWith('/lease/acquire')) {
          stop.abort()
          return jsonResponse({ status: 'queued', queueId: 'original', position: 1, aheadCount: 0, requestedControl, reused })
        }
        expect(JSON.parse(init.body)).toEqual({ sessionId, queueId: 'original' })
        return jsonResponse({ cancelled: true })
      })
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles, testConfig)
      await expect(ctx.browserProfiles.acquire(profileId, sessionId, undefined, stop.signal)).rejects.toMatchObject({ name: 'AbortError' })
      expect(request.mock.calls.map(([path]) => path)).toEqual(
        ['/lease/acquire', ...cancel ? ['/queue/cancel'] : []].map(op => '/internal/runtime/browser-profiles/' + profileId + op),
      )
    } finally { await ctx.fiber.dispose() }
  })

  it('rejects a second explicit acquisition and drops a page request when the selecting turn ends', async () => {
    const ctx = new Context()
    try {
      const first = Promise.withResolvers<Response>()
      const request = vi.fn<(path: string) => Promise<Response>>()
        .mockResolvedValueOnce(jsonResponse({ items: [saved] }))
        .mockReturnValueOnce(first.promise)
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles, testConfig)
      await instruct(ctx, '用浏览器身份「发货联调 R26」打开订单')
      const opening = ctx.browserProfiles.act(auto, sessionId, { action: 'open', url: 'https://example.org/' })
      await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(2) })
      const message: unknown = expect.stringContaining('pending')
      await expect(ctx.browserProfiles.acquire(profileId, sessionId))
        .rejects.toMatchObject({ code: 'BROWSER_PROFILE_CONFLICT', message })
      ctx.emit('session/event', agent.session, { type: 'turn/end' } as SessionEvent)
      first.resolve(jsonResponse({
        status: 'acquired', reused: true, agentMode: 'cdp', lease: { id: 'existing', fencing: 1, controlOwner: 'agent' },
      }))
      await expect(opening).rejects.toMatchObject({ code: 'BROWSER_PROFILE_CONFLICT', message: 'Browser selection changed.' })
      expect(request.mock.calls.map(([path]) => path)).toEqual([
        '/internal/runtime/browser-profiles?sessionId=' + sessionId, '/internal/runtime/browser-profiles/' + profileId + '/lease/acquire',
      ])
    } finally { await ctx.fiber.dispose() }
  })

  it('retains the first agent ticket through repeated polls and sends one action on promotion', async () => {
    const ctx = new Context()
    try {
      const view = { leaseId: '22222222-2222-4222-8222-222222222222', targetId: 'A'.repeat(32) }
      const ticketId = '44444444-4444-4444-8444-444444444444'
      const ticket = { status: 'queued', queueId: ticketId, requestedControl: 'agent', position: 2, aheadCount: 1 }
      const request = vi.fn<(path: string, init: { body: string }) => Promise<Response>>()
        .mockResolvedValueOnce(jsonResponse({ items: [saved] }))
        .mockResolvedValueOnce(jsonResponse({ ...ticket, reused: false }))
        .mockResolvedValueOnce(jsonResponse({ ...ticket, position: 1, aheadCount: 0, reused: true }))
        .mockResolvedValueOnce(jsonResponse({
          status: 'acquired', agentMode: 'cdp', engineKind: 'chromium_lite', lease: { id: view.leaseId, fencing: 2, controlOwner: 'agent' },
        }))
        .mockResolvedValueOnce(jsonResponse({ page: 'Ready', view }))
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles, testConfig)
      await instruct(ctx, '用浏览器身份「发货联调 R26」打开订单')
      await expect(ctx.browserProfiles.act(auto, sessionId, { action: 'snapshot' })).resolves.toBe('Ready')
      expect(request.mock.calls.slice(1).map(([path]) => path)).toEqual(
        ['lease/acquire', 'lease/acquire', 'lease/acquire', 'action'].map(op => '/internal/runtime/browser-profiles/' + profileId + '/' + op),
      )
      const tickets = request.mock.calls.slice(1, 4).map(([, init]) => (JSON.parse(init.body) as { queueId?: string }).queueId)
      expect(tickets).toEqual([undefined, ticketId, ticketId])
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['pending', 'manual', 'unknown', 'ended', 'changed'])('blocks page actions during or after a %s wait', async (mode) => {
    const ctx = new Context()
    try {
      const first = Promise.withResolvers<Response>()
      const request = vi.fn<(path: string) => Promise<Response>>()
        .mockResolvedValueOnce(jsonResponse({ items: [saved] }))
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce(jsonResponse({
          status: 'queued', queueId: 'other', position: 1, aheadCount: 0, reused: true, requestedControl: 'human',
        }))
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles, testConfig)
      await instruct(ctx, '用浏览器身份「发货联调 R26」打开订单')
      const act = () => ctx.browserProfiles.act(auto, sessionId, { action: 'snapshot' })
      const initial = act()
      await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(2) })
      if (mode === 'pending') await expect(act()).rejects.toMatchObject({ code: 'BROWSER_PROFILE_CONFLICT' })
      const ticket = { status: 'queued', queueId: 'manual', position: 1, aheadCount: 0, reused: true }
      if (mode === 'manual') {
        first.resolve(jsonResponse({ status: 'acquired', agentMode: 'vnc_headed', lease: { id: 'm', fencing: 1, controlOwner: 'human' } }))
      } else if (mode === 'ended') {
        first.resolve(jsonResponse({ message: 'Wait ended' }, 409))
      } else {
        first.resolve(jsonResponse({ ...ticket, requestedControl: mode === 'changed' ? 'agent' : undefined }))
      }
      await expect(initial).rejects.toMatchObject({ code: 'BROWSER_PROFILE_CONFLICT' })
      await expect(act()).rejects.toMatchObject({ code: 'BROWSER_PROFILE_CONFLICT' })
      expect(request.mock.calls.slice(1).map(([path]) => path)).toEqual(
        Array(mode === 'changed' ? 2 : 1).fill('/internal/runtime/browser-profiles/' + profileId + '/lease/acquire'),
      )
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['use', 'open'])('keeps a named human wait without sending an action after %s', async (first) => {
    const ctx = new Context()
    try {
      const request = vi.fn(async (path: string) => {
        if (path.includes('browser-profiles?')) return jsonResponse({ items: [saved] })
        if (path.endsWith('/lease/acquire')) {
          return jsonResponse({ status: 'queued', queueId: 'sidebar', position: 2, aheadCount: 1, requestedControl: 'human', reused: true })
        }
        return jsonResponse({ page: 'Unexpected action' })
      })
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles, testConfig)
      await instruct(ctx, '用浏览器身份「发货联调 R26」打开订单')
      if (first === 'use') {
        expect(await ctx.browserProfiles.acquire(auto, sessionId)).toMatchObject({
          status: 'queued', profileId, requestedControl: 'human', reused: true, queueId: 'sidebar', position: 2,
        })
      }
      const open = () => ctx.browserProfiles.act(auto, sessionId, { action: 'open', url: 'https://example.org/' })
      await expect(open()).rejects.toMatchObject({ code: 'BROWSER_PROFILE_CONFLICT' })
      await expect(open()).rejects.toMatchObject({ code: 'BROWSER_PROFILE_CONFLICT' })
      await expect(ctx.browserProfiles.act(auto, sessionId, { action: 'click', ref: 'e1' })).rejects.toMatchObject({
        code: 'BROWSER_PROFILE_CONFLICT',
      })
      expect(request.mock.calls.map(([path]) => path)).toEqual([
        '/internal/runtime/browser-profiles?sessionId=' + sessionId, '/internal/runtime/browser-profiles/' + profileId + '/lease/acquire',
      ])
    } finally { await ctx.fiber.dispose() }
  })

  it.each([true, false])('keeps original ticket ownership across promotion with reused=$0', async (reused) => {
    const ctx = new Context()
    try {
      const stop = new AbortController()
      const request = vi.fn(async (path: string, init: { body: string }) => {
        const { queueId } = JSON.parse(init.body) as { queueId?: string }
        if (path.endsWith('/queue/cancel')) return jsonResponse({ cancelled: false })
        if (!queueId) return jsonResponse({
          status: 'queued', queueId: 'ticket', position: 1, aheadCount: 0, requestedControl: 'agent', reused,
        })
        stop.abort()
        return jsonResponse({ status: 'acquired', reused: true, agentMode: 'cdp', lease: { id: 'one', controlOwner: 'agent', fencing: 1 } })
      })
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles, testConfig)
      await expect(ctx.browserProfiles.acquire(profileId, sessionId, undefined, stop.signal)).rejects.toMatchObject({ name: 'AbortError' })
      const steps = request.mock.calls.slice(1).map(([path, init]) =>
        [path.split('/').at(-1), (JSON.parse(init.body) as { queueId?: string }).queueId])
      expect(steps).toEqual(reused ? [['acquire', 'ticket']] : [['acquire', 'ticket'], ['cancel', 'ticket']])
    } finally { await ctx.fiber.dispose() }
  })

  it('resolves a named public URL before direct navigation, waits in the same FIFO and pins the ID through release', async () => {
    const ctx = new Context()
    try {
      const leaseId = '22222222-2222-4222-8222-222222222222'
      const view = { leaseId, targetId: 'A'.repeat(32) }
      const request = vi.fn<(path: string, init: { body: string }) => Promise<Response>>()
        .mockResolvedValueOnce(jsonResponse({ items: [saved] }))
        .mockResolvedValueOnce(jsonResponse({ status: 'queued', requestedControl: 'agent', position: 1, aheadCount: 0, queueId: 'original' }))
        .mockResolvedValueOnce(jsonResponse({ status: 'acquired', agentMode: 'cdp', lease: { id: leaseId, fencing: 1, controlOwner: 'agent' } }))
        .mockResolvedValueOnce(jsonResponse({ page: 'Dispatch', view }))
        .mockResolvedValueOnce(jsonResponse({ page: 'Review', view }))
        .mockResolvedValueOnce(jsonResponse({ releasedLeaseId: leaseId }))
        .mockResolvedValueOnce(jsonResponse({ page: 'Guest' }))
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles, testConfig)
      const url = 'https://example.org'
      await instruct(ctx, '请用内置 Browser Use 插件的「发货联调 R26」身份打开 ' + url)
      expect(request).not.toHaveBeenCalled()
      expect(await ctx.browserProfiles.act(auto, sessionId, { action: 'open', url })).toBe('Dispatch')
      expect(JSON.parse(request.mock.calls[2]![1].body)).toMatchObject({ queueId: 'original' })
      await instruct(ctx, 'Use profile "Other"', 'browser-return', 2)
      expect(await ctx.browserProfiles.act(auto, sessionId, { action: 'snapshot' })).toBe('Review')
      await ctx.browserProfiles.release(auto, sessionId)
      expect(JSON.parse(request.mock.calls[5]![1].body)).toMatchObject({ leaseId })
      expect(request.mock.calls.slice(1).map(([path]) => path)).toEqual(
        ['lease/acquire', 'lease/acquire', 'action', 'action', 'lease/release'].map(op => '/internal/runtime/browser-profiles/' + profileId + '/' + op),
      )
      await instruct(ctx, 'Open the public page. Its title is “发货联调 R26”.')
      expect(await ctx.browserProfiles.act(auto, sessionId, { action: 'open', url })).toBe('Guest')
      expect(request.mock.calls.at(-1)![0]).toContain('/default/action')
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps the ID from the first authorized listing and rejects model overrides on every operation', async () => {
    const ctx = new Context()
    try {
      const request = vi.fn<(path: string) => Promise<Response>>()
        .mockResolvedValueOnce(jsonResponse({ items: [saved, { ...saved, scope: 'user', id: other }] }))
        .mockResolvedValueOnce(jsonResponse({ status: 'acquired', agentMode: 'cdp', lease: { id: 'existing', fencing: 1, controlOwner: 'agent' } }))
        .mockResolvedValueOnce(jsonResponse({ message: 'Grant revoked' }, 403))
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles)
      await instruct(ctx, 'Use the shared browser profile “发货联调  r26” for the public site.', 'schedule')
      await ctx.browserProfiles.list(sessionId)
      const api = ctx.browserProfiles
      const temp = BrowserProfileId('temporary')
      await expect(api.acquire(temp, sessionId)).rejects.toThrow('指定的浏览器身份')
      await expect(api.act(other, sessionId, { action: 'snapshot' })).rejects.toThrow('selected browser')
      await expect(api.handoff(temp, sessionId)).rejects.toThrow('selected browser')
      await expect(api.cancelQueue(other, sessionId)).rejects.toThrow('selected browser')
      await expect(api.release(temp, sessionId)).rejects.toThrow('selected browser')
      expect(request).toHaveBeenCalledTimes(1)
      expect(await api.acquire(auto, sessionId)).toMatchObject({ profileId })
      await expect(api.act(auto, sessionId, { action: 'snapshot' })).rejects.toThrow('Grant revoked')
      expect(request.mock.calls[2]![0]).toContain('/' + profileId + '/action')
      expect(request).toHaveBeenCalledTimes(3)
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    ['用浏览器身份「发货联调」打开', [saved], '核对全名'],
    ['Use profile "发货联调 R26"', [{ ...saved, scope: 'temporary' }], 'unavailable'],
    ['用个人身份「发货联调 R26」打开', [saved], 'unavailable'],
    ['用浏览器身份 发货联调 R26 打开', [saved, { ...saved, id: other, scope: 'user' }], 'Select one'],
    ['Use the "发货联调 R26" browser profile', [{ ...saved, allowAgentUse: false }], 'manual control'],
    ['Use browser profile 发货联调 R26 to check', [{ ...saved, engineKind: 'camoucat_vnc' }], '仅限人工'],
    ['用「发货联调 R26」身份打开，再用「其他」身份访问', [saved], 'Select one'],
  ] as const)('does not open a substitute for %s', async (instruction, items, error) => {
    const ctx = new Context()
    try {
      const request = vi.fn(async (_path: string) => jsonResponse({ items }))
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles)
      await instruct(ctx, instruction)
      await expect(ctx.browserProfiles.act(auto, sessionId, { action: 'open', url: 'https://example.org' })).rejects.toThrow(error)
      await expect(ctx.browserProfiles.acquire(BrowserProfileId('temporary'), sessionId)).rejects.toThrow(error)
      expect(request.mock.calls.every(([path]) => path.includes('browser-profiles?'))).toBe(true)
    } finally { await ctx.fiber.dispose() }
  })

  it('requires a named identity to agree with the sidebar, keeping page-only access and existing control', async () => {
    const ctx = new Context()
    try {
      const leaseId = '22222222-2222-4222-8222-222222222222'
      const view = { leaseId, targetId: 'A'.repeat(32) }
      const request = vi.fn(async (path: string) => path.includes('browser-profiles?')
        ? jsonResponse({ items: [{ ...saved, callerHoldsLease: true }] })
        : jsonResponse({ page: 'Review', view }))
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles)
      const api = ctx.browserProfiles
      const select = (target: string) => instruct(ctx, '用浏览器身份「发货联调 R26」核对页面', 'user', 1,
        'browser-use.page.' + target + '.' + '0'.repeat(32))
      const read = () => api.act(auto, sessionId, { action: 'snapshot' })
      await select('temporary.new.new')
      await expect(read()).rejects.toThrow('侧栏')
      await select([other, leaseId, view.targetId].join('.'))
      await expect(read()).rejects.toThrow('sidebar selection')
      await select([profileId, leaseId, view.targetId].join('.'))
      expect(await read()).toBe('Review')
      await expect(api.release(auto, sessionId)).rejects.toThrow('Current page only')
      await instruct(ctx, '用浏览器身份「发货联调 R26」核对页面')
      expect(await read()).toBe('Review')
      expect(request.mock.calls.filter(([path]) => !path.includes('browser-profiles?')).map(([path]) => path))
        .toEqual(Array(2).fill('/internal/runtime/browser-profiles/' + profileId + '/action'))
    } finally { await ctx.fiber.dispose() }
  })

  it('discards a delayed lookup after the selecting turn ends', async () => {
    const ctx = new Context()
    try {
      const pending = Promise.withResolvers<Response>()
      const request = vi.fn(() => pending.promise)
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles)
      await instruct(ctx, 'Use browser profile "发货联调 R26"')
      const opening = ctx.browserProfiles.acquire(auto, sessionId)
      expect(request).toHaveBeenCalledOnce()
      await instruct(ctx, 'Open a public page')
      pending.resolve(jsonResponse({ items: [saved] }))
      await expect(opening).rejects.toThrow('selection changed')
      expect(request).toHaveBeenCalledOnce()
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['queued', 'new', 'reused'] as const)('cleans up only the %s request when cancellation races a named lease receipt', async (mode) => {
    const ctx = new Context()
    try {
      const controller = new AbortController()
      const request = vi.fn(async (path: string) => {
        if (path.includes('browser-profiles?')) return jsonResponse({ items: [saved] })
        if (!path.endsWith('/lease/acquire')) return jsonResponse({ error: 'lost acknowledgement' }, 503)
        controller.abort()
        return jsonResponse(mode === 'queued'
          ? { status: 'queued', queueId: 'original', position: 1, aheadCount: 0, requestedControl: 'agent', reused: false }
          : { status: 'acquired', agentMode: 'cdp', reused: mode === 'reused', lease: { id: 'one', controlOwner: 'agent', fencing: 1 } })
      })
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles)
      await instruct(ctx, '用浏览器身份「发货联调 R26」打开订单')
      await expect(ctx.browserProfiles.act(auto, sessionId, { action: 'open', url: 'https://example.org' }, controller.signal))
        .rejects.toMatchObject({ name: 'AbortError' })
      const cleanup = mode === 'queued' ? ['/queue/cancel'] : mode === 'new' ? ['/lease/release'] : []
      expect(request.mock.calls.slice(1).map(([path]) => path)).toEqual(
        ['/lease/acquire', ...cleanup].map(op => '/internal/runtime/browser-profiles/' + profileId + op),
      )
    } finally { await ctx.fiber.dispose() }
  })

  it('discards a named selection at turn end and ignores rejected instructions', async () => {
    const ctx = new Context()
    try {
      const request = vi.fn(async (_path: string) => jsonResponse({ page: 'Public' }))
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles)
      const agent = { id: sessionId, session: { id: sessionId } } as Agent
      const messages = [instruction('Use browser profile "Work"')]
      await instruct(ctx, 'Use browser profile "Work"')
      ctx.emit('session/event', agent.session, { type: 'step/end' } as SessionEvent)
      ctx.emit('session/event', agent.session, { type: 'turn/end' } as SessionEvent)
      await agentEvents(ctx, agent).waterfall('agent/pre-step',
        { messages, turn: 2, step: 2, signal: new AbortController().signal }, async () => ({ kind: 'reject' }))
      await ctx.browserProfiles.act(auto, sessionId, { action: 'snapshot' })
      expect(request.mock.calls[0]![0]).toContain('/default/action')
    } finally { await ctx.fiber.dispose() }
  })

  it('does not continue on a different lease or an invalid page after selecting a named profile', async () => {
    const ctx = new Context()
    try {
      const id = '22222222-2222-4222-8222-222222222222'
      const lease = { id, fencing: 1, controlOwner: 'agent' }
      const request = vi.fn()
        .mockResolvedValueOnce(jsonResponse({ items: [{ ...saved, callerHoldsLease: true }] }))
        .mockResolvedValueOnce(jsonResponse({ page: 'Review', view: { leaseId: id, targetId: 'A'.repeat(32) } }))
        .mockResolvedValueOnce(jsonResponse({ pausedLeaseId: 'other' }))
        .mockResolvedValueOnce(jsonResponse({ lease: { ...lease, id: 'other' } }))
        .mockResolvedValueOnce(jsonResponse({ lease }))
        .mockResolvedValueOnce(jsonResponse({}))
        .mockResolvedValueOnce(jsonResponse({ page: 'Review' }))
        .mockResolvedValueOnce(jsonResponse({ lease: { ...lease, controlOwner: 'human' } }))
        .mockResolvedValueOnce(jsonResponse(null))
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles, testConfig)
      const api = ctx.browserProfiles
      const read = () => api.act(auto, sessionId, { action: 'snapshot' })
      await instruct(ctx, '用浏览器身份「发货联调 R26」核对订单')
      expect(await read()).toBe('Review')
      await expect(read()).rejects.toThrow('control changed')
      await expect(api.handoff(auto, sessionId)).rejects.toThrow('control changed')
      expect(await api.handoff(auto, sessionId)).toMatchObject({ id })
      await expect(read()).rejects.toThrow('Invalid browser page')
      expect(await read()).toBe('Review')
      await expect(api.handoff(auto, sessionId)).rejects.toThrow('Invalid lease response')
    } finally { await ctx.fiber.dispose() }
  })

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
    await ctx.plugin(GatewayBrowserProfiles, testConfig)

    await expect(ctx.browserProfiles.list(sessionId)).rejects.toSatisfy((error: unknown) =>
      error instanceof BrowserProfileError && error.code === 'BROWSER_PROFILE_FORBIDDEN',
    )
    expect(request).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('lists authorized profiles, acquires Filtered CDP or queue status, hands off, releases, and cancels queue', async () => {
    const ctx = new Context()
    let checks = 0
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
            agentMode: 'cdp',
            status: 'acquired',
            lease: { id: '22222222-2222-4222-8222-222222222222', fencing: 3, controlOwner: 'agent', handoffReason: null },
            reused: false,
          })
        }
        return jsonResponse({
          status: 'acquired',
          lease: { id: '22222222-2222-4222-8222-222222222222', fencing: 3, controlOwner: 'agent', handoffReason: null },
          reused: false,
          engineKind: 'chromium_lite',
          agentMode: 'cdp',
        })
      }
      if (path.endsWith('/action')) return jsonResponse({ page: 'Order received', view: { leaseId: '22222222-2222-4222-8222-222222222222', targetId: 'A'.repeat(32) } })
      if (path.endsWith('/lease/status')) {
        return jsonResponse({
          lease: { id: '22222222-2222-4222-8222-222222222222', fencing: 3, controlOwner: ++checks === 1 ? 'human' : 'agent' },
        })
      }
      if (path.endsWith('/lease/handoff')) {
        return jsonResponse({
          lease: { id: '22222222-2222-4222-8222-222222222222', fencing: 3, controlOwner: 'human', handoffReason: '2FA required' },
        })
      }
      if (path.endsWith('/lease/release')) {
        return jsonResponse(releaseNull
          ? { releasedLeaseId: null, promotedNext: false }
          : { releasedLeaseId: '22222222-2222-4222-8222-222222222222', promotedNext: true })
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
    await ctx.plugin(GatewayBrowserProfiles, testConfig)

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
      expect(acq).not.toHaveProperty('cdpHttpEndpoint')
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
      expect(acqVnc).not.toHaveProperty('cdpHttpEndpoint')
    }

    mode = 'acquired-vnc-minimal'
    const acqVncMin = await ctx.browserProfiles.acquire(profileId, sessionId)
    expect(acqVncMin.status).toBe('acquired')

    mode = 'queued'
    const q1 = await ctx.browserProfiles.acquire(profileId, sessionId)
    expect(q1).toEqual({ status: 'queued', profileId, queueId: 'q1', position: 2, aheadCount: 1, holderUsername: 'bob' })

    mode = 'queued-no-holder'
    const q2 = await ctx.browserProfiles.acquire(profileId, sessionId)
    expect(q2).toEqual({ status: 'queued', profileId, queueId: 'q2', position: 1, aheadCount: 0, holderUsername: null })
    await expect(ctx.browserProfiles.acquire(auto, sessionId)).resolves.toMatchObject({
      status: 'queued', profileId: BrowserProfileId('temporary'), queueId: 'q2',
    })

    const handed = await ctx.browserProfiles.handoff(profileId, sessionId, '2FA required', ac.signal)
    expect(handed.controlOwner).toBe('agent')
    expect(checks).toBe(2)
    expect(await ctx.browserProfiles.act(profileId, sessionId, { action: 'snapshot' })).toBe('Order received')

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

  it('waits on the same agent ticket and withdraws just that ticket on interruption', async () => {
    const ctx = new Context()
    const ticket = { status: 'queued', reused: false, queueId: 'original', position: 2, aheadCount: 1, requestedControl: 'agent' }
    const ac = new AbortController()
    const request = vi.fn<(path: string, init: { body: string }) => Promise<Response>>()
      .mockResolvedValueOnce(jsonResponse(ticket))
      .mockResolvedValueOnce(jsonResponse({ status: 'acquired', agentMode: 'cdp', lease: { id: 'lease', fencing: 4, controlOwner: 'agent' } }))
      .mockResolvedValueOnce(jsonResponse(ticket))
      .mockResolvedValueOnce(jsonResponse({ cancelled: true }))
    ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
    await ctx.plugin(GatewayBrowserProfiles, testConfig)
    await expect(ctx.browserProfiles.acquire(profileId, sessionId)).resolves.toMatchObject({ status: 'acquired' })
    expect(JSON.parse(request.mock.calls[1]![1].body)).toMatchObject({ queueId: 'original' })
    const pending = ctx.browserProfiles.acquire(profileId, sessionId, undefined, ac.signal)
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(3) })
    ac.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(request.mock.calls[3]![0]).toMatch(/queue\/cancel$/u)
    expect(JSON.parse(request.mock.calls[3]![1].body)).toEqual({ sessionId, queueId: 'original' })
    await ctx.fiber.dispose()
  })

  it('binds only the submitted turn to its tab and never replays input after a manual takeover', async () => {
    const ctx = new Context()
    const leaseId = '22222222-2222-4222-8222-222222222222'
    const targetId = 'A'.repeat(32)
    const request = vi.fn<(path: string, init: { body: string }) => Promise<Response>>()
      .mockResolvedValueOnce(jsonResponse({ pausedLeaseId: leaseId }))
      .mockResolvedValueOnce(jsonResponse({ lease: { id: leaseId, fencing: 4, controlOwner: 'agent' } }))
      .mockResolvedValueOnce(jsonResponse({ page: 'East', view: { leaseId, targetId } }))
      .mockResolvedValueOnce(jsonResponse({ page: 'Public' }))
    ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
    await ctx.plugin(GatewayBrowserProfiles, testConfig)
    const agent = { id: sessionId } as Agent
    const enter = (step: number, rpcId?: string) => {
      const messages = rpcId ? [instruction('', 'user', rpcId)] : []
      return agentEvents(ctx, agent).waterfall('agent/pre-step',
        { messages, turn: 1, step, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }))
    }
    await enter(1, `browser-use.${profileId}.${leaseId}.${targetId}.${'0'.repeat(32)}`)
    await expect(ctx.browserProfiles.act(BrowserProfileId('temporary'), sessionId, { action: 'snapshot' })).rejects.toThrow('selected browser')
    const result = await ctx.browserProfiles.act(auto, sessionId, { action: 'click', ref: 'e1' })
    expect(result).toEqual({ kind: 'returned' })
    expect(request.mock.calls[0]![0]).toContain('/' + profileId + '/action')
    expect(JSON.parse(request.mock.calls[0]![1].body)).toMatchObject({ scope: 'page', view: { leaseId, targetId } })
    expect(request.mock.calls[1]![0]).toMatch(/lease\/status$/u)
    await agentEvents(ctx, agent).serial('agent/turn-stopping', { turn: 1, signal: new AbortController().signal })
    await enter(2)
    await expect(ctx.browserProfiles.act(auto, sessionId, { action: 'click', ref: 'e1' })).rejects.toThrow('fresh snapshot')
    expect(request).toHaveBeenCalledTimes(2)
    expect(await ctx.browserProfiles.act(auto, sessionId, { action: 'snapshot' })).toBe('East')
    expect(JSON.parse(request.mock.calls[2]![1].body)).toMatchObject({ view: { leaseId, targetId } })
    await expect(ctx.browserProfiles.act(auto, sessionId, { action: 'press', text: 'Enter' })).rejects.toThrow('fresh snapshot')
    expect(request).toHaveBeenCalledTimes(3)
    await enter(1, 'normal')
    expect(await ctx.browserProfiles.act(auto, sessionId, { action: 'snapshot' })).toBe('Public')
    expect(request.mock.calls[3]![0]).toContain('/default/action')
    expect(JSON.parse(request.mock.calls[3]![1].body)).not.toHaveProperty('view')
    const second = { leaseId, targetId: 'B'.repeat(32) }
    request.mockResolvedValueOnce(jsonResponse({ page: 'West', view: second }))
      .mockResolvedValueOnce(jsonResponse({ page: 'Saved', view: second }))
      .mockResolvedValueOnce(jsonResponse({ page: 'Wrong', view: second }))
    await enter(1, `browser-use.browser.${profileId}.${leaseId}.${targetId}.${'2'.repeat(32)}`)
    await ctx.browserProfiles.act(auto, sessionId, { action: 'switch_tab', tabId: 't2' })
    await enter(2)
    await ctx.browserProfiles.act(auto, sessionId, { action: 'fill', ref: 'e2', text: 'West' })
    expect(JSON.parse(request.mock.calls[4]![1].body)).toMatchObject({ scope: 'browser', view: { leaseId, targetId } })
    expect(JSON.parse(request.mock.calls[5]![1].body)).toMatchObject({ scope: 'browser', view: second })
    await enter(1, `browser-use.page.${profileId}.${leaseId}.${targetId}.${'3'.repeat(32)}`)
    await expect(ctx.browserProfiles.release(auto, sessionId)).rejects.toThrow('Current page only')
    await expect(ctx.browserProfiles.act(auto, sessionId, { action: 'snapshot' })).rejects.toThrow('browser changed')
    await expect(enter(1, 'browser-use.page.bad')).rejects.toThrow('Invalid browser selection')
    await expect(enter(1, `browser-use.page.${profileId}.new.new.${'0'.repeat(32)}`)).rejects.toThrow('Invalid browser selection')
    await enter(1, 'browser-use.browser.temporary.new.new.' + '0'.repeat(32))
    request.mockResolvedValueOnce(jsonResponse({ page: 'Missing tab' }))
    await expect(ctx.browserProfiles.act(auto, sessionId, { action: 'open', url: 'https://example.org' })).rejects.toThrow('browser changed')
    await expect(enter(1, `browser-use.untrusted.${profileId}.${leaseId}.${targetId}.${'4'.repeat(32)}`)).rejects.toThrow('Invalid browser scope')
    await ctx.fiber.dispose()
  })

  it('abandons a handback on cancellation or a changed lease', async () => {
    const ctx = new Context()
    const leaseId = '22222222-2222-4222-8222-222222222222'
    const request = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ pausedLeaseId: leaseId }))
      .mockResolvedValueOnce(jsonResponse({ pausedLeaseId: leaseId }))
      .mockResolvedValueOnce(jsonResponse({ lease: { id: 'other', fencing: 4, controlOwner: 'agent' } }))
    ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
    await ctx.plugin(GatewayBrowserProfiles, testConfig)
    const ac = new AbortController()
    const pending = ctx.browserProfiles.act(profileId, sessionId, { action: 'click', ref: 'e1' }, ac.signal)
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(1) })
    ac.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await expect(ctx.browserProfiles.act(profileId, sessionId, { action: 'snapshot' })).rejects.toThrow('control changed')
    expect(request).toHaveBeenCalledTimes(3)
    await ctx.fiber.dispose()
  })

  it('only unlocks changes after a fresh view of the returned lease reaches another model step', async () => {
    const ctx = new Context()
    const leaseId = '22222222-2222-4222-8222-222222222222'
    const lease = { id: leaseId, fencing: 1 }
    const view = { leaseId, targetId: 'B'.repeat(32) }
    const agent = { id: sessionId } as Agent
    const ask = vi.fn()
      .mockResolvedValueOnce({ answers: [{ id: 'browser-after-return', selected: ['仅允许这一次'] }] })
      .mockResolvedValueOnce({ answers: [{ id: 'browser-after-return', selected: ['拒绝'] }] })
    ctx.provide('agents', { get: () => agent } as never)
    ctx.provide('userQuestions', { ask } as never)
    const request = vi.fn<(path: string, init: { body: string }) => Promise<Response>>()
      .mockResolvedValueOnce(jsonResponse({ lease: { ...lease, controlOwner: 'human' } }))
      .mockResolvedValueOnce(jsonResponse({ lease: { ...lease, controlOwner: 'agent' } }))
      .mockResolvedValueOnce(jsonResponse({ page: 't1', view }))
      .mockResolvedValueOnce(jsonResponse({ page: 'Unrelated', view: { leaseId: 'other' } }))
      .mockResolvedValueOnce(jsonResponse({ page: 'Order received', view }))
      .mockResolvedValueOnce(jsonResponse({ page: 'Continue', view }))
    ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
    await ctx.plugin(GatewayBrowserProfiles, testConfig)
    const enter = (step: number) => agentEvents(ctx, agent).waterfall('agent/pre-step',
      { messages: [], turn: 1, step, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    const submit = () => ctx.browserProfiles.act(profileId, sessionId, { action: 'click', ref: 'e2' }, AbortSignal.timeout(5_000))
    await ctx.browserProfiles.handoff(profileId, sessionId)
    await enter(2)
    await ctx.browserProfiles.act(profileId, sessionId, { action: 'tabs' })
    await enter(3)
    await expect(submit()).rejects.toThrow('fresh snapshot')
    await expect(ctx.browserProfiles.act(profileId, sessionId, { action: 'snapshot' })).rejects.toThrow('control changed')
    await enter(4)
    await expect(submit()).rejects.toThrow('fresh snapshot')
    await expect(ctx.browserProfiles.handoff(profileId, sessionId)).rejects.toThrow('fresh snapshot')
    const child = { id: 'sess-child' as SessionId } as Agent
    expect(await ctx.browserProfiles.act(profileId, sessionId, { action: 'switch_tab', tabId: 't1' }, undefined, child.id)).toBe('Order received')
    await expect(submit()).rejects.toThrow('fresh snapshot')
    await enter(5)
    await expect(submit()).rejects.toThrow('fresh snapshot')
    await agentEvents(ctx, child).waterfall('agent/pre-step',
      { messages: [], turn: 1, step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
    expect(ask).not.toHaveBeenCalled()
    expect(await submit()).toBe('Continue')
    expect(JSON.parse(request.mock.calls[5]![1].body)).toMatchObject({ operation: { action: 'click' }, view })
    await enter(6)
    expect(await ctx.browserProfiles.act(profileId, sessionId, { action: 'press', text: 'Enter' })).toEqual({ kind: 'stopped' })
    expect(ask).toHaveBeenCalledTimes(2)
    expect(ask.mock.calls[0]?.[0]).toMatchObject({
      questions: [{ intent: { kind: 'approval', display: { question: { en: 'Allow one click after handback?', zh: '交还后，允许智能体点击一次吗？' } } } }],
    })
    await enter(7)
    await expect(submit()).rejects.toThrow()
    expect(request).toHaveBeenCalledTimes(6)
    await ctx.fiber.dispose()
  })

  it.each(['missing', 'changed'] as const)('sends no activation if the confirmation is %s', async (mode) => {
    const ctx = new Context()
    try {
      const leaseId = '22222222-2222-4222-8222-222222222222'
      const request = vi.fn()
        .mockResolvedValueOnce(jsonResponse({ pausedLeaseId: leaseId }))
        .mockResolvedValueOnce(jsonResponse({ lease: { id: leaseId, fencing: 3, controlOwner: 'agent' } }))
        .mockResolvedValueOnce(jsonResponse({ page: 'Review', view: { leaseId, targetId: 'A'.repeat(32) } }))
        .mockResolvedValueOnce(jsonResponse({ page: 'Other', view: { leaseId, targetId: 'B'.repeat(32) } }))
      const agent = { id: sessionId } as Agent
      ctx.provide('agents', { get: () => agent } as never)
      if (mode === 'changed') {
        ctx.provide('userQuestions', { ask: async () => {
          await ctx.browserProfiles.act(profileId, sessionId, { action: 'switch_tab', tabId: 't2' })
          return { answers: [{ id: 'browser-after-return', selected: ['仅允许这一次'] }] }
        } } as never)
      }
      ctx.provide('gatewayRuntime', { interactive: () => undefined, request } as never)
      await ctx.plugin(GatewayBrowserProfiles, testConfig)
      const snapshot = () => ctx.browserProfiles.act(profileId, sessionId, { action: 'snapshot' })
      await snapshot()
      await snapshot()
      await agentEvents(ctx, agent).waterfall('agent/pre-step',
        { messages: [], turn: 1, step: 3, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
      expect(await ctx.browserProfiles.act(profileId, sessionId, { action: 'press', text: 'Space' })).toEqual({ kind: 'stopped' })
      expect(request).toHaveBeenCalledTimes(mode === 'changed' ? 4 : 3)
    } finally { await ctx.fiber.dispose() }
  })

  it('maps every HTTP failure status and rejects malformed Gateway payloads', async () => {
    const ctx = new Context()
    let nextResponse: Response = jsonResponse({})
    ctx.provide('gatewayRuntime', {
      interactive: () => undefined,
      request: vi.fn(async () => nextResponse),
    } as never)
    await ctx.plugin(GatewayBrowserProfiles, testConfig)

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
    nextResponse = jsonResponse({ status: 'acquired', lease: { id: 123 }, agentMode: 'cdp' })
    await expect(ctx.browserProfiles.acquire(profileId, sessionId)).rejects.toThrow(/Invalid lease response/)

    // Malformed handoff / release payloads
    nextResponse = jsonResponse('bad')
    await expect(ctx.browserProfiles.handoff(profileId, sessionId)).rejects.toThrow(/Invalid lease handoff/)
    nextResponse = jsonResponse('bad')
    await expect(ctx.browserProfiles.release(profileId, sessionId)).rejects.toThrow(/Invalid lease release/)

    await ctx.fiber.dispose()
  })
})
