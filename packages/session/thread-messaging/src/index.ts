/** Account policy and the send_message adapter for independent conversations. */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isCollaborationRequired } from '@deepseek-ai/dsh-collaboration'
import { executionAuthorityOf } from '@deepseek-ai/dsh-execution-authority'
import type {} from '@deepseek-ai/dsh-gateway-runtime'
import { readApiResponseJson } from '@deepseek-ai/dsh-host-apiproxy'
import { RpcId, type SessionSummary } from '@deepseek-ai/dsh-host-apiproxy/api'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import type {} from '@deepseek-ai/dsh-session-reference'
import type { SettingsScope } from '@deepseek-ai/dsh-settings'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import {
  instruction, type AgentRequest, type AgentResult, type CollaborationRoute,
  type ThreadMessageRequest, type ThreadMessageResult, type ThreadMessageSettings,
} from './protocol.ts'
import { chatRoute } from './tool.ts'

export type { ThreadMessageRequest, ThreadMessageResult, ThreadMessageSettings } from './protocol.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Read and update the account collaboration switches. */
    threadMessages: ThreadMessaging
  }
}

const settings = z.strictObject({ enabled: z.boolean(), crossProject: z.boolean(), collaborators: z.boolean() })
const source = z.string().min(1).refine(id => !id.includes('\0') && Buffer.byteLength(id) <= 256).transform(SessionId)
const requestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('settings') }),
  z.strictObject({ action: z.literal('configure'), field: settings.keyof(), value: z.boolean() }),
  z.strictObject({ action: z.literal('list'), source, query: z.string().max(1024).refine(q => !q.includes('\0')) }),
  z.strictObject({
    action: z.literal('wait'), source, target: z.string().min(1).max(1024), requestId: z.string().min(1).max(128),
    timeoutMs: z.int().min(0).max(120_000), afterCursor: z.string().max(128).optional(),
  }),
  z.strictObject({
    action: z.literal('send'), source, mode: z.enum(['steer', 'queue']).default('steer'), target: z.string().min(1).max(1024),
    message: z.string().trim().min(1).max(8000).refine(value => !value.includes('\0')),
    requestId: z.string().min(1).max(128).refine(id => id.trim() === id && !id.includes('\0')),
  }),
])
const resultSchemas = {
  settings: z.strictObject({ settings }),
  configure: z.strictObject({ settings }),
  list: z.strictObject({
    settings,
    items: z.array(z.strictObject({
      id: z.string().min(1).max(1024), sessionId: source.optional(), title: z.string(), project: z.string(),
    })).max(50),
    truncated: z.boolean().optional(),
  }),
  send: z.strictObject({ settings, accepted: z.literal(true) }),
  wait: z.strictObject({
    settings,
    progress: z.strictObject({
      status: z.enum(['queued', 'running', 'approval', 'input', 'completed', 'failed', 'interrupted']),
      cursor: z.string().min(1).max(128),
    }).optional(),
  }),
}

type LocalRow = Pick<SessionSummary, 'sessionId' | 'cwd' | 'origin' | 'sshTarget' | 'blank' | 'executionRestriction' | 'projectId'>

function refusal(reason: string): never {
  const action = reason === 'gateway HTTP 403' ? ' Stop this task. Do not retry or use another address.' : ''
  throw new Error(`Thread messaging is unavailable or access was refused (${reason}).` + action)
}

/** Limits automatic exchanges between two root Agents for one task. */
export interface Config {
  /** Maximum task and response pairs before a fresh user instruction is needed. */
  maxRounds: number
  /** Maximum interval between authority checks while the model is actively waiting. */
  waitCheckMs: number
}

/** One host-wide registration. No session subscription, timer or directory read runs on startup. */
export default class ThreadMessaging extends TypertRemoteService {
  static inject = ['apiProxy', 'settings', 'workspaceRegistry', 'sessionProjections', 'sessionReferenceResolver']

  static Config: s<Config> = s.object({
    maxRounds: s.number().step(1).min(1).max(64).required(),
    waitCheckMs: s.number().step(1).min(1000).max(120_000).required(),
  })

  private readonly preferences?: SettingsScope<ThreadMessageSettings>
  private readonly replyKey = randomBytes(32)
  private readonly lifetime = new AbortController()

  constructor(ctx: Context, config: Config) {
    super(ctx, 'threadMessages')
    if (ctx.get('gatewayRuntime') === undefined && !isCollaborationRequired(ctx)) {
      this.preferences = ctx.settings.register('thread-messaging', s.object({
        enabled: s.boolean().default(true),
        crossProject: s.boolean().default(false),
        collaborators: s.boolean().default(false),
      }), { label: { en: 'Thread messaging', zh: '跨对话通信' } })
    }
    ctx.effect(() => () => { this.lifetime.abort() }, 'threadMessages: cancel outstanding requests')
    const route = chatRoute(ctx, (input, agent, signal, delivery) =>
      this.dispatch(input, agent, signal, delivery), config.maxRounds, config.waitCheckMs)
    ctx.on('subagent/chat-route', () => route)
  }

  /**
   * Manage the caller's chat collaboration switches.
   * @param request - a browser operation scoped to the current authenticated transport.
   * @returns effective account settings.
   */
  @Remote('request')
  async request(request: ThreadMessageRequest): Promise<ThreadMessageResult> {
    return await this.dispatch(request)
  }

  private async dispatch(
    input: ThreadMessageRequest | AgentRequest, agent?: Agent, caller?: AbortSignal, delivery?: CollaborationRoute,
  ): Promise<AgentResult> {
    const { ctx } = this
    const request = requestSchema.parse(input)
    const gateway = ctx.get('gatewayRuntime')
    const signal = caller === undefined ? this.lifetime.signal : AbortSignal.any([caller, this.lifetime.signal])
    signal.throwIfAborted()
    if (gateway !== undefined) {
      const principal = agent === undefined ? gateway.requireCurrent() : false
      const active = principal && principal.signal ? AbortSignal.any([signal, principal.signal]) : signal
      const execution = agent === undefined ? undefined : executionAuthorityOf(ctx)?.capture(agent)
      if ('source' in request && (execution?.scopeId === undefined || execution.parentSessionId !== request.source
        || execution.unverifiedHistory || request.source !== agent?.session.id)) {
        ctx.logger.warn('thread-messages refused before gateway dispatch: %o', {
          action: request.action,
          source: request.source,
          hasScope: execution?.scopeId !== undefined,
          unverifiedHistory: Boolean(execution?.unverifiedHistory),
        })
        refusal('execution scope unavailable or unverified')
      }
      const response = await gateway.request('/internal/runtime/thread-messages', {
        method: 'POST', principal, signal: active, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...request, scopeId: execution?.scopeId, delivery }),
      })
      const data = await readApiResponseJson(response, 1024 * 1024, active)
      if (!response.ok) {
        ctx.logger.warn('thread-messages refused by gateway: %o', {
          action: request.action,
          status: response.status,
          ...('source' in request ? { source: request.source } : {}),
        })
        refusal(`gateway HTTP ${String(response.status)}`)
      }
      return resultSchemas[request.action].parse(data)
    }

    const preferences = this.preferences
    if (preferences === undefined || isCollaborationRequired(ctx)) refusal('local policy unavailable')
    if (request.action === 'configure') await preferences.update({ [request.field]: request.value })
    const current = preferences.get()
    if (request.action === 'settings' || request.action === 'configure') return { settings: current }
    if (!agent || agent.session.id !== request.source) refusal('calling agent mismatch')
    if (!current.enabled && request.action === 'list') return { settings: current, items: [] }
    if (!current.enabled) refusal('thread messaging disabled')
    if (request.action === 'wait' && !ctx.get('sessions')?.get(SessionId(request.target))) return { settings: current }
    const directory = request.action === 'list'
      ? await ctx.sessionReferenceResolver.listCandidates(agent, request.query, 51, signal) : []
    signal.throwIfAborted()
    const targets = request.action !== 'list'
      ? new Map([[SessionId(request.target), request.target]])
      : new Map(directory.map(item => [item.sessionId, item.displayTitle || item.label]))
    const ids = new Set([request.source, ...targets.keys()])
    const rows = await this.localRows(ids, signal, request.action === 'wait')
    signal.throwIfAborted()
    if (isCollaborationRequired(ctx) || ctx.get('gatewayRuntime') !== undefined) refusal('authority changed')
    const policy = preferences.get()
    const writable = (row: LocalRow) => row.origin !== 'subagent' && row.executionRestriction === undefined
      && row.projectId === undefined && !ctx.workspaceRegistry.isArchived(row.sessionId)
    const origin = rows.find(row => row.sessionId === request.source)
    if (!policy.enabled || origin === undefined || !writable(origin)) refusal('source session ineligible')
    const projects = this.placements(ids)
    const project = projects.get(request.source)
    const items: NonNullable<AgentResult['items']> = []
    for (const row of rows) {
      if (row.sessionId === request.source || row.blank) continue
      const title = targets.get(row.sessionId)
      if (title === undefined || !writable(row)) continue
      const destination = projects.get(row.sessionId)
      if (!policy.crossProject && (project === null || destination === null
        || project?.id !== destination?.id || row.sshTarget !== origin.sshTarget
        || project === undefined && (!origin.cwd || row.cwd !== origin.cwd))) continue
      if (request.action !== 'list') {
        const identity = JSON.stringify([request.source, request.target, request.requestId])
        const digest = createHash('sha256').update(identity).digest('hex')
        if (request.action === 'wait') {
          const changed = new AbortController()
          const stop = preferences.watch(() => { changed.abort() })
          const archive = ctx.on('workspace/archive-changed', (_snapshot, id) => {
            if (id === undefined || ids.has(id)) changed.abort()
          })
          const placement = ctx.on('workspace/catalog-changed', (change) => {
            if (policy.crossProject || change?.kind === 'unchanged') return
            if (change?.kind === 'workspace') {
              for (const id of ids) {
                const previous = projects.get(id)?.id === change.workspaceId
                if (previous !== ctx.workspaceRegistry.hasSession(change.workspaceId, id)) changed.abort()
              }
              return
            }
            // An order change can remove a Workspace. Renames and unrelated changes preserve access.
            const current = this.placements(ids)
            for (const id of ids) if (current.get(id) !== projects.get(id)) changed.abort()
          })
          const active = AbortSignal.any([signal, changed.signal])
          try {
            const { result } = await ctx.apiProxy.sessions.promptStatus({
              rpcId: RpcId(randomUUID()), payload: { sessionId: row.sessionId, requestId: RpcId('thread-message-NEW_TASK-' + digest),
                watch: { timeoutMs: request.timeoutMs, ...request.afterCursor === undefined ? {} : { afterCursor: request.afterCursor } } },
            }, active)
            active.throwIfAborted()
            if (!result.ok || isCollaborationRequired(ctx) || ctx.get('gatewayRuntime') !== undefined
              || ctx.workspaceRegistry.isArchived(row.sessionId)
              || ctx.workspaceRegistry.isArchived(request.source)) refusal('wait status unavailable')
            return { settings: policy, ...result.value.progress ? { progress: result.value.progress } : {} }
          } finally {
            placement()
            archive()
            stop()
          }
        }
        if (!delivery) refusal('missing delivery route')
        const sign = (from: string, to: string, id: string, step: number, hash: string) =>
          createHmac('sha256', this.replyKey).update(JSON.stringify([from, to, id, step, hash])).digest('base64url')
        if (delivery.kind === 'reply' && delivery.signature !== sign(
          request.target, request.source, request.requestId, delivery.step, delivery.bodyHash,
        )) refusal('invalid reply signature')
        const step = delivery.kind === 'task' ? 1 : delivery.step + 1
        const type = step % 2 === 1 ? 'NEW_TASK' : 'MESSAGE'
        // The inbox compares content separately. A second answer cannot fork the exchange by changing its text.
        const requestId = RpcId('thread-message-' + type + '-' + digest)
        const signature = sign(request.source, request.target, digest, step, createHash('sha256').update(request.message).digest('hex'))
        const text = instruction(type, digest)
          + '\n' + JSON.stringify({ type, source: request.source, step, signature }) + '\nPayload:\n'
        const receipt = await ctx.apiProxy.sessions.prompt({
          rpcId: RpcId('thread-message-' + randomUUID()),
          payload: { sessionId: row.sessionId, mode: type === 'NEW_TASK' ? 'queue' : request.mode, durable: true, requestId,
            content: [{ type: 'text', text }, { type: 'text', text: request.message }] },
        })
        if (!receipt.result.ok) refusal('target prompt refused')
        return { settings: policy, accepted: true }
      }
      items.push({ id: row.sessionId, title, project: destination?.title || row.cwd || 'Local' })
      if (items.length === 50) break
    }
    if (request.action !== 'list') refusal('target session ineligible')
    return { settings: policy, items, truncated: directory.length > 50 }
  }

  /** A second matching Workspace leaves the Session ambiguous for same-project access. */
  private placements(ids: ReadonlySet<SessionId>): Map<SessionId, Workspace | null> {
    const registry = this.ctx.workspaceRegistry
    const projects = new Map<SessionId, Workspace | null>()
    for (const workspace of registry.list()) {
      for (const id of ids) {
        if (registry.hasSession(workspace.id, id)) projects.set(id, projects.has(id) ? null : workspace)
      }
    }
    return projects
  }

  /** Use the catalog only when the two endpoints cannot establish their own visibility. */
  private async localRows(ids: ReadonlySet<SessionId>, signal: AbortSignal, liveOnly: boolean): Promise<LocalRow[]> {
    const { ctx } = this
    const rows: LocalRow[] = []
    const sessions = ctx.get('sessions')
    const admission = ctx.get('agentExecutionAdmission')
    for (const id of ids) {
      const session = sessions?.get(id)
      let header = session?.header
      let metadata = session && ctx.sessionProjections.stateOf(session, 'sessionListMetadata')
      if (liveOnly && (!header || !metadata)) refusal('target session not live')
      if (!session && ids.size === 2) {
        // A nonblank checkpoint is monotonic. A blank prefix cannot exclude later materialization.
        header = await ctx.get('sessionPersistence')?.readHeader(id, signal)
        signal.throwIfAborted()
        if (header && !header.isSeeded && header.cwd !== undefined) {
          const snapshot = ctx.get('sessionProjectionCache')?.cachedSnapshot(header, SessionLogOffset(0), ['sessionListMetadata'])
          const hint = snapshot?.values.sessionListMetadata
          if (hint?.blank === false) metadata = hint
        }
      }
      if (!header || !metadata) {
        const { result } = await ctx.apiProxy.sessions.list({ rpcId: RpcId(randomUUID()), payload: {} })
        if (!result.ok) refusal('session list unavailable')
        return result.value.items
      }
      const restriction = admission?.restriction(id)
      rows.push({ ...header, sessionId: id, blank: metadata.blank,
        ...restriction === undefined ? {} : { executionRestriction: restriction.code } })
    }
    return rows
  }
}
