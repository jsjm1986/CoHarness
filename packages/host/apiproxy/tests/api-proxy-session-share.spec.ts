import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { UserDocId } from '@deepseek-ai/dsh-userdoc'
import { TypertLookupFailure } from '@deepseek-ai/dsh-typert-protocol'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import type { RpcRequest, WorkspaceId } from '@deepseek-ai/dsh-host-apiproxy/api'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api/rpc'
import { authorizeTypertRemote, createApiProxy } from '../src/api-proxy.ts'

const WORK_ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-share-apiproxy-')))
afterAll(() => { rmSync(WORK_ROOT, { recursive: true, force: true }) })

function req<P>(payload: P): RpcRequest<P> {
  return { rpcId: RpcId('share-rpc'), payload }
}

function stubAgent(ctx: Context, session: Session): Agent {
  return { id: session.id, session, status: 'idle', ctx } as Agent
}

async function createPersonalShareFixture(mode: 'ro' | 'rw') {
  const ctx = new Context()
  await ctx.plugin(SessionStore).await()
  await ctx.plugin(AgentRegistry).await()
  await ctx.plugin(ApprovalService).await()
  await ctx.plugin(UserQuestionService).await()

  const sharedSession = ctx.sessions.create(SessionId('sess-shared'), { meta: { cwd: WORK_ROOT } })
  sharedSession.append('session/title', { title: 'Shared Session', messageSeqs: [], source: { kind: 'fallback' } })
  const childSession = ctx.sessions.fork(sharedSession, SessionSeq(0), SessionId('sess-child'))
  const foreignSession = ctx.sessions.create(SessionId('sess-foreign'), { meta: { cwd: WORK_ROOT } })
  ctx.agents.register(stubAgent(ctx, sharedSession))
  ctx.agents.register(stubAgent(ctx, childSession))
  ctx.agents.register(stubAgent(ctx, foreignSession))

  const wsShared = {
    id: 'ws-shared' as WorkspaceId,
    title: 'Shared Workspace',
    path: WORK_ROOT,
    createdAt: 1,
    sessionIds: [sharedSession.id, foreignSession.id],
    setTitle: vi.fn(),
    insertSessionBefore: vi.fn(),
  }
  const wsForeign = {
    id: 'ws-foreign' as WorkspaceId,
    title: 'Private Workspace',
    path: WORK_ROOT,
    createdAt: 2,
    sessionIds: [foreignSession.id],
    setTitle: vi.fn(),
    insertSessionBefore: vi.fn(),
  }
  ctx.provide('workspaceRegistry', {
    list: () => [wsShared, wsForeign],
    get: (id: WorkspaceId) => (id === wsShared.id ? wsShared : id === wsForeign.id ? wsForeign : undefined),
    archiveSnapshot: () => ({ archivedSessionIds: [foreignSession.id], revision: 1 }),
    archivedSessionIds: [foreignSession.id],
    archiveRevision: 1,
    pinnedSessionIds: [sharedSession.id, foreignSession.id],
    delete: vi.fn(),
    insertBefore: vi.fn(),
    archiveSession: vi.fn(),
    unarchiveSession: vi.fn(),
    pinSession: vi.fn(),
    unpinSession: vi.fn(),
  } as never)

  ctx.provide('gatewayRuntime', {
    identity: { kind: 'user' as const, id: 7 },
    current: () => ({
      claims: {
        user: { id: 7, username: 'lin', displayName: '林工', role: 'user' as const },
        scope: { kind: 'personal' as const },
        expiresAt: Date.now() + 60_000,
        share: {
          shareId: '33333333-3333-4333-8333-333333333333',
          sessionId: sharedSession.id,
          mode,
          expiresAt: Date.now() + 60_000,
          audience: 'guest' as const,
          actorDisplayName: '外部访客',
        },
      },
    }),
  } as never)

  const proxy = createApiProxy(ctx, {
    cwd: WORK_ROOT,
    defaultModelSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
  })
  return { ctx, proxy, sharedSession, childSession, foreignSession, wsShared, wsForeign }
}

describe('ApiProxy single-session share containment', () => {
  it('filters sessions.list and workspace.list strictly to the shared session and blocks host-wide/lifecycle RPCs', async () => {
    const fx = await createPersonalShareFixture('rw')
    try {
      const listed = await fx.proxy.sessions.list(req({}))
      expect(listed.result.ok).toBe(true)
      if (listed.result.ok) {
        expect(listed.result.value.items.map(item => item.sessionId).sort()).toEqual([
          fx.childSession.id,
          fx.sharedSession.id,
        ])
      }

      const workspaces = await fx.proxy.workspace.list(req({}))
      expect(workspaces.result.ok).toBe(true)
      if (workspaces.result.ok) {
        expect(workspaces.result.value.items).toHaveLength(1)
        expect(workspaces.result.value.items[0]?.workspaceId).toBe(fx.wsShared.id)
        expect(workspaces.result.value.items[0]?.sessionIds).toEqual([fx.sharedSession.id])
        expect(workspaces.result.value.pinnedSessionIds).toEqual([fx.sharedSession.id])
        expect(workspaces.result.value.archivedSessionIds).toEqual([])
      }

      const desc = await fx.proxy.host.describe(req({}))
      expect(desc.result.ok).toBe(true)
      if (desc.result.ok) {
        expect(desc.result.value.canOpenPath).toBe(false)
        expect(desc.result.value.attachedSessions).toBe(2) // shared root + child
      }

      // Denied session lifecycle & host-wide operations
      const refusals = await Promise.all([
        fx.proxy.sessions.create(req({})),
        fx.proxy.sessions.search(req({ query: 'hello' }), new AbortController().signal),
        fx.proxy.sessions.rename(req({ sessionId: fx.sharedSession.id, title: 'hacked' })),
        fx.proxy.sessions.fork(req({ sessionId: fx.sharedSession.id })),
        fx.proxy.sessions.selectModel(req({ sessionId: fx.sharedSession.id, provider: 'deepseek', model: 'deepseek-chat' })),
        fx.proxy.sessions.prompt(req({
          sessionId: fx.sharedSession.id,
          mode: 'queue',
          content: [{ type: 'document', docId: UserDocId('doc-secret') }],
        })),
        fx.proxy.sessions.history(req({ sessionId: fx.foreignSession.id })),
        fx.proxy.workspace.create(req({ path: WORK_ROOT })),
        fx.proxy.workspace.rename(req({ workspaceId: fx.wsShared.id, title: 'x' })),
        fx.proxy.workspace.delete(req({ workspaceId: fx.wsShared.id })),
        fx.proxy.workspace.insertBefore(req({ workspaceId: fx.wsShared.id })),
        fx.proxy.workspace.insertSessionBefore(req({ workspaceId: fx.wsShared.id, sessionId: fx.sharedSession.id })),
        fx.proxy.workspace.archiveSession(req({ sessionId: fx.sharedSession.id })),
        fx.proxy.workspace.unarchiveSession(req({ sessionId: fx.sharedSession.id })),
        fx.proxy.workspace.pinSession(req({ sessionId: fx.sharedSession.id })),
        fx.proxy.workspace.unpinSession(req({ sessionId: fx.sharedSession.id })),
        fx.proxy.jobs.output(req({ jobId: 'job-1' as never })),
        fx.proxy.settings.describe(req({})),
        fx.proxy.credentials.describe(req({ refs: ['DEEPSEEK_API_KEY'] })),
        fx.proxy.host.pickDirectory(req({}), new AbortController().signal),
        fx.proxy.host.listDirectory(req({}), new AbortController().signal),
        fx.proxy.host.createDirectory(req({ path: WORK_ROOT, name: 'x' })),
        fx.proxy.host.openPath(req({ path: WORK_ROOT }), new AbortController().signal),
        fx.proxy.host.fileApplications(req({ path: WORK_ROOT }), new AbortController().signal),
        fx.proxy.llm.discoverModels(req({ settingsNs: 'llm' }), new AbortController().signal),
        fx.proxy.desktop.status(req({ sessionId: fx.sharedSession.id }), new AbortController().signal),
      ])
      for (const response of refusals) {
        expect(response.result.ok).toBe(false)
        if (!response.result.ok) {
          expect(response.result.error.code).toBe('collaboration-forbidden')
        }
      }
    } finally {
      await fx.ctx.fiber.dispose()
    }
  })

  it('records the share grant on a recipient message in a personal Session', async () => {
    const fx = await createPersonalShareFixture('rw')
    try {
      const followup = vi.fn()
      Object.assign(fx.ctx.agents.get(fx.sharedSession.id)!, { followup })
      const sent = await fx.proxy.sessions.prompt(req({
        sessionId: fx.sharedSession.id, mode: 'queue', content: [{ type: 'text', text: '访客消息' }],
      }))
      expect(sent.result).toMatchObject({ ok: true })
      expect(followup.mock.calls).toMatchObject([[{
        source: { kind: 'user', participant: { share: { actorDisplayName: '外部访客', audience: 'guest' } } },
      }]])
    } finally {
      await fx.ctx.fiber.dispose()
    }
  })

  const typert = (endpoint: string, args: Record<string, unknown>) => {
    const [namespace, method] = endpoint.split('/') as [string, string]
    return { endpoint, service: namespace, namespace, method, args }
  }

  it('enforces explicit Typert Remote allowlist and ro/rw separation for shared principals', async () => {
    const roFx = await createPersonalShareFixture('ro')
    try {
      await expect(authorizeTypertRemote(roFx.ctx, typert('deliverables/list', { sessionId: roFx.sharedSession.id }))).resolves.toBeUndefined()

      await expect(authorizeTypertRemote(roFx.ctx, typert('deliverables/list', { sessionId: roFx.foreignSession.id }))).rejects.toBeInstanceOf(TypertLookupFailure)

      await expect(authorizeTypertRemote(roFx.ctx, typert('commands/execute', { sessionId: roFx.sharedSession.id }))).rejects.toBeInstanceOf(TypertLookupFailure)

      for (const blocked of ['terminal/create', 'memory/list', 'schedule/catalog', 'pluginManager/listPlugins']) {
        const req = typert(blocked, { sessionId: roFx.sharedSession.id })
        await expect(authorizeTypertRemote(roFx.ctx, req), blocked).rejects.toBeInstanceOf(TypertLookupFailure)
      }
    } finally {
      await roFx.ctx.fiber.dispose()
    }

    const rwFx = await createPersonalShareFixture('rw')
    try {
      await expect(authorizeTypertRemote(rwFx.ctx, typert('commands/execute', { sessionId: rwFx.sharedSession.id }))).resolves.toBeUndefined()

      for (const line of ['/permission danger-full-access', '/permission read-only', '/permission']) {
        await expect(authorizeTypertRemote(rwFx.ctx, typert('commands/execute', { agentId: rwFx.sharedSession.id, line })), line)
          .rejects.toBeInstanceOf(TypertLookupFailure)
      }
      await expect(authorizeTypertRemote(rwFx.ctx, typert('commands/execute', { agentId: rwFx.sharedSession.id, line: '/compact' }))).resolves.toBeUndefined()

      const childPrompt = (parentSessionId: string) => typert('subagents/prompt', { request: { parentSessionId, childSessionId: rwFx.childSession.id } })
      await expect(authorizeTypertRemote(rwFx.ctx, childPrompt(rwFx.sharedSession.id))).resolves.toBeUndefined()
      await expect(authorizeTypertRemote(rwFx.ctx, childPrompt(rwFx.foreignSession.id))).rejects.toBeInstanceOf(TypertLookupFailure)

      await expect(authorizeTypertRemote(rwFx.ctx, typert('terminal/create', { sessionId: rwFx.sharedSession.id }))).rejects.toBeInstanceOf(TypertLookupFailure)
    } finally {
      await rwFx.ctx.fiber.dispose()
    }
  })
})
