import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { collaborationCapabilities, CollaborationError, type CollaborationAuthority } from '@deepseek-ai/dsh-collaboration'
import type { CordisInspectConnectionId, CordisInspectDelivery, CordisInspectRequestId } from '@deepseek-ai/dsh-cordis-host-runner/types'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { LlmAttemptId } from '@deepseek-ai/dsh-llm/brand'
import {
  TypertLookupFailure,
  type TypertGatewayAuthorizationRequest,
} from '@deepseek-ai/dsh-typert-protocol'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { HostFrame, MuxFrame, RpcRequest, RpcResponse } from '@deepseek-ai/dsh-host-apiproxy/api'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { authorizeTypertRemote, createApiProxy, invokeTypertRemote } from '../src/api-proxy.ts'
import { PromptWatches } from '../src/prompt-watches.ts'

// The Host canonicalizes the project root through realpath, so it must exist
// on every platform; a bare `/tmp` gains a drive letter on Windows and does not.
const PROJECT_ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-collaboration-test-')))
afterAll(() => { rmSync(PROJECT_ROOT, { recursive: true, force: true }) })
const PROJECT_DIR = join(PROJECT_ROOT, 'project')

function request<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId('collaboration-test'), payload }
}

function expectOk<T>(response: RpcResponse<T>): T {
  expect(response.result.ok).toBe(true)
  if (!response.result.ok) throw new Error('unreachable')
  return response.result.value
}

function stubAgent(ctx: Context, session: Session): Agent {
  return { id: session.id, session, status: 'idle', ctx } as Agent
}

function controlledAuthority(): {
  authority: CollaborationAuthority
  firstRead: PromiseWithResolvers<ReadonlySet<SessionId>>
  firstReadStarted: Promise<readonly SessionId[]>
} {
  const firstRead = Promise.withResolvers<ReadonlySet<SessionId>>()
  const started = Promise.withResolvers<readonly SessionId[]>()
  let reads = 0
  return {
    firstRead,
    firstReadStarted: started.promise,
    authority: {
      participant: {
        userId: 7,
        username: 'alice',
        displayName: 'Alice',
        role: 'user',
        scope: { kind: 'project', projectId: 41, projectName: 'Compiler', mode: 'rw' },
      },
      expiresAt: Date.now() + 60_000,
      signal: new AbortController().signal,
      capabilities() { return collaborationCapabilities(this.participant) },
      authorize: sessionId => Promise.resolve({
        sessionId,
        rootSessionId: sessionId,
        mode: 'rw',
        canRead: true,
        canWrite: true,
        canManage: true,
        projectId: 41,
        visibility: 'project',
        creatorUserId: 7,
      }),
      readableSessionIds: (sessionIds) => {
        reads += 1
        if (reads === 1) {
          started.resolve([...sessionIds])
          return firstRead.promise
        }
        return Promise.resolve(new Set(sessionIds))
      },
      claimInteraction: () => Promise.resolve(true),
    },
  }
}

function readOnlyAuthority(): CollaborationAuthority {
  const authority = controlledAuthority().authority
  return {
    ...authority,
    participant: {
      ...authority.participant,
      scope: { kind: 'project', projectId: 41, projectName: 'Compiler', mode: 'ro' },
    },
    authorize: () => Promise.reject(new CollaborationError('forbidden')),
    readableSessionIds: sessionIds => Promise.resolve(new Set(sessionIds)),
  }
}

async function harness(
  authority: CollaborationAuthority,
  workspaceRegistry?: unknown,
  options: {
    cwd?: string
    directoryPicker?: object
    agentPresets?: object
    canOpenPath?: () => boolean
    openPath?: (path: string, signal: AbortSignal) => Promise<void>
  } = {},
): Promise<{
  ctx: Context
  api: ReturnType<typeof createApiProxy>
  withdrawCollaboration: () => void
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(UserQuestionService)
  await ctx.plugin(ApprovalService)
  ctx.provide('workspaceRegistry', (workspaceRegistry ?? {
    list: () => [],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    archiveSnapshot: () => ({ revision: 0, archivedSessionIds: [] }),
  }) as never)
  if (options.directoryPicker !== undefined) {
    ctx.provide('directoryPicker', options.directoryPicker as never)
  }
  if (options.agentPresets !== undefined) {
    ctx.provide('agentPresets', options.agentPresets as never)
  }
  const withdrawCollaboration = ctx.provide('collaboration', {
    capture: () => authority,
    currentCreation: () => undefined,
    withSessionCreation: (_creation: unknown, operation: () => Promise<unknown>) => operation(),
  } as never)
  return {
    ctx,
    withdrawCollaboration,
    api: createApiProxy(ctx, {
      defaultModelSelection: () => ({ provider: 'test', model: 'test-model' }),
      cwd: options.cwd ?? PROJECT_ROOT,
      canOpenPath: options.canOpenPath ?? (() => false),
      ...(options.openPath === undefined ? {} : { openPath: options.openPath }),
    }),
  }
}

function collaborationForbidden(action: 'read' | 'write', sessionId?: SessionId): object {
  return {
    ok: false,
    error: {
      code: 'collaboration-forbidden',
      details: {
        action,
        reason: 'forbidden',
        ...(sessionId === undefined ? {} : { sessionId }),
      },
    },
  }
}

function typertRequest(
  endpoint: string,
  args: Readonly<Record<string, unknown>>,
): TypertGatewayAuthorizationRequest {
  const [namespace, method] = endpoint.split('/') as [string, string]
  return { endpoint, service: namespace, namespace, method, args }
}

async function expectTypertCollaborationFailure(
  operation: Promise<unknown>,
): Promise<TypertLookupFailure> {
  try {
    await operation
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(TypertLookupFailure)
    return error as TypertLookupFailure
  }
  throw new Error('expected Typert collaboration refusal')
}

describe('user terminal Remote admission', () => {
  it('checks the creator before any Session lookup and reuses the revocable grant for retained output', async () => {
    const { ctx } = await harness(readOnlyAuthority())
    const authorizeSession = vi.fn(async () => {})
    ctx.provide('terminalController', { authorizeSession } as never)
    const sessionId = SessionId('unloaded-private-terminal')
    const signal = new AbortController().signal
    for (const method of ['environment', 'shells', 'list', 'create', 'retain', 'follow', 'write', 'resize', 'rename', 'close']) {
      await authorizeTypertRemote(ctx, { ...typertRequest(`terminal/${method}`, { agentId: sessionId }), signal })
    }
    expect(authorizeSession.mock.calls).toEqual(Array.from({ length: 10 }, () => [sessionId, signal]))
    await authorizeTypertRemote(ctx, { ...typertRequest('terminal/follow', { agentId: sessionId }), phase: 'stream-item' })
    expect(authorizeSession).toHaveBeenCalledTimes(10)
    authorizeSession.mockRejectedValueOnce(new Error('Terminal qualification revoked'))
    await expect(authorizeTypertRemote(ctx, typertRequest('terminal/create', { sessionId }))).rejects.toThrow('Terminal qualification revoked')
    expect(ctx.agents.get(sessionId)).toBeUndefined()
  })

  it.each(['agentTerminals', 'agentOutput', 'agentInput', 'handBack'])(
    'checks terminal access before resolving an Agent for %s and denies revoked creators',
    async (method) => {
      const { ctx } = await harness(readOnlyAuthority())
      const authorizeSession = vi.fn(async () => {})
      ctx.provide('terminalController', { authorizeSession } as never)
      const agentId = SessionId('unloaded-agent-terminal')
      const signal = new AbortController().signal
      const request = { ...typertRequest(`terminal/${method}`, { agentId }), signal }
      await authorizeTypertRemote(ctx, request)
      expect(authorizeSession).toHaveBeenCalledWith(agentId, signal)
      authorizeSession.mockRejectedValueOnce(new Error('Terminal qualification revoked'))
      await expect(authorizeTypertRemote(ctx, request)).rejects.toThrow('Terminal qualification revoked')
      expect(ctx.agents.get(agentId)).toBeUndefined()
    },
  )

  it('refuses missing admission and unknown terminal endpoints', async () => {
    const { ctx } = await harness(readOnlyAuthority())
    await expect(authorizeTypertRemote(ctx, typertRequest('terminal/create', { agentId: 'private' }))).rejects.toThrow('authorization is unavailable')
    const authorizeSession = vi.fn(async () => {})
    ctx.provide('terminalController', { authorizeSession } as never)
    await expect(authorizeTypertRemote(ctx, typertRequest('terminal/create', {}))).rejects.toThrow('authorization is unavailable')
    await expectTypertCollaborationFailure(authorizeTypertRemote(ctx, { ...typertRequest('terminal/unknown', { agentId: 'private' }), phase: 'stream-item' }))
    expect(authorizeSession).not.toHaveBeenCalled()
  })
})

describe('project collaboration Typert Remote ACL', () => {
  it.each(['memory/list', 'memory/save', 'goals/edit'])('refuses managed %s while collaboration is unavailable', async (endpoint) => {
    const { ctx, withdrawCollaboration } = await harness(readOnlyAuthority())
    try {
      ctx.provide('collaborationRequired', true)
      withdrawCollaboration()
      const failure = await expectTypertCollaborationFailure(authorizeTypertRemote(
        ctx, typertRequest(endpoint, { agentId: SessionId('private-session') }),
      ))
      expect(failure.failure).toMatchObject({
        code: 'collaboration-forbidden', details: { reason: 'gateway-unavailable' },
      })
    } finally { await ctx.fiber.dispose() }
  })

  it('does not invoke an unfiltered schedule catalog after collaboration withdrawal', async () => {
    const { ctx, withdrawCollaboration } = await harness(readOnlyAuthority())
    try {
      ctx.provide('collaborationRequired', true)
      withdrawCollaboration()
      const next = vi.fn(async () => [{ sessionId: 'private-session' }])
      const failure = await expectTypertCollaborationFailure(invokeTypertRemote(ctx, typertRequest('schedule/catalog', {}), next))
      expect(failure.failure).toMatchObject({ code: 'collaboration-forbidden', details: { reason: 'gateway-unavailable' } })
      expect(next).not.toHaveBeenCalled()
    } finally { await ctx.fiber.dispose() }
  })

  it('refuses raw workspace reads while a managed collaboration provider is unavailable', async () => {
    const { ctx, api, withdrawCollaboration } = await harness(readOnlyAuthority())
    try {
      ctx.provide('collaborationRequired', true)
      withdrawCollaboration()
      expect((await api.workspace.list(request({}))).result).toMatchObject({
        ok: false, error: { code: 'collaboration-forbidden', details: { reason: 'gateway-unavailable' } },
      })
    } finally { await ctx.fiber.dispose() }
  })

  it('authorizes every current session-scoped Remote with its declared action', async () => {
    const authority = controlledAuthority().authority
    const authorize = vi.fn(authority.authorize.bind(authority))
    authority.authorize = authorize
    const { ctx } = await harness(authority)
    const sessionId = SessionId('remote-session')
    const cases: Array<{
      endpoint: string
      action: 'read' | 'write' | 'approve'
      args: Readonly<Record<string, unknown>>
    }> = [
      { endpoint: 'commands/list', action: 'read', args: { agentId: sessionId } },
      { endpoint: 'commands/execute', action: 'write', args: { agentId: sessionId, line: '/permission danger-full-access', images: [] } },
      { endpoint: 'fileReferences/list', action: 'read', args: { agentId: sessionId, query: '' } },
      { endpoint: 'sessionReferenceResolver/candidates', action: 'read', args: { agentId: sessionId, query: '' } },
      ...['create', 'edit', 'pause', 'resume', 'complete', 'clear'].map(method => ({
        endpoint: `goals/${method}`,
        action: 'write' as const,
        args: { agentId: sessionId },
      })),
      { endpoint: 'agentPresets/select', action: 'write', args: { agentId: sessionId } },
      { endpoint: 'dynamicCordisRunner/runHostHalf', action: 'approve', args: { agentId: sessionId } },
      { endpoint: 'dynamicCordisRunner/getClientCode', action: 'read', args: { agentId: sessionId } },
      { endpoint: 'dynamicCordisRunner/settleUserRun', action: 'write', args: { agentId: sessionId } },
      { endpoint: 'dynamicCordisRunner/stopFromPanel', action: 'write', args: { agentId: sessionId } },
      { endpoint: 'dynamicCordisRunner/undefineFromPanel', action: 'write', args: { agentId: sessionId } },
      { endpoint: 'dynamicCordisRunner/reportRenderFailure', action: 'write', args: { agentId: sessionId } },
      { endpoint: 'dynamicCordisRunner/reportClientGuardFailure', action: 'write', args: { agentId: sessionId } },
    ]

    for (const entry of cases) {
      await authorizeTypertRemote(ctx, typertRequest(entry.endpoint, entry.args))
    }

    expect(authorize.mock.calls).toEqual(cases.map(entry => [sessionId, entry.action]))
  })

  it('separates Session lenses from personal code-host access, approvals and direct checkout writes', async () => {
    const base = controlledAuthority().authority
    const { ctx } = await harness({
      ...base,
      participant: {
        ...base.participant,
        scope: { kind: 'project', projectId: 41, projectName: 'Compiler', mode: 'rw', canManage: true },
      },
    })
    for (const method of ['writeConfirmations', 'answerWrite', 'localWrite', 'reviewLists', 'reviewMerge', 'providerHosts']) {
      const failure = await expectTypertCollaborationFailure(authorizeTypertRemote(
        ctx, typertRequest(`forgePanel/${method}`, { sessionId: SessionId('project-session') }),
      ))
      expect(failure.failure).toMatchObject({ code: 'collaboration-forbidden' })
    }
    await authorizeTypertRemote(ctx, typertRequest('forgePanel/extensions', {}))
  })

  it('returns the collaboration error branch for a denied session Remote', async () => {
    const { ctx } = await harness(readOnlyAuthority())
    const sessionId = SessionId('read-only-session')

    const failure = await expectTypertCollaborationFailure(authorizeTypertRemote(
      ctx,
      typertRequest('goals/edit', { agentId: sessionId }),
    ))

    expect(failure.failure).toMatchObject({
      code: 'collaboration-forbidden',
      details: { action: 'write', reason: 'forbidden', sessionId },
    })
  })

  it('allows read-only members to discover session UI data but not execute commands', async () => {
    const base = controlledAuthority().authority
    const authority: CollaborationAuthority = {
      ...base,
      participant: {
        ...base.participant,
        scope: { kind: 'project', projectId: 41, projectName: 'Compiler', mode: 'ro' },
      },
      authorize: (sessionId, action) => action === 'read'
        ? Promise.resolve({
          sessionId,
          rootSessionId: sessionId,
          mode: 'ro',
          canRead: true,
          canWrite: false,
          canManage: false,
          projectId: 41,
          visibility: 'project',
          creatorUserId: 7,
        })
        : Promise.reject(new CollaborationError('forbidden')),
    }
    const { ctx } = await harness(authority)
    const sessionId = SessionId('read-only-session')

    for (const method of ['worktreeBases', 'changesLens', 'revisit']) {
      await authorizeTypertRemote(ctx, typertRequest(`forgePanel/${method}`, { sessionId }))
      await expectTypertCollaborationFailure(authorizeTypertRemote(ctx, typertRequest(`forgePanel/${method}`, {})))
    }
    await expectTypertCollaborationFailure(authorizeTypertRemote(ctx, typertRequest('forgePanel/setAutoMerge', { sessionId })))

    for (const endpoint of ['commands/list', 'fileReferences/list', 'sessionReferenceResolver/candidates']) {
      await expect(authorizeTypertRemote(
        ctx,
        typertRequest(endpoint, { agentId: sessionId }),
      )).resolves.toBeUndefined()
    }

    const failure = await expectTypertCollaborationFailure(authorizeTypertRemote(
      ctx,
      typertRequest('commands/execute', { agentId: sessionId, line: '/permission danger-full-access', images: [] }),
    ))
    expect(failure.failure).toMatchObject({
      code: 'collaboration-forbidden',
      details: { action: 'write', reason: 'forbidden', sessionId },
    })
  })

  it('denies unclassified Remotes in project scope', async () => {
    const { ctx } = await harness(controlledAuthority().authority)

    const failure = await expectTypertCollaborationFailure(authorizeTypertRemote(
      ctx,
      typertRequest('unclassified/processWide', {}),
    ))

    expect(failure.failure).toMatchObject({
      code: 'collaboration-forbidden',
      details: { action: 'manage', reason: 'forbidden' },
    })
  })

  it('admits process-wide read Remotes in project scope', async () => {
    const { ctx } = await harness(controlledAuthority().authority)

    await expect(authorizeTypertRemote(
      ctx,
      typertRequest('pluginInventory/list', {}),
    )).resolves.toBeUndefined()
    await expect(authorizeTypertRemote(
      ctx,
      typertRequest('dynamicCordisRunner/inventory', {}),
    )).resolves.toBeUndefined()
  })

  it('admits process-wide read Remotes for a read-only project member', async () => {
    const { ctx } = await harness(readOnlyAuthority())

    await expect(authorizeTypertRemote(
      ctx,
      typertRequest('pluginInventory/list', {}),
    )).resolves.toBeUndefined()
  })

  it('admits registry-authorized Remotes in project scope', async () => {
    const { ctx } = await harness(controlledAuthority().authority)

    await expect(authorizeTypertRemote(
      ctx,
      typertRequest('dynamicCordisRunner/resolveRequestRun', { requestId: 'test', resolution: { ok: false, reason: 'rejected' } }),
    )).resolves.toBeUndefined()
    await expect(authorizeTypertRemote(
      ctx,
      typertRequest('dynamicCordisRunner/invoke', { pluginId: 'test', pluginRunId: 'r', method: 'x', args: null }),
    )).resolves.toBeUndefined()
    await expect(authorizeTypertRemote(
      ctx,
      typertRequest('agentPresets/list', {}),
    )).resolves.toBeUndefined()
    await expect(authorizeTypertRemote(
      ctx,
      typertRequest('pluginManager/catalog', {}),
    )).resolves.toBeUndefined()
    await expect(authorizeTypertRemote(
      ctx,
      typertRequest('dynamicCordisRunner/syncInspectManifest', { providers: [] }),
    )).resolves.toBeUndefined()
  })

  it('delegates catalog authority for read-only project members to plugin management', async () => {
    const { ctx } = await harness(readOnlyAuthority())
    await expect(authorizeTypertRemote(ctx, typertRequest('pluginManager/catalog', {}))).resolves.toBeUndefined()
  })

  it('applies Session write ACL to inspect-query resolution', async () => {
    const sessionId = SessionId('inspect-query-session')
    const { ctx } = await harness(controlledAuthority().authority)

    await expect(authorizeTypertRemote(
      ctx,
      typertRequest('dynamicCordisRunner/resolveInspectQuery', { agentId: sessionId, requestId: 'inspect-1', resolution: { ok: true, data: null } }),
    )).resolves.toBeUndefined()

    const denied = await expectTypertCollaborationFailure(authorizeTypertRemote(
      (await harness(readOnlyAuthority())).ctx,
      typertRequest('dynamicCordisRunner/resolveInspectQuery', { agentId: sessionId, requestId: 'inspect-1', resolution: { ok: true, data: null } }),
    ))
    expect(denied.failure).toMatchObject({
      code: 'collaboration-forbidden',
      details: { action: 'write', sessionId },
    })
  })

  it('does not apply project policy to a personal principal', async () => {
    const projectAuthority = controlledAuthority().authority
    const authority: CollaborationAuthority = {
      ...projectAuthority,
      participant: {
        ...projectAuthority.participant,
        scope: { kind: 'personal' },
      },
      authorize: () => Promise.reject(new Error('personal request must not authorize a project session')),
    }
    const { ctx } = await harness(authority)

    await expect(authorizeTypertRemote(
      ctx,
      typertRequest('pluginInventory/list', {}),
    )).resolves.toBeUndefined()
  })
})

describe('project collaboration streams', () => {
  it('opens a new mux with the attempt prefix produced while no browser was connected', async () => {
    const authority = controlledAuthority().authority
    authority.readableSessionIds = ids => Promise.resolve(new Set(ids))
    const { ctx, api } = await harness(authority)
    const session = ctx.sessions.create(SessionId('assistant-baseline-after-disconnect'))
    const agent = stubAgent(ctx, session)
    const turn = session.append('turn/start', { turn: 1 })
    const attemptId = LlmAttemptId('held-attempt')
    ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', revision: 1, attemptId, turn: 1, step: 0 } })
    ctx.emit('agent/assistant-stream', { agent, frame: {
      type: 'chunk', revision: 2, attemptId, index: 0, time: 1,
      chunk: { type: 'text-delta', index: 0, text: 'first part' },
    } })
    const title = session.append('session/title', {
      title: 'A title generated during the disconnect',
      messageSeqs: [],
      source: { kind: 'fallback' },
    })

    const abort = new AbortController()
    const stream = api.events.mux(request({}), abort.signal)[Symbol.asyncIterator]()
    try {
      expect(await stream.next()).toMatchObject({
        value: { payload: { type: 'session/event', sessionId: session.id, event: turn } },
      })
      const opening = await stream.next()
      expect(opening).toMatchObject({ value: { payload: { type: 'session/subscribed', sessionId: session.id, lastSeq: title.seq,
        assistantStream: { revision: 2, activeAttempt: { attemptId, nextIndex: 1 } } } } })
      expect(await stream.next()).toMatchObject({
        value: { payload: { type: 'session/event', sessionId: session.id, event: title } },
      })
      ctx.emit('agent/assistant-stream', { agent, frame: {
        type: 'chunk', revision: 3, attemptId, index: 1, time: 2,
        chunk: { type: 'text-delta', index: 0, text: 'next part' },
      } })
      const received = await stream.next()
      expect(received).toMatchObject({ value: { payload: { type: 'session/assistant-stream', sessionId: session.id,
        frame: { type: 'chunk', index: 1, revision: 3 } } } })
      ctx.emit('agent/assistant-stream', { agent, frame: {
        type: 'chunk', revision: 4, attemptId, index: 2, time: 3,
        chunk: { type: 'text-delta', index: 0, text: 'last part' },
      } })
      const final = await stream.next()
      expect(final).toMatchObject({ value: { payload: { type: 'session/assistant-stream', sessionId: session.id,
        frame: { type: 'chunk', index: 2, revision: 4 } } } })
      if (received.done || final.done) throw new Error('Expected two assistant stream frames')
      expect(final.value.rpcId).not.toBe(received.value.rpcId)
      expect(final.value.rpcId.slice(0, 24)).toBe(received.value.rpcId.slice(0, 24))
    } finally {
      abort.abort()
      await stream.return?.()
    }
  })

  it('binds Cordis inspect publication and cleanup to each authenticated Host stream', async () => {
    const firstAuthority = controlledAuthority().authority
    firstAuthority.readableSessionIds = ids => Promise.resolve(new Set(ids))
    const secondAuthority = { ...firstAuthority, participant: { ...firstAuthority.participant, userId: 8 } }
    const { ctx, api, withdrawCollaboration } = await harness(firstAuthority)
    withdrawCollaboration()
    let authority = firstAuthority
    ctx.provide('collaboration', { capture: () => authority } as never)
    const pages = new Map<number, { send(delivery: CordisInspectDelivery): void; close: () => void }>()
    ctx.provide('cordisInspectStreams', {
      openClient(userId, send) {
        const close = vi.fn()
        pages.set(userId, { send, close })
        return { id: `page-${String(userId)}` as CordisInspectConnectionId, close }
      },
    })
    const stopFirst = new AbortController(), stopSecond = new AbortController()
    const first = api.events.host(request({}), stopFirst.signal)[Symbol.asyncIterator]()
    authority = secondAuthority
    const second = api.events.host(request({}), stopSecond.signal)[Symbol.asyncIterator]()
    try {
      await expect(first.next()).resolves.toMatchObject({ value: { payload: { type: 'host/remote-event',
        event: '@deepseek-ai/cordis/inspect-connection', args: [{ connectionId: 'page-7' }] } } })
      await expect(second.next()).resolves.toMatchObject({ value: { payload: { type: 'host/remote-event',
        event: '@deepseek-ai/cordis/inspect-connection', args: [{ connectionId: 'page-8' }] } } })
      const inspect = { requestId: 'inspect-context' as CordisInspectRequestId, provider: 'UI', method: 'list', agentId: SessionId('test-session') }
      const pending = new AbortController()
      pages.get(7)!.send({ type: 'query', request: inspect, signal: pending.signal })
      await expect(first.next()).resolves.toMatchObject({ value: { payload: { type: 'host/remote-event',
        event: '@deepseek-ai/cordis/inspect-query', args: [inspect] } } })
      pages.get(8)!.send({ type: 'resolved', result: { requestId: inspect.requestId } })
      await expect(second.next()).resolves.toMatchObject({ value: { payload: { type: 'host/remote-event',
        event: '@deepseek-ai/cordis/inspect-query-resolved' } } })
      stopFirst.abort()
      expect(pages.get(7)?.close).toHaveBeenCalled()
      expect(pages.get(8)?.close).not.toHaveBeenCalled()
    } finally {
      stopFirst.abort()
      stopSecond.abort()
      await Promise.allSettled([first.return?.(), second.return?.()])
      await ctx.fiber.dispose()
    }
  })

  it.each(['mux', 'host'] as const)('rechecks an already visible Session for each %s publication', async (kind) => {
    const secretId = SessionId('later-revoked')
    const witnessId = SessionId('still-readable')
    const allowed = new Set([secretId, witnessId])
    const authority = controlledAuthority().authority
    authority.readableSessionIds = ids => Promise.resolve(new Set(ids.filter(id => allowed.has(id))))
    const { ctx, api } = await harness(authority)
    const secret = ctx.sessions.create(secretId)
    const witness = ctx.sessions.create(witnessId)
    const abort = new AbortController()
    const firstSecret = Promise.withResolvers<true>()
    const nextWitness = Promise.withResolvers<true>()
    const afterRevocation: Array<MuxFrame | HostFrame> = []
    let revoked = false
    const stream = kind === 'mux' ? api.events.mux(request({}), abort.signal) : api.events.host(request({}), abort.signal)
    const consuming = (async () => {
      for await (const envelope of stream) {
        const value = envelope.payload
        if (!('sessionId' in value)) continue
        if (revoked) afterRevocation.push(value)
        if (!revoked && value.sessionId === secretId) firstSecret.resolve(true)
        if (revoked && value.sessionId === witnessId) nextWitness.resolve(true)
      }
    })()
    const publish = (session: Session, turn: number): void => {
      if (kind === 'mux') session.append('turn/start', { turn })
      else ctx.emit('agent/status', { agent: stubAgent(ctx, session), status: 'running' })
    }
    try {
      publish(secret, 1)
      await firstSecret.promise
      allowed.delete(secretId)
      revoked = true
      publish(secret, 2)
      publish(witness, 1)
      await nextWitness.promise
      expect(afterRevocation.some(value => 'sessionId' in value && value.sessionId === secretId)).toBe(false)
      expect(afterRevocation.some(value => 'sessionId' in value && value.sessionId === witnessId)).toBe(true)
    } finally {
      abort.abort()
      await consuming
    }
  })

  it('rechecks the queued mux baseline after its initial authorization read', async () => {
    const controlled = controlledAuthority()
    const secretId = SessionId('revoked-before-baseline-publish')
    const witnessId = SessionId('baseline-witness')
    let reads = 0
    controlled.authority.readableSessionIds = (ids) => {
      reads++
      if (reads === 1) return controlled.firstRead.promise
      return Promise.resolve(new Set(ids.filter(id => id === witnessId)))
    }
    const { ctx, api } = await harness(controlled.authority)
    ctx.sessions.create(secretId)
    ctx.sessions.create(witnessId)
    const abort = new AbortController()
    const stream = api.events.mux(request({}), abort.signal)[Symbol.asyncIterator]()
    try {
      controlled.firstRead.resolve(new Set([secretId, witnessId]))
      const first = await stream.next()
      expect(first).toMatchObject({ done: false, value: { payload: { type: 'session/subscribed', sessionId: witnessId } } })
    } finally {
      abort.abort()
      await stream.return?.()
    }
  })

  it('streams a constructor-silent append before its subscription baseline', async () => {
    const authority = controlledAuthority().authority
    authority.readableSessionIds = sessionIds => Promise.resolve(new Set(sessionIds))
    const { ctx, api } = await harness(authority)
    const abort = new AbortController()
    const stream = api.events.mux(request({}), abort.signal)[Symbol.asyncIterator]()
    try {
      // A restored seed lacking the resume marker appends `session/end-seed`
      // inside the Session constructor — before the store entry exists, so no
      // session/event observer sees it. The baseline publish must stream that
      // durable event first; otherwise a client window ending at the seed tail
      // reads lastSeq past its tail and repulls the same history page.
      const sessionId = SessionId('silent-resume-marker')
      ctx.sessions.create(sessionId, {
        seed: [{
          type: 'user/message', seq: SessionSeq(0), time: 2000,
          data: createUserMessage({ content: [{ type: 'text', text: 'stored' }], source: { kind: 'user' } }),
          surfaceOp: 'append',
        } satisfies SessionEvent],
        meta: { cwd: PROJECT_ROOT, createdAt: 1000 },
      })
      const frames: MuxFrame[] = []
      while (frames.length < 2) {
        const next = await stream.next()
        expect(next.done).toBe(false)
        if (next.done) break
        const payload = next.value.payload
        if ('sessionId' in payload && payload.sessionId === sessionId) frames.push(payload)
      }
      const [live, baseline] = frames
      expect(live).toMatchObject({ type: 'session/event', sessionId, event: { type: 'session/end-seed', seq: 1 } })
      expect(baseline).toMatchObject({ type: 'session/subscribed', sessionId, lastSeq: 1 })
    } finally {
      abort.abort()
      await stream.return?.()
    }
  })

  it('captures a Host increment after open even when the first pull is delayed', async () => {
    const authority = controlledAuthority().authority
    authority.readableSessionIds = sessionIds => Promise.resolve(new Set(sessionIds))
    const { ctx, api } = await harness(authority)
    const abort = new AbortController()
    const stream = api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()

    const session = ctx.sessions.create(SessionId('opened-before-pull'))
    const first = await stream.next()

    expect(first).toMatchObject({
      done: false,
      value: {
        payload: {
          type: 'host/session-added',
          sessionId: session.id,
        },
      },
    })
    abort.abort()
    await stream.return?.()
  })

  it('filters external Workspaces and private Session ids from Host increments', async () => {
    const visibleId = SessionId('visible-workspace-session')
    const privateId = SessionId('private-workspace-session')
    const authority = controlledAuthority().authority
    const readableSessionIds = vi.fn((sessionIds: readonly SessionId[]) => Promise.resolve(new Set(
      sessionIds.filter(sessionId => sessionId === visibleId),
    )))
    authority.readableSessionIds = readableSessionIds
    const visibleWorkspace = {
      id: 'workspace-visible',
      path: PROJECT_DIR,
      title: 'Project',
      sessionIds: [visibleId, privateId],
      createdAt: '2026-08-15T00:00:00.000Z',
      updatedAt: '2026-08-15T00:00:00.000Z',
    }
    const externalWorkspace = {
      id: 'workspace-external',
      path: '/outside-project',
      title: 'External',
      sessionIds: [visibleId],
      createdAt: '2026-08-15T00:00:00.000Z',
      updatedAt: '2026-08-15T00:00:00.000Z',
    }
    const workspaces = new Map([
      [visibleWorkspace.id, visibleWorkspace],
      [externalWorkspace.id, externalWorkspace],
    ])
    const { ctx, api } = await harness(authority, {
      list: () => [...workspaces.values()],
      get: (id: string) => workspaces.get(id),
      archivedSessionIds: [],
      pinnedSessionIds: [],
      archiveSnapshot: () => ({ revision: 0, archivedSessionIds: [] }),
    })
    ctx.sessions.create(visibleId)
    ctx.sessions.create(privateId)
    const abort = new AbortController()
    const stream = api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const changed = stream.next()
    await vi.waitFor(() => { expect(readableSessionIds).toHaveBeenCalled() })

    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: 'workspaces',
      operation: 'put',
      key: externalWorkspace.id,
      value: { ...externalWorkspace, title: 'External changed' },
    })
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: '',
      operation: 'put',
      key: '',
      value: {
        initialized: true,
        workspaceIds: [externalWorkspace.id, visibleWorkspace.id],
        archivedSessionIds: [],
      },
    })
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: 'workspaces',
      operation: 'put',
      key: visibleWorkspace.id,
      value: { ...visibleWorkspace, title: 'Visible changed' },
    })

    let changedFrame = await changed
    while (changedFrame.done === false && changedFrame.value.payload.type !== 'host/workspace-changed') {
      changedFrame = await stream.next()
    }
    expect(changedFrame).toMatchObject({
      done: false,
      value: {
        payload: {
          type: 'host/workspace-changed',
          workspace: {
            workspaceId: visibleWorkspace.id,
            title: 'Visible changed',
            sessionIds: [visibleId],
          },
        },
      },
    })

    const archived = stream.next()
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: '',
      operation: 'put',
      key: '',
      value: {
        initialized: true,
        workspaceIds: [visibleWorkspace.id],
        archivedSessionIds: [privateId, visibleId],
      },
    })
    let archivedFrame = await archived
    while (archivedFrame.done === false && archivedFrame.value.payload.type !== 'host/archived-sessions-changed') {
      archivedFrame = await stream.next()
    }
    expect(archivedFrame).toMatchObject({
      done: false,
      value: {
        payload: {
          type: 'host/archived-sessions-changed',
          archivedSessionIds: [visibleId],
        },
      },
    })

    // The pin snapshot carries the same read filtering.
    const pinned = stream.next()
    ctx.emit('domain/changed', {
      domain: 'workspace',
      table: '',
      operation: 'put',
      key: '',
      value: {
        initialized: true,
        workspaceIds: [visibleWorkspace.id],
        archivedSessionIds: [privateId, visibleId],
        pinnedSessionIds: [privateId, visibleId],
      },
    })
    let pinnedFrame = await pinned
    while (pinnedFrame.done === false && pinnedFrame.value.payload.type !== 'host/pinned-sessions-changed') {
      pinnedFrame = await stream.next()
    }
    expect(pinnedFrame).toMatchObject({
      done: false,
      value: {
        payload: {
          type: 'host/pinned-sessions-changed',
          pinnedSessionIds: [visibleId],
        },
      },
    })
    abort.abort()
    await stream.return?.()
  })

  it('delivers mux events committed while the initial ACL batch is pending', async () => {
    const controlled = controlledAuthority()
    const { ctx, api } = await harness(controlled.authority)
    const session = ctx.sessions.create(SessionId('initial'))
    const abort = new AbortController()
    const frames: MuxFrame[] = []
    const consuming = (async () => {
      for await (const envelope of api.events.mux(request({}), abort.signal)) {
        frames.push(envelope.payload)
      }
    })()

    expect(await controlled.firstReadStarted).toEqual([session.id])
    session.append('turn/start', { turn: 1 })
    controlled.firstRead.resolve(new Set([session.id]))

    try {
      await vi.waitFor(() => {
        expect(frames.some(frame => frame.type === 'session/event'
          && frame.sessionId === session.id
          && frame.event.type === 'turn/start')).toBe(true)
      })
    } finally {
      abort.abort()
      await consuming
    }
  })

  it.each(['items', 'bytes'])('bounds host notifications by %s during the initial ACL read', async (limit) => {
    const controlled = controlledAuthority()
    const { ctx, api } = await harness(controlled.authority)
    const session = ctx.sessions.create(SessionId('host-initial'))
    const agent = stubAgent(ctx, session)
    const abort = new AbortController()
    const stream = api.events.host(request({}), abort.signal)[Symbol.asyncIterator]()
    const first = stream.next()
    expect(await controlled.firstReadStarted).toEqual([session.id])
    try {
      if (limit === 'items') {
        for (let i = 0; i < 1025; i++) ctx.emit('agent/status', { agent, status: 'running' })
      } else {
        const error = new Error('界'.repeat(1_500_000))
        for (let i = 0; i < 2; i++) ctx.emit('agent/error', { agent, turn: 1, step: i, error })
      }
      controlled.firstRead.resolve(new Set([session.id]))
      await expect(first).resolves.toMatchObject({
        value: { payload: { type: 'stream/error', error: { message: 'event stream admission queue limit exceeded' } } },
      })
      expect((await stream.next()).done).toBe(true)
    } finally {
      abort.abort()
      await stream.return?.()
    }
  })

  it('delivers host additions created while the initial ACL batch is pending', async () => {
    const controlled = controlledAuthority()
    const { ctx, api } = await harness(controlled.authority)
    const initial = ctx.sessions.create(SessionId('initial'))
    const abort = new AbortController()
    const frames: HostFrame[] = []
    const consuming = (async () => {
      for await (const envelope of api.events.host(request({}), abort.signal)) {
        frames.push(envelope.payload)
      }
    })()

    expect(await controlled.firstReadStarted).toEqual([initial.id])
    const added = ctx.sessions.create(SessionId('added-during-authorization'))
    controlled.firstRead.resolve(new Set([initial.id]))

    try {
      await vi.waitFor(() => {
        expect(frames).toContainEqual(expect.objectContaining({
          type: 'host/session-added',
          sessionId: added.id,
        }))
      })
    } finally {
      abort.abort()
      await consuming
    }
  })

  it('preserves approval transitions while the initial ACL batch is pending', async () => {
    const controlled = controlledAuthority()
    const { ctx, api } = await harness(controlled.authority)
    const session = ctx.sessions.create(SessionId('approval-session'))
    session.append('turn/start', { turn: 1 })
    const agent = stubAgent(ctx, session)
    const firstAbort = new AbortController()
    const firstFrames: MuxFrame[] = []
    const firstConsumer = (async () => {
      for await (const envelope of api.events.mux(request({}), firstAbort.signal)) {
        firstFrames.push(envelope.payload)
      }
    })()

    expect(await controlled.firstReadStarted).toEqual([session.id])
    const witnessAbort = new AbortController()
    const witnessFrames: MuxFrame[] = []
    const witnessConsumer = (async () => {
      for await (const envelope of api.events.mux(request({}), witnessAbort.signal)) {
        witnessFrames.push(envelope.payload)
      }
    })()
    const cancel = new AbortController()
    const outcome = ctx.approval.request({ agent, toolName: 'bash', signal: cancel.signal })
    await vi.waitFor(() => {
      expect(witnessFrames.some(frame => frame.type === 'approval/requested')).toBe(true)
    })
    cancel.abort()
    await expect(outcome).resolves.toBe('cancelled')
    await vi.waitFor(() => {
      expect(witnessFrames.some(frame => frame.type === 'approval/resolved')).toBe(true)
    })
    controlled.firstRead.resolve(new Set([session.id]))

    try {
      await vi.waitFor(() => {
        expect(firstFrames.filter(frame => frame.type === 'approval/requested')).toHaveLength(1)
        expect(firstFrames.filter(frame => frame.type === 'approval/resolved')).toHaveLength(1)
      })
      expect(firstFrames.findIndex(frame => frame.type === 'approval/requested'))
        .toBeLessThan(firstFrames.findIndex(frame => frame.type === 'approval/resolved'))
    } finally {
      firstAbort.abort()
      witnessAbort.abort()
      await Promise.all([firstConsumer, witnessConsumer])
    }
  })

  it('settles a project approval once after reconnecting and retrying a lost acknowledgment', async () => {
    const authority = controlledAuthority().authority
    authority.readableSessionIds = ids => Promise.resolve(new Set(ids))
    const claim = vi.fn<CollaborationAuthority['claimInteraction']>()
      .mockRejectedValueOnce(new Error('reply lost after commit'))
      .mockResolvedValueOnce(true)
    authority.claimInteraction = claim
    const { ctx, api } = await harness(authority)
    const session = ctx.sessions.create(SessionId('retry-approval'))
    session.append('turn/start', { turn: 1 })
    const cancel = new AbortController()
    const result = ctx.approval.request({ agent: stubAgent(ctx, session), toolName: 'bash', signal: cancel.signal })
    const answer = async () => {
      const stream = new AbortController()
      try {
        for await (const { rpcId, payload } of api.events.mux(request({}), stream.signal)) {
          if (payload.type !== 'approval/requested') continue
          const reply = { sessionId: session.id, approvalId: payload.approvalId, outcome: 'rejected' }
          return await api.respond({ type: 'client-response', rpcId, result: { ok: true, value: reply } })
        }
        throw new Error('Missing pending approval')
      } finally { stream.abort() }
    }
    try {
      expect(await answer()).toEqual({ accepted: false, reason: 'bad-response' })
      expect(await answer()).toEqual({ accepted: true })
      expect(await result).toBe('rejected')
      expect(claim).toHaveBeenCalledTimes(2)
      expect(claim.mock.calls[1]).toEqual(claim.mock.calls[0])
    } finally {
      cancel.abort()
      await ctx.fiber.dispose()
    }
  })

  it.each(['revoked', 'different account'])('withholds task progress when authorization changes during a wait (%s)', async (mode) => {
    const { authority } = controlledAuthority()
    const { ctx, api } = await harness(authority)
    const sessionId = ctx.sessions.create(SessionId('watched-task')).id
    const requestId = RpcId('thread-message-NEW_TASK-' + 'a'.repeat(64))
    const watch = { timeoutMs: 1000 }
    const wait = vi.spyOn(PromptWatches.prototype, 'wait').mockImplementationOnce(async () => {
      if (mode === 'revoked') authority.authorize = () => Promise.reject(new CollaborationError('forbidden'))
      else Object.assign(authority.participant, { userId: 8 })
      return { status: 'approval' as const, cursor: '1-approval' }
    })
    try {
      const { result } = await api.sessions.promptStatus(request({ sessionId, requestId, watch }))
      expect(wait.mock.calls[0]?.[4]).toBe(7)
      expect(result).toMatchObject(mode === 'revoked'
        ? collaborationForbidden('read', sessionId)
        : { ok: false, error: { code: 'prompt-durability-unavailable' } })
    } finally {
      wait.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it('routes verification prompts to their operator on replay and rejects a different signed responder', async () => {
    const authority = controlledAuthority().authority
    authority.readableSessionIds = ids => Promise.resolve(new Set(ids))
    const claim = vi.fn<CollaborationAuthority['claimInteraction']>().mockResolvedValue(true)
    authority.claimInteraction = claim
    const { ctx, api } = await harness(authority)
    const session = ctx.sessions.create(SessionId('private-approval'))
    session.append('turn/start', { turn: 1 })
    const cancel = new AbortController()
    const agent = stubAgent(ctx, session)
    const ask = (userId: number) => ctx.approval.request({
      toolName: 'verify_on_host', agent, interactiveOnly: true, signal: cancel.signal, userId, reason: 'operator-' + String(userId),
    })
    const other = ask(8)
    const own = ask(7)
    const stream = new AbortController()
    try {
      for await (const { rpcId, payload } of api.events.mux(request({}), stream.signal)) {
        if (payload.type !== 'approval/requested') continue
        expect(payload.reason).toBe('operator-7')
        const value = { sessionId: session.id, approvalId: payload.approvalId, outcome: 'allowed-once' }
        const reply = () => api.respond({ type: 'client-response', rpcId, result: { ok: true, value } })
        Object.assign(authority.participant, { userId: 8 })
        expect(await reply()).toEqual({ accepted: false, reason: 'bad-response' })
        expect(claim).not.toHaveBeenCalled()
        Object.assign(authority.participant, { userId: 7 })
        expect(await reply()).toEqual({ accepted: true })
        break
      }
      expect(await own).toBe('allowed-once')
      expect(claim).toHaveBeenCalledOnce()
    } finally {
      stream.abort()
      cancel.abort()
      await other
      await ctx.fiber.dispose()
    }
  })

  it('does not claim an approval cancelled while authorization is pending', async () => {
    const authority = controlledAuthority().authority
    const authorization = Promise.withResolvers<Awaited<ReturnType<CollaborationAuthority['authorize']>>>()
    const authorizationStarted = Promise.withResolvers<true>()
    const claimInteraction = vi.fn(() => Promise.resolve(true))
    authority.authorize = () => {
      authorizationStarted.resolve(true)
      return authorization.promise
    }
    authority.readableSessionIds = sessionIds => Promise.resolve(new Set(sessionIds))
    authority.claimInteraction = claimInteraction
    const { ctx, api } = await harness(authority)
    const session = ctx.sessions.create(SessionId('cancelled-approval'))
    session.append('turn/start', { turn: 1 })
    const agent = stubAgent(ctx, session)
    const streamAbort = new AbortController()
    const envelopes: RpcRequest<MuxFrame>[] = []
    const consuming = (async () => {
      for await (const envelope of api.events.mux(request({}), streamAbort.signal)) {
        envelopes.push(envelope)
      }
    })()
    const cancel = new AbortController()
    const outcome = ctx.approval.request({ agent, toolName: 'bash', signal: cancel.signal })
    await vi.waitFor(() => {
      expect(envelopes.some(envelope => envelope.payload.type === 'approval/requested')).toBe(true)
    })
    const envelope = envelopes.find(candidate => candidate.payload.type === 'approval/requested')!
    if (envelope.payload.type !== 'approval/requested') throw new Error('expected approval request')
    const response = api.respond({
      type: 'client-response',
      rpcId: envelope.rpcId,
      result: {
        ok: true,
        value: {
          sessionId: envelope.payload.sessionId,
          approvalId: envelope.payload.approvalId,
          outcome: 'allowed-once',
        },
      },
    })
    await authorizationStarted.promise
    cancel.abort()
    await expect(outcome).resolves.toBe('cancelled')
    authorization.resolve({
      sessionId: session.id,
      rootSessionId: session.id,
      mode: 'rw',
      canRead: true,
      canWrite: true,
      canManage: true,
      projectId: 41,
      visibility: 'project',
      creatorUserId: 7,
    })

    try {
      await expect(response).resolves.toEqual({ accepted: false, reason: 'not-pending' })
      expect(claimInteraction).not.toHaveBeenCalled()
    } finally {
      streamAbort.abort()
      await consuming
    }
  })

  it('never emits mux frames for a session denied by a later authorization read', async () => {
    const visibleId = SessionId('visible-session')
    const hiddenId = SessionId('private-session')
    const authority = controlledAuthority().authority
    const readableSessionIds = vi.fn((sessionIds: readonly SessionId[]) => Promise.resolve(new Set(
      sessionIds.filter(sessionId => sessionId === visibleId),
    )))
    authority.readableSessionIds = readableSessionIds
    const { ctx, api } = await harness(authority)
    const visible = ctx.sessions.create(visibleId)
    const hidden = ctx.sessions.create(hiddenId)
    const abort = new AbortController()
    const frames: MuxFrame[] = []
    const consuming = (async () => {
      for await (const envelope of api.events.mux(request({}), abort.signal)) {
        frames.push(envelope.payload)
      }
    })()

    await vi.waitFor(() => { expect(readableSessionIds).toHaveBeenCalled() })
    visible.append('turn/start', { turn: 1 })
    hidden.append('turn/start', { turn: 1 })

    try {
      await vi.waitFor(() => {
        expect(frames.some(frame => frame.type === 'session/event'
          && frame.sessionId === visibleId)).toBe(true)
        expect(readableSessionIds.mock.calls.length).toBeGreaterThanOrEqual(2)
      })
      expect(frames.some(frame => 'sessionId' in frame && frame.sessionId === hiddenId)).toBe(false)
    } finally {
      abort.abort()
      await consuming
    }
  })

  it.each(['mux', 'host'] as const)('keeps the %s stream open only through its current verified deadline', async (kind) => {
    const source = new AbortController()
    let expiresAt = Date.now() + 30_000
    const authority: CollaborationAuthority = {
      ...controlledAuthority().authority,
      get expiresAt() { return expiresAt },
      signal: source.signal,
      readableSessionIds: sessionIds => Promise.resolve(new Set(sessionIds)),
    }
    const { api } = await harness(authority)
    vi.useFakeTimers()
    const stream = kind === 'mux'
      ? api.events.mux(request({}), source.signal)
      : api.events.host(request({}), source.signal)
    let finished = false
    const consuming = (async () => {
      for await (const _frame of stream) { /* The deadline owns completion even without publications. */ }
      finished = true
    })()
    try {
      await vi.advanceTimersByTimeAsync(10_000)
      expiresAt += 10_000
      await vi.advanceTimersByTimeAsync(20_001)
      expect(finished).toBe(false)
      await vi.advanceTimersByTimeAsync(10_000)
      await consuming
      expect(finished).toBe(true)
    } finally {
      source.abort()
      await consuming
      vi.useRealTimers()
    }
  })

  it.each(['mux', 'host'] as const)('closes the %s stream when its principal expires', async (kind) => {
    const authority = controlledAuthority().authority
    authority.readableSessionIds = sessionIds => Promise.resolve(new Set(sessionIds))
    const { api } = await harness(authority)
    const abort = new AbortController()
    vi.useFakeTimers()
    try {
      const remaining = authority.expiresAt - Date.now()
      expect(remaining).toBeGreaterThan(1)
      const stream = kind === 'mux'
        ? api.events.mux(request({}), abort.signal)
        : api.events.host(request({}), abort.signal)
      let closed = false
      const consuming = (async () => {
        for await (const _frame of stream) { /* Only the completion time matters here. */ }
        closed = true
      })()
      try {
        await vi.advanceTimersByTimeAsync(remaining - 1)
        expect(closed).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        expect(closed).toBe(true)
      } finally {
        abort.abort()
        await consuming
      }
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('project collaboration read ACL', () => {
  it('filters lists, search, workspaces, attachments, exports, and root-inherited history', async () => {
    const rootId = SessionId('shared-root')
    const childId = SessionId('shared-child')
    const privateId = SessionId('private-root')
    const allowed = new Set([rootId, childId])
    const base = controlledAuthority().authority
    base.readableSessionIds = sessionIds => Promise.resolve(new Set(
      sessionIds.filter(sessionId => allowed.has(sessionId)),
    ))
    base.authorize = (sessionId) => {
      if (!allowed.has(sessionId)) return Promise.reject(new CollaborationError('forbidden'))
      return Promise.resolve({
        sessionId,
        rootSessionId: sessionId === childId ? rootId : sessionId,
        mode: 'rw',
        canRead: true,
        canWrite: true,
        canManage: sessionId === rootId,
        projectId: 41,
        visibility: 'project',
        creatorUserId: 7,
      })
    }
    const workspace = {
      id: 'workspace-1',
      path: PROJECT_DIR,
      title: 'Project',
      sessionIds: [rootId, privateId],
      createdAt: 1,
      updatedAt: 2,
    }
    const { ctx, api } = await harness(base, {
      list: () => [workspace],
      archivedSessionIds: [childId, privateId],
      pinnedSessionIds: [privateId, childId],
      archiveSnapshot: () => ({ revision: 1, archivedSessionIds: [childId, privateId] }),
    })
    const root = ctx.sessions.create(rootId, { meta: { cwd: PROJECT_DIR } })
    ctx.sessions.create(childId, { meta: { cwd: PROJECT_DIR, parentSession: rootId } })
    ctx.sessions.create(privateId, { meta: { cwd: PROJECT_DIR } })
    root.append('turn/start', { turn: 1 })

    ctx.provide('sessionQuery', {
      searchSessions: () => Promise.resolve({
        items: [privateId, rootId].map((sessionId, index) => ({
          header: ctx.sessions.get(sessionId)!.header,
          live: true,
          persisted: false,
          bestMatch: {
            sessionId,
            seq: index,
            type: 'user/message' as const,
            time: index + 1,
            surface: 'current' as const,
            snippet: String(sessionId),
          },
        })),
      }),
    } as never)

    expect(expectOk(await api.sessions.list(request({}))).items.map(item => item.sessionId).sort())
      .toEqual([childId, rootId].sort())
    expect(expectOk(await api.workspace.list(request({})))).toMatchObject({
      items: [{ workspaceId: 'workspace-1', sessionIds: [rootId] }],
      archivedSessionIds: [childId],
      pinnedSessionIds: [childId],
    })
    expect(expectOk(await api.sessions.search(
      request({ query: 'root' }),
      new AbortController().signal,
    )).items).toEqual([{ sessionId: rootId, snippet: rootId }])
    expect((await api.sessions.history(request({ sessionId: childId }))).result.ok).toBe(true)
    expect((await api.sessions.history(request({ sessionId: privateId }))).result).toMatchObject({
      ok: false,
      error: { code: 'collaboration-forbidden', details: { sessionId: privateId } },
    })
    expect((await api.sessions.attachment(request({
      sessionId: privateId,
      attachmentId: 'image-private' as never,
    }))).result).toMatchObject({
      ok: false,
      error: { code: 'collaboration-forbidden', details: { sessionId: privateId } },
    })
    expect((await api.downloads.sessionLog({
      sessionId: privateId,
      includeDescendants: true,
    }, new AbortController().signal)).status).toBe(403)
  })

  it('pairs the filtered archived set with the revision captured before its authorization await', async () => {
    const archivedA = SessionId('archived-a')
    const archivedB = SessionId('archived-b')
    let listedSettled: Promise<void> | undefined
    const controlled = controlledAuthority()
    try {
      const workspace = {
        id: 'workspace-1',
        path: PROJECT_DIR,
        title: 'Project',
        sessionIds: [] as SessionId[],
        createdAt: '2026-08-15T00:00:00.000Z',
        updatedAt: '2026-08-15T00:00:00.000Z',
      }
      // The registry starts at archived {A}/revision 1 and mutates to {A,B}/2
      // while the first authorization read is parked.
      let archived: SessionId[] = [archivedA]
      let revision = 1
      const registry = {
        list: () => [workspace],
        archivedSessionIds: archived,
        pinnedSessionIds: [] as SessionId[],
        archiveSnapshot: () => ({ revision, archivedSessionIds: [...archived] }),
      }
      const { api } = await harness(controlled.authority, registry)
      const listed = api.workspace.list(request({}))
      listedSettled = listed.then(() => undefined, () => undefined)
      const filteringIds = await Promise.race([
        controlled.firstReadStarted,
        listed.then(() => { throw new Error('workspace list completed before the archive authorization read') }),
      ])
      expect(filteringIds).toEqual([archivedA])
      archived = [archivedA, archivedB]
      revision = 2
      controlled.firstRead.resolve(new Set([archivedA, archivedB]))
      expect(await listed).toMatchObject({
        result: {
          ok: true,
          value: { archivedSessionIds: [archivedA], archiveRevision: 1 },
        },
      })
    } finally {
      controlled.firstRead.resolve(new Set([archivedA, archivedB]))
      await listedSettled
    }
  })
})

describe('project collaboration host description', () => {
  it('counts only attached sessions readable by the captured principal', async () => {
    const visibleId = SessionId('visible')
    const authority = controlledAuthority().authority
    authority.readableSessionIds = sessionIds => Promise.resolve(new Set(
      sessionIds.filter(sessionId => sessionId === visibleId),
    ))
    const { ctx, api } = await harness(authority)
    const visible = ctx.sessions.create(visibleId)
    const hidden = ctx.sessions.create(SessionId('hidden'))
    await ctx.agents.register(stubAgent(ctx, visible))
    await ctx.agents.register(stubAgent(ctx, hidden))

    const described = expectOk(await api.host.describe(request({})))
    expect(described.attachedSessions).toBe(1)
  })

  it('never advertises native path opening to a project-scoped principal', async () => {
    const { api } = await harness(controlledAuthority().authority, undefined, {
      canOpenPath: () => true,
    })

    expect(expectOk(await api.host.describe(request({}))).canOpenPath).toBe(false)
  })
})

describe('read-write project scope containment', () => {
  it('rejects new sessions and workspaces outside the configured project root', async () => {
    const { api } = await harness(controlledAuthority().authority)

    expect((await api.sessions.create(request({ cwd: '/' }))).result)
      .toMatchObject(collaborationForbidden('write'))
    expect((await api.workspace.create(request({ path: '/' }))).result)
      .toMatchObject(collaborationForbidden('write'))
  })

  it('limits directory browsing and refuses native host path capabilities', async () => {
    const list = vi.fn(async (path?: string) => ({
      path: path ?? '/unexpected',
      home: path ?? '/unexpected',
      crumbs: [],
      entries: [],
      truncated: false,
    }))
    const createDirectory = vi.fn(async (path: string, name: string) => `${path}/${name}`)
    const openPath = vi.fn(async () => {})
    const { api } = await harness(controlledAuthority().authority, undefined, {
      directoryPicker: {
        capability: () => ({ kind: 'browse', list, createDirectory }),
      },
      canOpenPath: () => true,
      openPath,
    })
    const signal = new AbortController().signal

    expect((await api.host.listDirectory(request({}), signal)).result.ok).toBe(true)
    expect(list).toHaveBeenCalledTimes(1)
    expect((await api.host.listDirectory(request({ path: '/' }), signal)).result)
      .toMatchObject(collaborationForbidden('read'))
    expect((await api.host.createDirectory(request({ path: '/', name: 'outside' }))).result)
      .toMatchObject(collaborationForbidden('write'))
    expect(createDirectory).not.toHaveBeenCalled()
    expect((await api.host.pickDirectory(request({}), signal)).result)
      .toMatchObject(collaborationForbidden('read'))
    expect((await api.host.openPath(request({ path: PROJECT_DIR }), signal)).result)
      .toMatchObject(collaborationForbidden('write'))
    expect(openPath).not.toHaveBeenCalled()
  })

  it('admits preset discovery to project members and pins preset configuration to managers', async () => {
    const base = controlledAuthority().authority
    const { ctx, api } = await harness(base, undefined, { canOpenPath: () => true })
    const signal = new AbortController().signal

    // The roster is registry-authorized: every project member reads it.
    await expect(authorizeTypertRemote(
      ctx,
      typertRequest('agentPresets/list', {}),
    )).resolves.toBeUndefined()

    // Authoring writes personal configuration, so a member without canManage
    // is refused before lookup — on the Remote surface and on the surviving
    // native-open RPC alike.
    for (const endpoint of ['agentPresets/read', 'agentPresets/copy', 'agentPresets/deletePreset']) {
      const failure = await expectTypertCollaborationFailure(authorizeTypertRemote(
        ctx,
        typertRequest(endpoint, { agentPreset: 'standard' }),
      ))
      expect(failure.failure).toMatchObject({
        code: 'collaboration-forbidden',
        details: { action: 'write', reason: 'forbidden' },
      })
    }
    expect((await api.agentPresets.openDocument(
      request({ agentPreset: 'standard' }),
      signal,
    )).result).toMatchObject(collaborationForbidden('write'))

    const manager: CollaborationAuthority = {
      ...base,
      participant: {
        ...base.participant,
        scope: { kind: 'project', projectId: 41, projectName: 'Compiler', mode: 'rw', canManage: true },
      },
    }
    const managerHarness = await harness(manager, undefined, {})
    for (const endpoint of ['agentPresets/read', 'agentPresets/copy', 'agentPresets/deletePreset']) {
      await expect(authorizeTypertRemote(
        managerHarness.ctx,
        typertRequest(endpoint, { agentPreset: 'standard' }),
      )).resolves.toBeUndefined()
    }
  })

  it('filters private sessions and project-external workspaces from mutation responses', async () => {
    const visibleId = SessionId('visible-session')
    const privateId = SessionId('private-session')
    const authority = controlledAuthority().authority
    authority.readableSessionIds = sessionIds => Promise.resolve(new Set(
      sessionIds.filter(sessionId => sessionId === visibleId),
    ))
    const inside = {
      id: 'inside-workspace',
      path: PROJECT_DIR,
      title: 'Project',
      sessionIds: [visibleId, privateId],
      createdAt: 1,
      updatedAt: 2,
    }
    const outside = {
      id: 'outside-workspace',
      path: '/',
      title: 'Outside',
      sessionIds: [privateId],
      createdAt: 1,
      updatedAt: 2,
    }
    const registry = {
      list: () => [inside, outside],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      archiveSnapshot: () => ({ revision: 0, archivedSessionIds: [] }),
      resolveByPath: async () => inside,
      create: async () => { throw new Error('unexpected create') },
      get: (workspaceId: string) => workspaceId === inside.id
        ? inside
        : workspaceId === outside.id ? outside : undefined,
      insertBefore: async () => [inside.id, outside.id],
    }
    const { api } = await harness(authority, registry)

    expect(expectOk(await api.workspace.create(request({ path: inside.path })))).toMatchObject({
      workspace: { workspaceId: inside.id, sessionIds: [visibleId] },
      created: false,
    })
    expect(expectOk(await api.workspace.insertBefore(request({
      workspaceId: inside.id as never,
    })))).toEqual({ workspaceIds: [inside.id] })
  })

  it('announces late-materializing drafts and workspace-attached sessions, and preserves monotonic workspace/archive ordering', async () => {
    const existingId = SessionId('existing-visible')
    const draftId = SessionId('pre-opened-draft')
    const privateDraftId = SessionId('pre-opened-private-draft')
    const raceDraftId = SessionId('race-disposed-draft')
    const attachedId = SessionId('workspace-attached-draft')
    const phantomId = SessionId('not-live-session')
    const allowed = new Set<SessionId>([existingId, draftId, raceDraftId, attachedId, phantomId])
    const slowWorkspace = Promise.withResolvers<ReadonlySet<SessionId>>()
    const deleteRaceWorkspace = Promise.withResolvers<ReadonlySet<SessionId>>()
    const slowArchived = Promise.withResolvers<ReadonlySet<SessionId>>()
    const duplicateCheck = Promise.withResolvers<ReadonlySet<SessionId>>()
    const disposeRaceCheck = Promise.withResolvers<ReadonlySet<SessionId>>()
    let duplicateCheckStarted = false
    let disposeRaceStarted = false
    const authority = controlledAuthority().authority
    authority.readableSessionIds = (sessionIds) => {
      if (sessionIds.length === 1 && sessionIds[0] === draftId && !duplicateCheckStarted) {
        duplicateCheckStarted = true
        return duplicateCheck.promise
      }
      if (sessionIds.length === 1 && sessionIds[0] === raceDraftId && !disposeRaceStarted) {
        disposeRaceStarted = true
        return disposeRaceCheck.promise
      }
      if (sessionIds.includes(phantomId) && sessionIds.includes(existingId) && sessionIds.length === 2) {
        return slowWorkspace.promise
      }
      if (sessionIds.includes(phantomId) && sessionIds.length === 1) {
        return deleteRaceWorkspace.promise
      }
      if (sessionIds.includes(existingId) && sessionIds.includes(draftId) && sessionIds.length === 2) {
        return slowArchived.promise
      }
      return Promise.resolve(new Set(sessionIds.filter(id => allowed.has(id))))
    }

    const workspace = {
      id: 'ws-ordering',
      path: PROJECT_DIR,
      title: 'Initial',
      sessionIds: [existingId],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const { ctx, api } = await harness(authority, {
      list: () => [workspace],
      get: (workspaceId: string) => workspaceId === workspace.id ? workspace : undefined,
      archivedSessionIds: [],
      pinnedSessionIds: [],
      archiveSnapshot: () => ({ revision: 0, archivedSessionIds: [] }),
    })

    const userMsg = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const existing = ctx.sessions.create(existingId, { meta: { cwd: PROJECT_DIR } })
    existing.append('user/message', userMsg('already live'), { surfaceOp: 'append' })
    const draft = ctx.sessions.create(draftId, { meta: { cwd: PROJECT_DIR, draft: true } })
    const privateDraft = ctx.sessions.create(privateDraftId, { meta: { cwd: PROJECT_DIR, draft: true } })
    const raceDraft = ctx.sessions.prepare(raceDraftId, { meta: { cwd: PROJECT_DIR, draft: true } })
    const detachRaceDraft = ctx.sessions.enter(raceDraft)
    ctx.sessions.announce(raceDraft)
    ctx.sessions.create(attachedId, { meta: { cwd: PROJECT_DIR, draft: true } })

    const abort = new AbortController()
    const frames: HostFrame[] = []
    const consuming = (async () => {
      for await (const envelope of api.events.host(request({}), abort.signal)) {
        frames.push(envelope.payload)
      }
    })()

    try {
      // Wait for host stream initialization to settle via a harmless status ping.
      ctx.emit('agent/status', { agent: stubAgent(ctx, existing), status: 'running' })
      await vi.waitFor(() => {
        expect(frames.some(frame => frame.type === 'host/session-status' && frame.sessionId === existingId)).toBe(true)
      })

      // Non-materializing events on a blank draft do not announce it; already-announced sessions ignore materializing events.
      draft.append('turn/start', { turn: 1 })
      existing.append('user/message', userMsg('second msg'), { surfaceOp: 'append' })

      // Private draft stays hidden on materialization.
      privateDraft.append('user/message', userMsg('secret'), { surfaceOp: 'append' })

      // Two rapid materializing events on the same draft coalesce cleanly without double-announcing.
      draft.append('user/message', userMsg('hello'), { surfaceOp: 'append' })
      draft.append('user/message', userMsg('follow-up'), { surfaceOp: 'append' })

      // A draft disposed while its materialization check is in flight is skipped cleanly.
      raceDraft.append('user/message', userMsg('ephemeral'), { surfaceOp: 'append' })
      await vi.waitFor(() => { expect(duplicateCheckStarted && disposeRaceStarted).toBe(true) })
      await detachRaceDraft()
      disposeRaceCheck.resolve(new Set([raceDraftId]))
      duplicateCheck.resolve(new Set([draftId]))

      await vi.waitFor(() => {
        expect(frames.filter(frame => frame.type === 'host/session-added' && frame.sessionId === draftId)).toHaveLength(1)
      })
      expect(frames.find(frame => frame.type === 'host/session-added' && frame.sessionId === draftId)).toMatchObject({
        type: 'host/session-added',
        sessionId: draftId,
        blank: false,
      })
      expect(frames.some(frame => frame.type === 'host/session-added' && frame.sessionId === privateDraftId)).toBe(false)
      expect(frames.some(frame => frame.type === 'host/session-added' && frame.sessionId === raceDraftId)).toBe(false)

      // Attaching an unannounced live draft (plus a non-live session id) announces host/session-added BEFORE host/workspace-changed.
      // Emit a slow older workspace update first, then a fast newer update; the slower one must not overwrite the newer one.
      ctx.emit('domain/changed', {
        domain: 'workspace',
        table: 'workspaces',
        operation: 'put',
        key: workspace.id,
        value: { ...workspace, title: 'Stale', sessionIds: [existingId, phantomId] },
      })
      ctx.emit('domain/changed', {
        domain: 'workspace',
        table: 'workspaces',
        operation: 'put',
        key: workspace.id,
        value: { ...workspace, title: 'Fresh', sessionIds: [existingId, attachedId, phantomId] },
      })
      await vi.waitFor(() => {
        expect(frames.some(frame => frame.type === 'host/workspace-changed' && frame.workspace.title === 'Fresh')).toBe(true)
      })
      const addedIdx = frames.findIndex(frame => frame.type === 'host/session-added' && frame.sessionId === attachedId)
      const changedIdx = frames.findIndex(frame => frame.type === 'host/workspace-changed' && frame.workspace.title === 'Fresh')
      expect(addedIdx).toBeGreaterThanOrEqual(0)
      expect(addedIdx).toBeLessThan(changedIdx)
      expect(frames.some(frame => frame.type === 'host/session-added' && frame.sessionId === phantomId)).toBe(false)

      // Resolving the slow older update now must be dropped by monotonic ordering.
      slowWorkspace.resolve(new Set([existingId, phantomId]))
      await Promise.resolve()
      await Promise.resolve()
      expect(frames.some(frame => frame.type === 'host/workspace-changed' && frame.workspace.title === 'Stale')).toBe(false)

      // A workspace deleted while an older update is in flight must not be resurrected.
      ctx.emit('domain/changed', {
        domain: 'workspace',
        table: 'workspaces',
        operation: 'put',
        key: workspace.id,
        value: { ...workspace, title: 'BeforeDelete', sessionIds: [phantomId] },
      })
      ctx.emit('domain/changed', {
        domain: 'workspace',
        table: 'workspaces',
        operation: 'deleted',
        key: workspace.id,
      })
      await vi.waitFor(() => {
        expect(frames.some(frame => frame.type === 'host/workspace-removed' && frame.workspaceId === workspace.id)).toBe(true)
      })
      deleteRaceWorkspace.resolve(new Set([phantomId]))
      await Promise.resolve()
      await Promise.resolve()
      expect(frames.some(frame => frame.type === 'host/workspace-changed' && frame.workspace.title === 'BeforeDelete')).toBe(false)

      // Out-of-order archive updates keep the latest revision only.
      ctx.emit('domain/changed', {
        domain: 'workspace',
        table: '',
        operation: 'put',
        key: '',
        value: { initialized: true, workspaceIds: [], archivedSessionIds: [existingId, draftId], archiveRevision: 1 },
      })
      ctx.emit('domain/changed', {
        domain: 'workspace',
        table: '',
        operation: 'put',
        key: '',
        value: { initialized: true, workspaceIds: [], archivedSessionIds: [draftId], archiveRevision: 2 },
      })
      await vi.waitFor(() => {
        expect(frames.some(frame => frame.type === 'host/archived-sessions-changed' && frame.archiveRevision === 2)).toBe(true)
      })
      slowArchived.resolve(new Set([existingId, draftId]))
      await Promise.resolve()
      await Promise.resolve()
      expect(frames.some(frame => frame.type === 'host/archived-sessions-changed' && frame.archiveRevision === 1)).toBe(false)

      // Verify a fresh blank draft created after stream open stays eligible for later materialization announcement.
      const freshDraftId = SessionId('post-open-draft')
      allowed.add(freshDraftId)
      const freshDraft = ctx.sessions.create(freshDraftId, { meta: { cwd: PROJECT_DIR, draft: true } })
      await vi.waitFor(() => {
        expect(frames.some(frame => frame.type === 'host/session-added' && frame.sessionId === freshDraftId && frame.blank)).toBe(true)
      })
      freshDraft.append('user/message', userMsg('now materialized'), { surfaceOp: 'append' })
      await vi.waitFor(() => {
        expect(frames.some(frame => frame.type === 'host/session-added' && frame.sessionId === freshDraftId && !frame.blank)).toBe(true)
      })
    } finally {
      abort.abort()
      await consuming
      await ctx.fiber.dispose()
    }
  })
})

describe('read-only project scope', () => {
  it('rejects every session-independent mutation before reaching its provider', async () => {
    const { api } = await harness(readOnlyAuthority())
    const signal = new AbortController().signal
    const calls: Array<[string, () => Promise<RpcResponse<unknown>>]> = [
      ['session.create', () => api.sessions.create(request({}))],
      ['workspace.create', () => api.workspace.create(request({ path: PROJECT_DIR }))],
      ['workspace.rename', () => api.workspace.rename(request({ workspaceId: 'workspace' as never, title: 'Renamed' }))],
      ['workspace.delete', () => api.workspace.delete(request({ workspaceId: 'workspace' as never }))],
      ['workspace.insertBefore', () => api.workspace.insertBefore(request({ workspaceId: 'workspace' as never }))],
      ['host.createDirectory', () => api.host.createDirectory(request({ path: PROJECT_ROOT, name: 'child' }))],
      ['settings.openDocument', () => api.settings.openDocument(request({}), signal)],
      ['settings.update', () => api.settings.update(request({ ns: 'ui-onboarding', patch: {} }))],
      ['settings.replace', () => api.settings.replace(request({ ns: 'ui-onboarding', section: {} }))],
      ['settings.mutate', () => api.settings.mutate(request({ ns: 'ui-onboarding', ops: [] }))],
      ['agentPreset.openDocument', () => api.agentPresets.openDocument(request({ agentPreset: 'base' }), signal)],
    ]

    for (const [name, call] of calls) {
      const response = await call()
      expect(response.result, name).toMatchObject({
        ok: false,
        error: {
          code: 'collaboration-forbidden',
          details: { action: 'write', reason: 'forbidden' },
        },
      })
    }
  })

  it('rejects every session mutation through root-inherited authorization', async () => {
    const { api } = await harness(readOnlyAuthority())
    const sessionId = SessionId('shared')
    const calls: Array<[string, () => Promise<RpcResponse<unknown>>]> = [
      ['session.selectModel', () => api.sessions.selectModel(request({ sessionId, provider: 'p', model: 'm' }))],
      ['session.rename', () => api.sessions.rename(request({ sessionId, title: 'Renamed' }))],
      ['session.fork', () => api.sessions.fork(request({ sessionId }))],
      ['session.prompt', () => api.sessions.prompt(request({ sessionId, mode: 'queue', content: [{ type: 'text', text: 'hello' }] }))],
      ['session.updateQueue', () => api.sessions.updateQueue(request({ sessionId, itemId: 'message' as never, action: { kind: 'remove' } }))],
      ['session.cancel', () => api.sessions.cancel(request({ sessionId }))],
      ['workspace.insertSessionBefore', () => api.workspace.insertSessionBefore(request({ workspaceId: 'workspace' as never, sessionId }))],
      ['workspace.archiveSession', () => api.workspace.archiveSession(request({ sessionId }))],
      ['workspace.unarchiveSession', () => api.workspace.unarchiveSession(request({ sessionId }))],
    ]

    for (const [name, call] of calls) {
      const response = await call()
      expect(response.result.ok, name).toBe(false)
      if (response.result.ok) throw new Error(`${name} unexpectedly succeeded`)
      expect(response.result.error.code, name).toBe('collaboration-forbidden')
      if (response.result.error.code !== 'collaboration-forbidden') {
        throw new Error(`${name} returned the wrong error`)
      }
      expect(response.result.error.details, name).toMatchObject({ action: 'write', reason: 'forbidden' })
      expect(typeof response.result.error.details.sessionId, name).toBe('string')
    }
  })
})
