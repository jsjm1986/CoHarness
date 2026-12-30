import { conversationSnapshot } from '@deepseek-ai/dsh-client-test-runtime'
// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { ProjectUiPolicyRuntime, SlotRegistry, type SessionCreateOptions, type SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { ComposerChainProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ConversationShareAction, type ConversationShareInjected } from '../src/client/ConversationShareAction.tsx'
import { LogoutButton } from '../src/client/LogoutButton.tsx'
import { ReadOnlyComposer } from '../src/client/ReadOnlyComposer.tsx'
import { ScopeControl, type ScopeControlInjected } from '../src/client/ScopeControl.tsx'
import { CollaborationClient, type CollaborationContext } from '../src/client/collaboration-client.ts'
import { apply, inject } from '../src/client/index.ts'

const baseContext: CollaborationContext = {
  user: { id: 7, username: 'lin', displayName: '林工', role: 'member' },
  scope: { kind: 'project', projectId: 9, projectName: '支付重构', mode: 'rw' },
  projects: [{ projectId: 9, name: '支付重构', path: '/srv/pay', mode: 'rw' }],
}

function conversationDetail(sessionId: string, visibility: 'project' | 'private') {
  return {
    access: {
      sessionId,
      rootSessionId: sessionId,
      projectId: 9,
      visibility,
      creatorUserId: 7,
      mode: 'rw',
      canRead: true,
      canWrite: true,
      canManage: true,
    },
    conversation: {
      sessionId,
      creatorUserId: 7,
      creatorDisplayName: '林工',
      visibility,
      participants: [],
      updatedAt: 1,
    },
  }
}

async function bench(context: CollaborationContext, documentIdentity = false, initialResponse?: Promise<Response>) {
  const ctx = new Context()
  const policy = new ProjectUiPolicyRuntime()
  ctx.provide('projectUiPolicy', policy)
  if (documentIdentity) ctx.provide('connection', { onPrincipalChange: vi.fn(() => () => {}) } as never)
  ctx.provide('deploymentContext', { getSnapshot: () => ({ phase: 'ready', showComputer: true, aggregateComputers: true }), subscribe: () => () => {}, refresh: vi.fn() } as never)
  await ctx.plugin(SlotRegistry).await()
  ctx.provide('sessions', {})
  if (ctx.get('deploymentContext') === undefined) ctx.provide('deploymentContext', { getSnapshot: () => ({ phase: 'ready', showComputer: true, aggregateComputers: true }), subscribe: () => () => {}, refresh: vi.fn() } as never)
  ctx.provide('locale', { register: vi.fn(() => () => {}) })
  ctx.slots.register({
    name: 'root',
    children: {
      'sidebar.footer.action': { kind: 'list', scope: 'root' },
      'shell.mobile.header.context': { kind: 'list', scope: 'root' },
      'sidebar.settings.action': { kind: 'list', scope: 'root' },
      'conversation.session.header.actions': { kind: 'list', scope: 'session' },
      'conversation.composer': { kind: 'chain', scope: 'session' },
    },
  } as never, () => null)
  const originalFetch = globalThis.fetch
  const fetcher = vi.fn((input: RequestInfo | URL, _init?: RequestInit) => {
    const path = typeof input === 'string'
      ? input
      : input instanceof URL ? input.href : input.url
    if (path === '/account/api/context') return Promise.resolve(Response.json(context))
    const match = /^\/account\/api\/conversations\/(.+)$/.exec(path)
    if (match !== null) {
      const sessionId = decodeURIComponent(match[1]!)
      const visibility = sessionId === 'private-blank' ? 'private' : 'project'
      return Promise.resolve(Response.json(conversationDetail(sessionId, visibility)))
    }
    return Promise.resolve(new Response(null, { status: 204 }))
  })
  if (initialResponse !== undefined) fetcher.mockReturnValueOnce(initialResponse)
  globalThis.fetch = fetcher
  const fiber = ctx.plugin({ inject: [...inject], apply })
  try {
    await fiber.await()
    const scopeEntry = ctx.slots.entries('sidebar.footer.action')
      .find(entry => entry.component === ScopeControl)!
    const scope = (scopeEntry.inject as unknown as () => ScopeControlInjected)()
    if (initialResponse === undefined) {
      await vi.waitFor(() => { expect(scope.hooks.collaboration.getSnapshot().status).toBe('ready') })
    } else {
      await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledOnce() })
    }
    return { ctx, policy, fiber, fetcher, scope, restore: () => { globalThis.fetch = originalFetch },
      contextCalls: () => fetcher.mock.calls.filter(([input]) => (typeof input === 'string' ? input
        : input instanceof URL ? input.href : input.url) === '/account/api/context') }
  } catch (error) {
    try { await fiber.dispose() }
    finally { globalThis.fetch = originalFetch }
    throw error
  }
}

describe('ui-collaboration apply', () => {
  it('keeps fresh account proof on the first handshake and withdraws it on reconnect', async () => {
    const b = await bench(baseContext)
    try {
      b.ctx.emit('connection/will-reset', true)
      b.ctx.emit('connection/reset', true)
      expect(b.scope.hooks.collaboration.getSnapshot().contextVerified).toBe(true)
      expect(b.policy.getSnapshot().verifiedAccountId).toBe(baseContext.user.id)
      expect(b.contextCalls()).toHaveLength(1)

      b.fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }))
      b.ctx.emit('connection/will-reset', false)
      expect(b.scope.hooks.collaboration.getSnapshot().contextVerified).toBe(false)
      expect(b.policy.getSnapshot().verifiedAccountId).toBeUndefined()
      expect(b.contextCalls()).toHaveLength(1)
      b.ctx.emit('connection/reset', false)
      expect(b.scope.hooks.collaboration.getSnapshot().contextVerified).toBe(false)
      expect(b.policy.getSnapshot().verifiedAccountId).toBeUndefined()
      await vi.waitFor(() => { expect(b.contextCalls()).toHaveLength(2) })
      await vi.waitFor(() => { expect(b.scope.hooks.collaboration.getSnapshot().contextVerified).toBe(false) })

      b.ctx.emit('connection/reset', true)
      await vi.waitFor(() => { expect(b.scope.hooks.collaboration.getSnapshot().contextVerified).toBe(true) })
      expect(b.contextCalls()).toHaveLength(3)
    } finally {
      await b.fiber.dispose()
      b.restore()
    }
  })

  it('joins a pending initial account request without aborting it at the first handshake', async () => {
    const pending = Promise.withResolvers<Response>()
    const b = await bench(baseContext, false, pending.promise)
    const signal = b.contextCalls()[0]?.[1]?.signal
    try {
      expect(b.scope.hooks.collaboration.getSnapshot().contextVerified).toBe(false)
      b.ctx.emit('connection/will-reset', true)
      b.ctx.emit('connection/reset', true)
      expect(signal?.aborted).toBe(false)
      expect(b.contextCalls()).toHaveLength(1)
      expect(b.policy.getSnapshot().verifiedAccountId).toBeUndefined()
      pending.resolve(Response.json(baseContext))
      await vi.waitFor(() => { expect(b.scope.hooks.collaboration.getSnapshot().contextVerified).toBe(true) })
      expect(b.policy.getSnapshot().verifiedAccountId).toBe(baseContext.user.id)
      expect(b.contextCalls()).toHaveLength(1)
    } finally {
      pending.resolve(Response.json(baseContext))
      try { await b.fiber.dispose() }
      finally { b.restore() }
    }
  })

  it('aborts pre-publication account reads and requires a new verified result after reconnect reset', async () => {
    const b = await bench(baseContext)
    const old = Promise.withResolvers<Response>()
    const fresh = Promise.withResolvers<Response>()
    b.fetcher.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    try {
      const collaboration = b.scope.hooks.collaboration
      if (!(collaboration instanceof CollaborationClient)) throw new Error('Fixture does not own the collaboration client')
      const previous = collaboration.load()
      await vi.waitFor(() => { expect(b.contextCalls()).toHaveLength(2) })
      const oldSignal = b.contextCalls()[1]?.[1]?.signal
      b.ctx.emit('connection/will-reset', false)
      expect(oldSignal?.aborted).toBe(true)
      expect(b.scope.hooks.collaboration.getSnapshot().contextVerified).toBe(false)
      expect(b.policy.getSnapshot().verifiedAccountId).toBeUndefined()
      expect(b.policy.getSnapshot().accountPermissions).toBe('unknown')
      expect(b.contextCalls()).toHaveLength(2)

      b.ctx.emit('connection/reset', false)
      await vi.waitFor(() => { expect(b.contextCalls()).toHaveLength(3) })
      expect(b.contextCalls()[2]?.[1]?.signal?.aborted).toBe(false)
      old.resolve(Response.json({ ...baseContext, user: { ...baseContext.user, id: 11 } }))
      await previous
      expect(b.scope.hooks.collaboration.getSnapshot().contextVerified).toBe(false)
      expect(b.policy.getSnapshot().verifiedAccountId).toBeUndefined()
      fresh.resolve(Response.json(baseContext))
      await vi.waitFor(() => { expect(b.scope.hooks.collaboration.getSnapshot().contextVerified).toBe(true) })
      expect(b.policy.getSnapshot().verifiedAccountId).toBe(baseContext.user.id)
      expect(b.contextCalls()).toHaveLength(3)
    } finally {
      old.resolve(Response.json(baseContext))
      fresh.resolve(Response.json(baseContext))
      try { await b.fiber.dispose() }
      finally { b.restore() }
    }
  })
  it('withdraws account persistence during a transport renewal and restores it on re-verification', async () => {
    const b = await bench(baseContext, true)
    const response = Promise.withResolvers<Response>()
    try {
      expect(b.policy.getSnapshot().verifiedAccountId).toBe(7)
      b.fetcher.mockImplementationOnce(() => response.promise)
      b.ctx.emit('connection/reset')
      expect(b.policy.getSnapshot().verifiedAccountId).toBeUndefined()
      expect(b.policy.getSnapshot().accountPermissions).toBe('unknown')
      response.resolve(Response.json(baseContext))
      await vi.waitFor(() => { expect(b.policy.getSnapshot().accountPermissions).toBe('standard') })
      expect(b.policy.getSnapshot().verifiedAccountId).toBe(7)
      await b.fiber.dispose()
      expect(b.policy.getSnapshot().verifiedAccountId).toBeUndefined()
    } finally { response.resolve(Response.json(baseContext)); b.restore(); await b.ctx.fiber.dispose() }
  })

  it('publishes verified account eligibility and withdraws it on a failed reconnect refresh', async () => {
    const b = await bench({ ...baseContext,
      user: { ...baseContext.user, role: 'admin' }, fullAccess: true, autoReviewEligible: true,
    })
    try {
      expect(b.policy.getSnapshot().accountPermissions).toBe('full-and-auto')
      b.fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }))
      b.ctx.emit('connection/reset')
      expect(b.policy.getSnapshot().accountPermissions).toBe('unknown')
      await vi.waitFor(() => { expect(b.contextCalls()).toHaveLength(2) })
      expect(b.policy.getSnapshot().accountPermissions).toBe('unknown')
      await b.fiber.dispose()
    } finally { b.restore() }
  })

  it('does not turn the advertised fullAccess flag into administrator identity', async () => {
    const b = await bench({ ...baseContext, fullAccess: true, autoReviewEligible: true })
    try {
      expect(b.policy.getSnapshot().accountPermissions).toBe('auto')
      await b.fiber.dispose()
    } finally { b.restore() }
  })
  it('declares only the services it reads', () => {
    expect(inject).toEqual(['slots', 'sessions', 'locale', 'deploymentContext'])
  })

  it('publishes the steward marker while the reserved maintenance space is active', async () => {
    const b = await bench({ ...baseContext,
      scope: { kind: 'project', projectId: 26, projectName: '维护中枢', mode: 'rw', steward: true },
      projects: [{ projectId: 26, name: '维护中枢', path: '/srv/steward', mode: 'rw', kind: 'steward' }],
    })
    try {
      expect(b.policy.getSnapshot().steward).toBe(true)
      await b.fiber.dispose()
    } finally { b.restore() }
  })

  it('registers scope and sharing entries and injects staged visibility into root-session creates', async () => {
    const b = await bench(baseContext)
    try {
      const scopeEntry = b.ctx.slots.entries('sidebar.footer.action')
        .find(entry => entry.component === ScopeControl)!
      expect(scopeEntry.options).toMatchObject({ id: 'collaboration-scope', order: -20 })
      expect(b.ctx.slots.entries('shell.mobile.header.context').map(entry => entry.options.id)).toEqual(['collaboration-computer'])
      const logoutEntry = b.ctx.slots.entries('sidebar.settings.action')
        .find(entry => entry.component === LogoutButton)!
      expect(logoutEntry.options).toMatchObject({ id: 'collaboration-logout', order: 0 })
      expect(b.ctx.slots.entries('sidebar.footer.action').some(entry => entry.component === LogoutButton)).toBe(false)
      const shareEntry = b.ctx.slots.entries('conversation.session.header.actions')
        .find(entry => entry.component === ConversationShareAction)!
      expect(shareEntry.options).toMatchObject({ id: 'collaboration-sharing', order: -20 })
      const share = (shareEntry.inject as unknown as (id: SessionId) => ConversationShareInjected)(
        'child' as SessionId,
      )
      expect(share.hooks.collaboration).toBe(b.scope.hooks.collaboration)
      expect(b.policy.getSnapshot()).toMatchObject({ scope: 'project', projectId: 9, projectName: '支付重构' })

      const independent: SessionCreateOptions = { agentPreset: 'cordis', visibility: 'private' }
      expect(await b.ctx.waterfall('sessions/prepare-create', independent, () => Promise.resolve(independent))).toEqual(independent)
      b.scope.stageVisibility('private')
      const prepared = await b.ctx.waterfall(
        'sessions/prepare-create',
        { workspaceId: 'ws' as never },
        () => Promise.resolve({ workspaceId: 'ws' as never }),
      )
      expect(prepared).toEqual({ workspaceId: 'ws', visibility: 'private' })

      await expect(b.ctx.waterfall(
        'sessions/confirm-blank-reuse',
        { sessionId: 'private-blank' as SessionId, options: prepared },
        () => Promise.resolve(true),
      )).resolves.toBe(true)
      await expect(b.ctx.waterfall(
        'sessions/confirm-blank-reuse',
        { sessionId: 'project-blank' as SessionId, options: prepared },
        () => Promise.resolve(true),
      )).resolves.toBe(false)
      await expect(b.ctx.waterfall(
        'sessions/confirm-blank-reuse',
        { sessionId: 'private-blank' as SessionId, options: prepared },
        () => Promise.resolve(false),
      )).resolves.toBe(false)
      await expect(b.ctx.waterfall(
        'sessions/confirm-blank-reuse',
        { sessionId: 'private-blank' as SessionId, options: {} },
        () => Promise.resolve(true),
      )).resolves.toBe(false)

      await share.load()
      await share.refresh()
      expect(b.fetcher).toHaveBeenCalledWith('/account/api/conversations/child', expect.objectContaining({
        credentials: 'same-origin',
      }))
      await b.fiber.dispose()
      expect(b.policy.getSnapshot().scope).toBe('personal')
      await b.scope.switchScope({ kind: 'personal' })
      await share.setVisibility('private')
    } finally {
      b.restore()
    }
  })

  it('installs the highest-priority read-only composer and blocks creates for ro project members', async () => {
    const b = await bench({
      ...baseContext,
      scope: { kind: 'project', projectId: 9, projectName: '支付重构', mode: 'ro' },
      projects: [{ ...baseContext.projects[0]!, mode: 'ro' }],
    })
    try {
      await vi.waitFor(() => {
        expect(b.ctx.slots.entries('conversation.composer').some(entry => entry.component === ReadOnlyComposer)).toBe(true)
      })
      const entry = b.ctx.slots.entries('conversation.composer')
        .find(candidate => candidate.component === ReadOnlyComposer)!
      expect(entry.options.priority).toBe(100)
      const select = entry.select as (owner: ComposerChainProps) => unknown
      expect(select({ interactions: [], session: undefined })).toBe('project-read-only')
      await expect(b.ctx.waterfall(
        'sessions/prepare-create',
        {} as SessionCreateOptions,
        () => Promise.resolve({} as SessionCreateOptions),
      )).rejects.toThrow('read-only project members cannot create sessions')
      const independent: SessionCreateOptions = { agentPreset: 'cordis', visibility: 'private' }
      await expect(b.ctx.waterfall('sessions/prepare-create', independent, () => Promise.resolve(independent)))
        .rejects.toThrow('read-only project members cannot create sessions')
      b.fetcher.mockResolvedValueOnce(Response.json({ ...baseContext, scope: { kind: 'personal' } }))
      b.ctx.emit('connection/reset')
      await vi.waitFor(() => {
        expect(b.ctx.slots.entries('conversation.composer').some(candidate => candidate.component === ReadOnlyComposer)).toBe(false)
      })
    } finally {
      b.restore()
    }
  })

  it('does not reuse a cached project visibility after a failed refresh', async () => {
    const b = await bench(baseContext)
    try {
      const confirm = () => b.ctx.waterfall('sessions/confirm-blank-reuse', {
        sessionId: 'private-blank' as SessionId, options: { visibility: 'private' },
      }, () => Promise.resolve(true))
      await expect(confirm()).resolves.toBe(true)
      b.fetcher.mockRejectedValueOnce(new Error('offline'))
      await expect(confirm()).resolves.toBe(false)
      await expect(confirm()).resolves.toBe(true)
    } finally { b.restore(); await b.ctx.fiber.dispose() }
  })

  it('checks a project target from a personal pane', async () => {
    const b = await bench({ ...baseContext, scope: { kind: 'personal' } })
    try {
      const options: SessionCreateOptions = { runtimeTarget: { kind: 'project', projectId: 9 }, visibility: 'project' }
      b.fetcher.mockRejectedValueOnce(new Error('offline'))
      await expect(b.ctx.waterfall('sessions/confirm-blank-reuse', {
        sessionId: 'private-blank' as SessionId, options,
      }, () => Promise.resolve(true))).resolves.toBe(false)
    } finally { b.restore(); await b.ctx.fiber.dispose() }
  })

  it('preserves create options in personal scope, refreshes on connection reset, and tears down every entry', async () => {
    const b = await bench({ ...baseContext, scope: { kind: 'personal' } })
    try {
      const prepared = await b.ctx.waterfall(
        'sessions/prepare-create',
        { visibility: 'private' } as SessionCreateOptions,
        () => Promise.resolve({ visibility: 'private' } as SessionCreateOptions),
      )
      expect(prepared).toEqual({ visibility: 'private' })
      await expect(b.ctx.waterfall(
        'sessions/confirm-blank-reuse',
        { sessionId: 'personal-blank' as SessionId, options: prepared },
        () => Promise.resolve(true),
      )).resolves.toBe(true)
      b.ctx.emit('connection/reset')
      await vi.waitFor(() => { expect(b.contextCalls()).toHaveLength(2) })
      await b.fiber.dispose()
      expect(b.ctx.slots.entries('sidebar.footer.action')).toHaveLength(0)
      expect(b.ctx.slots.entries('shell.mobile.header.context')).toHaveLength(0)
      expect(b.ctx.slots.entries('sidebar.settings.action')).toHaveLength(0)
      expect(b.ctx.slots.entries('conversation.session.header.actions')).toHaveLength(0)
      expect(b.ctx.slots.entries('conversation.composer')).toHaveLength(0)
    } finally {
      b.restore()
    }
  })

  it('keeps project read-only policy scoped to its pane while allowing personal creation', async () => {
    const { clientSessionKey } = await import('@deepseek-ai/dsh-client-runtime/client')
    const b = await bench({ ...baseContext, scope: { kind: 'personal' }, projects: [{ ...baseContext.projects[0]!, mode: 'ro' }] })
    try {
      const entry = b.ctx.slots.entries('conversation.composer').find(candidate => candidate.component === ReadOnlyComposer)!
      const select = entry.select as (owner: ComposerChainProps) => unknown
      const owner = (kind: 'personal' | 'project'): ComposerChainProps => ({ interactions: [], session: conversationSnapshot(clientSessionKey(kind === 'personal' ? { kind } : { kind, projectId: 9 }, 'same' as SessionId)) })
      expect(select(owner('personal'))).toBeNull()
      expect(select(owner('project'))).toBe('project-read-only')
      const personal: SessionCreateOptions = { runtimeTarget: { kind: 'personal' } }
      expect(await b.ctx.waterfall('sessions/prepare-create', personal, () => Promise.resolve(personal))).toEqual(personal)
      const project: SessionCreateOptions = { runtimeTarget: { kind: 'project', projectId: 9 } }
      await expect(b.ctx.waterfall('sessions/prepare-create', project, () => Promise.resolve(project))).rejects.toThrow('read-only')
    } finally { b.restore() }
  })
})
