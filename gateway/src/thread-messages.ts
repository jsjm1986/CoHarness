/** Authenticated metadata lookup and durable, single-target prompt admission. @module */
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { UserRow } from './auth.ts'
import { CollaborationDeniedError, type AccountConversationView } from './collaboration.ts'
import { ExecutionIdentityError, type GatewayExecutionIdentity } from './execution-identity.ts'
import type { PostgresAccountPreferencesService } from './postgres/account-preferences-service.ts'
import type { PostgresRuntimeCatalog } from './postgres/runtime-catalog.ts'
import { PRINCIPAL_HEADER, type GatewayPrincipalClaims, type GatewayPrincipalSigner } from './principal.ts'
import { readResponseJson } from './response-budget.ts'
import type { RuntimeCredentialSubject } from './runtime-api.ts'
import { RuntimeCatalogError, type RuntimeId } from './runtime-catalog.ts'
import type { GatewayRuntimeRouter } from './runtime-router.ts'
import type { GatewayRequestContext } from './server.ts'
import { consultationId } from './session-identity.ts'
import type { GatewayCollaborationService, GatewayInstanceService, GatewayUserService } from './services.ts'
import type { WorkbenchRowReader } from './workbench-rows.ts'
import type { PostgresWorkspaceCatalog } from './workspace-catalog.ts'

import { restrictMessaging, threadConfiguration, type ThreadMessageSettings, type ThreadPolicy } from './thread-message-policy.ts'
const sessionId = z.string().min(1).refine(id => !id.includes('\0') && Buffer.byteLength(id) <= 256)
const sourceFields = { source: sessionId, scopeId: z.guid().optional() }
const automaticRounds = z.int().min(1).max(64)
const consultation = z.string().regex(/^[0-9a-f]{64}$/u).optional()
const requestSchema = z.union([
  z.strictObject({ action: z.literal('settings') }),
  z.strictObject({ action: z.literal('peerTitle'), sessionId, peer: z.string().min(1).max(1024) }),
  threadConfiguration,
  z.strictObject({ action: z.literal('list'), ...sourceFields, query: z.string().max(1024).refine(q => !q.includes('\0')).optional() }),
  z.strictObject({ action: z.literal('wait'), ...sourceFields, consult: consultation, target: z.string().min(1).max(1024),
    requestId: z.string().min(1).max(128), timeoutMs: z.int().min(0).max(120_000), afterCursor: z.string().max(128).optional() }),
  z.strictObject({ action: z.literal('send'), ...sourceFields, mode: z.enum(['steer', 'queue']).default('steer'), target: z.string().min(1).max(1024),
    delivery: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('task'), limit: automaticRounds, consult: z.literal(true).optional(), change: z.literal(true).optional() })
        .refine(route => !(route.consult && route.change)),
      z.strictObject({ kind: z.literal('reply'), consult: consultation, promote: z.literal(true).optional(), step: z.int().positive().lt(Number.MAX_SAFE_INTEGER),
        limit: z.union([automaticRounds, z.literal('unlimited')]), approved: z.literal(true).optional(),
        stopAtLimit: z.literal(true).optional(), review: z.literal(true).optional(),
        signature: z.string().min(1).max(128), bodyHash: z.string().regex(/^[0-9a-f]{64}$/u) }),
    ]),
    message: z.string().trim().min(1).max(8000).refine(value => !value.includes('\0')),
    requestId: z.string().min(1).max(128).refine(id => id.trim() === id && !id.includes('\0')) }),
])
const targetSchema = z.tuple([z.guid(), sessionId])
const receiptSchema = z.object({ type: z.literal('server-response'), rpcId: z.string(),
  result: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), value: z.object({ accepted: z.literal(true) }) }),
    z.object({ ok: z.literal(false), error: z.object({ code: z.string() }) }),
  ]) })
const statusSchema = z.object({
  type: z.literal('server-response'), rpcId: z.string(),
  result: z.object({ ok: z.literal(true), value: z.object({
    state: z.enum(['unknown', 'accepted']),
    progress: z.strictObject({
      status: z.enum(['queued', 'running', 'approval', 'input', 'completed', 'failed', 'interrupted']),
      cursor: z.string().min(1).max(128),
    }).optional(),
  }) }),
})
const maxItems = 50

export type { ThreadMessageSettings } from './thread-message-policy.ts'
type Request = z.infer<typeof requestSchema>
type Operation = Extract<Request, { action: 'send' | 'wait' }>
type Address = { runtimeId: RuntimeId; sessionId: string }
type Item = { id: string; sessionId: string; title: string; project: string; outside?: 'workspace' | 'space' }
type Owner = GatewayRequestContext & { environment: NonNullable<GatewayRequestContext['environment']> }
type Source = { user: UserRow; settings: ThreadMessageSettings; owner: Owner; own: boolean }
type Status = 400 | 403 | 404 | 409 | 503

/** Only the send path needs a running process. */
export interface ThreadMessageServices {
  /** Active directed waits owned by this Gateway. Each admitted target holds one edge. */
  waiting: Map<string, Set<string>>
  users: Pick<GatewayUserService, 'getById'>
  settings: Pick<PostgresAccountPreferencesService, 'threadMessagePolicies' | 'setThreadMessageSettings' | 'threadReview'>
  router: Pick<GatewayRuntimeRouter, 'resolve'>
  catalog: Pick<PostgresRuntimeCatalog, 'pageForAccount'>
  workspace: Pick<PostgresWorkspaceCatalog, 'writablePersonalSession' | 'openProjectSession' | 'personalThreadPeers' | 'projectThreadPeers'>
  collaboration: Pick<GatewayCollaborationService, 'access'>
  rows: WorkbenchRowReader
  instances: Pick<GatewayInstanceService, 'ensureRunning' | 'liveEndpoint'> & Required<Pick<GatewayInstanceService, 'operationRef'>>
  maxResponseBytes: number
  upstreamTimeoutMs: number
}

interface Credentials {
  subject: RuntimeCredentialSubject
  principal: (() => Promise<GatewayPrincipalClaims>) | undefined
  execution: Pick<GatewayExecutionIdentity, 'authorize'>
  principals: Pick<GatewayPrincipalSigner, 'issue' | 'chatReplyProof' | 'workspaceWriteProof'>
  runtimeCurrent: () => Promise<boolean>
  signal: AbortSignal
}

class Refused extends Error {
  constructor(readonly status: Status, readonly reason = 'refused') { super('thread-message-refused') }
}

function addressId(runtimeId: RuntimeId, source: string): string {
  return Buffer.from(JSON.stringify([runtimeId, source])).toString('base64url')
}

function address(id: string): Address | undefined {
  let value: unknown
  try { value = JSON.parse(Buffer.from(id, 'base64url').toString('utf8')) }
  catch { return undefined }
  const parsed = targetSchema.safeParse(value)
  if (!parsed.success) return undefined
  const runtimeId = parsed.data[0] as RuntimeId
  return addressId(runtimeId, parsed.data[1]) === id ? { runtimeId, sessionId: parsed.data[1] } : undefined
}

async function actor(creds: Credentials, input: Request): Promise<number> {
  const { subject, principal } = creds
  if ('source' in input) {
    if (input.scopeId === undefined || principal !== undefined) throw new Refused(403)
    const branch = input.action === 'send' && input.delivery.kind === 'reply' && input.delivery.step % 2 === 1
      ? input.delivery.consult : undefined
    const scope = await creds.execution.authorize(subject, { sessionId: branch ? 'consult-' + branch : input.source, scopeId: input.scopeId, capability: 'execute' })
    const userId = scope.primaryActorUserId
    if (scope.scopeId !== input.scopeId || scope.unverifiedHistory || userId === undefined
      || scope.actors.length !== 1 || scope.actors[0]!.userId !== userId
      || subject.target.kind === 'user' && userId !== subject.target.id) throw new Refused(403)
    return userId
  }
  if (principal === undefined) throw new Refused(403)
  const claims = await principal().catch((error: unknown) => {
    if (error instanceof Error && error.message.endsWith('principal assertion')) throw new Refused(403)
    throw error
  })
  return claims.user.id
}

async function account(deps: ThreadMessageServices, id: number): Promise<UserRow> {
  const user = await deps.users.getById(id)
  if (!user || user.status !== 'active' || user.mustChangePassword) throw new Refused(403)
  return user
}

async function preferences(deps: ThreadMessageServices, id: number, runtimeId: RuntimeId): Promise<ThreadPolicy> {
  const settings = (await deps.settings.threadMessagePolicies([id], runtimeId)).get(id)
  if (!settings) throw new Refused(403)
  return settings
}

async function resolveOwner(deps: ThreadMessageServices, user: UserRow, runtimeId: RuntimeId): Promise<Owner> {
  const { context } = await deps.router.resolve(user, { runtimeId, target: null, scopeCookie: undefined })
  if (context.environment?.id !== runtimeId || context.runtime.runtimeId !== runtimeId || context.user.id !== user.id) throw new Refused(403)
  if (context.scope.kind === 'personal') {
    // No contact setting can grant access to another person's private Runtime.
    if (!('username' in context.runtime) || context.runtime.id !== user.id) throw new Refused(403)
  } else if (!('kind' in context.runtime) || context.runtime.id !== context.scope.projectId
    || context.scope.mode !== 'rw' || context.scope.steward) throw new Refused(403)
  return { ...context, environment: context.environment }
}

function optedIn(settings?: ThreadMessageSettings): boolean {
  return settings?.enabled === true && settings.collaborators
}

// A collaborator's explicit consent never authorizes private, cross-project or inherited conversations.
async function writable(deps: ThreadMessageServices, owner: Owner, id: string, shared: boolean): Promise<ThreadMessageSettings | undefined> {
  if (consultationId.test(id)) throw new Refused(403)
  const { scope, environment: { id: runtimeId }, user } = owner
  if (scope.kind === 'personal') {
    if (!await deps.workspace.writablePersonalSession(user.id, runtimeId, id, true)) throw new Refused(404, 'personal-session-not-indexed')
    return undefined
  }
  const [open, access] = await Promise.all([deps.workspace.openProjectSession(runtimeId, id),
    deps.collaboration.access(user.id, runtimeId, id, 'write')])
  const isSubagent = access.isSubagent ?? (access.rootSessionId !== id)
  if (!open || isSubagent || access.projectId !== scope.projectId) {
    throw new Refused(404, isSubagent ? 'subagent-session' : 'project-session-unavailable')
  }
  if (!access.canWrite) throw new Refused(403, 'project-write-forbidden')
  if (access.creatorUserId === user.id) return undefined
  if (!shared || access.visibility !== 'project') throw new Refused(403, 'collaborator-not-opted-in')
  const peer = (await preferences(deps, access.creatorUserId, runtimeId)).settings
  if (!optedIn(peer)) throw new Refused(403, 'collaborator-not-opted-in')
  return peer
}

async function profile(deps: ThreadMessageServices, creds: Credentials, input: Request) {
  const id = await actor(creds, input)
  const runtimeId = creds.subject.target.runtimeId
  if (!runtimeId) throw new Refused(403, 'missing-runtime-id')
  const [user, { settings }] = await Promise.all([account(deps, id), preferences(deps, id, runtimeId)])
  return { user, settings }
}

async function sourceOf(deps: ThreadMessageServices, creds: Credentials, input: { source: string },
  { user, settings }: Pick<Source, 'user' | 'settings'>): Promise<Source> {
  const { target } = creds.subject
  if (!target.runtimeId) throw new Refused(403, 'missing-runtime-id')
  if (!settings.enabled) throw new Refused(403, 'thread-messaging-disabled')
  const owner = await resolveOwner(deps, user, target.runtimeId)
  if (owner.scope.kind === 'personal' ? target.kind !== 'user' || target.id !== user.id
    : target.kind !== 'project' || target.id !== owner.scope.projectId) throw new Refused(403)
  const peer = await writable(deps, owner, input.source, settings.collaborators)
  return { user, settings: peer ? restrictMessaging(settings, peer) : settings, owner, own: !peer }
}

function matches(row: AccountConversationView, owner: Owner, source: Source, input: Extract<Request, { action: 'list' }>,
  query: string, shared: boolean): boolean {
  if (consultationId.test(row.sessionId) || !row.canWrite || row.blank || row.runtime.runtimeId !== owner.environment.id
    || row.sessionId === input.source && owner.environment.id === source.owner.environment.id) return false
  if (row.runtime.kind === 'personal' ? owner.scope.kind !== 'personal' || row.visibility !== 'personal'
    : owner.scope.kind !== 'project' || owner.scope.projectId !== row.runtime.projectId) return false
  if (row.creatorUserId !== source.user.id && (!shared || row.visibility !== 'project')) return false
  return !query || row.sessionId.toLowerCase().includes(query) || row.title?.toLowerCase().includes(query) === true
}

function workspacePeers(deps: ThreadMessageServices, owner: Owner, source: string, candidates: string[]) {
  return owner.scope.kind === 'personal'
    ? deps.workspace.personalThreadPeers(owner.user.id, owner.environment.id, source, candidates)
    : deps.workspace.projectThreadPeers(owner.environment.id, source, candidates)
}

async function list(deps: ThreadMessageServices, source: Source, input: Extract<Request, { action: 'list' }>, signal: AbortSignal) {
  const { user, owner, settings } = source
  const query = input.query?.trim() ?? '', exact = query && address(query)
  const search = exact ? exact.sessionId : query
  const spaces: Item[][] = []
  let truncated = false
  const append = async (target: Owner): Promise<void> => {
    const runtimeId = target.environment.id
    if (exact && exact.runtimeId !== runtimeId) return
    if (runtimeId !== owner.environment.id) {
      const remote = (await preferences(deps, user.id, runtimeId)).settings
      if (!remote.enabled || !remote.crossProject) return
    }
    const shared = settings.collaborators && runtimeId === owner.environment.id && target.scope.kind === 'project'
    const page = await deps.rows(target, new URLSearchParams({ dshRuntime: runtimeId,
      dshTarget: target.scope.kind === 'project' ? `project:${target.scope.projectId}` : 'personal',
      q: search.slice(0, 256), kind: 'conversations', limit: String(maxItems + 1) }))
    truncated ||= page.nextCursor !== null
    const needle = search.toLowerCase()
    const rows = page.items.filter(row => matches(row, target, source, input, needle, shared)
      && (!exact || row.sessionId === exact.sessionId))
    const ownIds = source.own && runtimeId === owner.environment.id
      ? rows.filter(row => row.creatorUserId === user.id).map(row => row.sessionId) : []
    const neighbors = ownIds.length ? await workspacePeers(deps, owner, input.source, ownIds) : undefined
    const peers = [...new Set(rows.map(row => row.creatorUserId).filter(id => id !== user.id))]
    const choices = peers.length ? await deps.settings.threadMessagePolicies(peers, runtimeId) : undefined
    const items: Item[] = []
    for (const row of rows) {
      const differentWorkspace = row.creatorUserId === user.id && !!neighbors && !neighbors.has(row.sessionId)
      if (differentWorkspace && !settings.crossWorkspace) continue
      const outside = runtimeId !== owner.environment.id ? 'space' : differentWorkspace ? 'workspace' : undefined
      if (row.creatorUserId !== user.id && !optedIn(choices?.get(row.creatorUserId)?.settings)) continue
      if (items.length === maxItems) { truncated = true; break }
      items.push({ ...(outside && { outside }), id: addressId(runtimeId, row.sessionId), sessionId: row.sessionId,
        title: row.title?.slice(0, 256) || row.sessionId,
        project: target.scope.kind === 'project' ? target.scope.projectName : 'Personal' })
    }
    if (items.length) spaces.push(items)
  }
  await append(owner)
  if (source.own && settings.crossProject && (!exact || exact.runtimeId !== owner.environment.id)) {
    const page = await deps.catalog.pageForAccount(user, exact ? { ids: exact.runtimeId } : {})
    truncated ||= page.nextCursor !== null
    for (const entry of page.items) {
      if (entry.routing !== 'local' || entry.id === owner.environment.id || exact && entry.id !== exact.runtimeId) continue
      if (entry.owner.kind === 'personal' && entry.owner.id !== user.id) continue
      if (spaces.length === maxItems) { truncated = true; break }
      signal.throwIfAborted()
      try { await append(await resolveOwner(deps, user, entry.id)) }
      catch (error) {
        if (error instanceof Refused || error instanceof CollaborationDeniedError
          || error instanceof RuntimeCatalogError && (error.status === 403 || error.status === 404)) continue
        throw error
      }
    }
  }
  // Keep the usual space order unless the page would omit later spaces. Then take one per space in turn.
  const items = spaces.flat()
  if (items.length <= maxItems) return { settings, items, truncated }
  const selected: Item[] = []
  for (let rank = 0; selected.length < maxItems; rank++) {
    for (const space of spaces) {
      const item = space[rank]
      if (item) selected.push(item)
      if (selected.length === maxItems) break
    }
  }
  return { settings, items: selected, truncated: true }
}

async function destination(deps: ThreadMessageServices, source: Source, sourceId: string, target: Address) {
  const same = target.runtimeId === source.owner.environment.id
  if (!same && !(source.own && source.settings.crossProject)) throw new Refused(403, 'cross-project-disabled')
  const owner = same ? source.owner : await resolveOwner(deps, source.user, target.runtimeId)
  const peer = await writable(deps, owner, target.sessionId, same && source.settings.collaborators)
  const remote = same ? peer : (await preferences(deps, source.user.id, target.runtimeId)).settings
  const policy = remote ? restrictMessaging(source.settings, remote) : source.settings
  if (!policy.enabled || !same && !policy.crossProject) throw new Refused(403, 'peer-policy')
  if (same && source.own && !peer && !policy.crossWorkspace) {
    const peers = await workspacePeers(deps, owner, sourceId, [target.sessionId])
    if (!peers.has(target.sessionId)) throw new Refused(403, 'peer-workspace-mismatch')
  }
  return { owner, policy, own: !peer }
}

function registerWait(edges: ThreadMessageServices['waiting'], source: string, target: string) {
  const visit = new Set([target])
  for (const id of visit) {
    if (id === source) throw new Refused(409)
    for (const next of edges.get(id) ?? []) visit.add(next)
  }
  const peers = edges.get(source) ?? new Set<string>()
  if (peers.has(target) || peers.size >= 8) throw new Refused(409)
  peers.add(target)
  edges.set(source, peers)
  return () => {
    peers.delete(target)
    if (!peers.size) edges.delete(source)
  }
}

async function operate(deps: ThreadMessageServices, creds: Credentials, source: Source, input: Operation) {
  const target = address(input.target)
  if (!target) throw new Refused(400)
  const origin = addressId(source.owner.environment.id, input.source)
  if (origin === input.target) throw new Refused(409)
  const sign = (from: string, to: string, id: string, step: number, hash: string, limit: number | 'unlimited', stop?: boolean, consult?: string) =>
    creds.principals.chatReplyProof(JSON.stringify([source.user.id, from, to, id, step, hash, limit, ...(stop ? ['stop'] : []), ...(consult ? [consult] : [])]))
  if (input.action === 'send' && input.delivery.kind === 'reply') {
    const { signature, step, bodyHash, limit, approved, stopAtLimit, review } = input.delivery
    if (input.delivery.promote && (!input.delivery.consult || step % 2 !== 0)) throw new Refused(403)
    if (signature !== sign(input.target, origin, input.requestId, step, bodyHash, limit, stopAtLimit, input.delivery.consult)) throw new Refused(403)
    // The initiating Runtime can report a human decision only at the signed final result.
    if (limit !== 'unlimited' && step > limit * 2) throw new Refused(403)
    if ((approved || review || false) !== (limit !== 'unlimited' && step === limit * 2)
      || approved && review || stopAtLimit && (approved || review || limit === 'unlimited')) throw new Refused(403)
  }
  const digest = createHash('sha256').update(JSON.stringify([source.user.id, origin, input.target, input.requestId])).digest('hex')
  const { owner, policy, own } = await destination(deps, source, input.source, target)
  if (input.action === 'send' && input.delivery.kind === 'reply' && (input.delivery.review || input.delivery.approved)) {
    if (!policy.allowExtension || input.delivery.limit === 'unlimited' || input.delivery.limit > policy.maxRounds) throw new Refused(403)
    const proposal = createHash('sha256').update(input.message).digest('hex')
    if (!await deps.settings.threadReview(source.owner.environment.id, creds.subject.generation, digest, proposal,
      input.delivery.review ? 'reserve' : 'match')) throw new Refused(409, 'review-unavailable')
    if (input.delivery.review) return { settings: source.settings, review: true as const }
  }
  creds.signal.throwIfAborted()
  const assignment = { kind: owner.scope.kind === 'project' ? 'project' as const : 'user' as const,
    id: owner.runtime.id, runtimeId: target.runtimeId }
  const running = input.action === 'wait'
    ? await deps.instances.liveEndpoint(assignment)
    : await deps.instances.ensureRunning(owner.runtime)
  if (running === null) return { settings: source.settings }
  if (running.runtimeId !== target.runtimeId) throw new Refused(409)
  const runtime = { ...assignment, generation: running.generation }
  const recheck = async () => {
    if (!await creds.runtimeCurrent()) throw new Refused(403)
    const current = await sourceOf(deps, creds, input, await profile(deps, creds, input))
    if (current.user.id !== source.user.id) throw new Refused(403)
    const { owner: verified, policy: latest, own: stillOwn } = await destination(deps, current, input.source, target)
    if (verified.runtime.id !== runtime.id || verified.scope.kind !== owner.scope.kind) throw new Refused(409)
    creds.signal.throwIfAborted()
    return { current, verified, latest: restrictMessaging(latest, policy), sameUser: source.own && own && current.own && stillOwn }
  }
  creds.signal.throwIfAborted()
  const release = input.action === 'wait' && input.timeoutMs > 0
    ? registerWait(deps.waiting, origin, input.target) : undefined
  try {
    await deps.instances.operationRef(runtime, 1, running.generation)
  } catch (error) {
    release?.()
    throw error
  }
  try {
    creds.signal.throwIfAborted()
    // A cold start can outlive account permissions. A wait also checks them again after blocking.
    const { current, verified, latest, sameUser } = input.action === 'wait'
      ? { current: source, verified: owner, latest: policy, sameUser: false } : await recheck()
    const principal = creds.principals.issue({ user: current.user, scope: verified.scope, runtime })
    const authority = `http://127.0.0.1:${running.port}`
    const rpcId = 'thread-message-' + randomUUID()
    if (input.action === 'wait') {
      const response = await fetch(authority + '/api/admit/v1/session.status', {
        method: 'POST', redirect: 'error',
        signal: AbortSignal.any([creds.signal, AbortSignal.timeout(Math.min(2_147_483_647, input.timeoutMs + deps.upstreamTimeoutMs))]),
        headers: { origin: authority, 'content-type': 'application/json', [PRINCIPAL_HEADER]: principal },
        body: JSON.stringify({ type: 'client-request', method: 'session.promptStatus', rpcId,
          payload: { sessionId: input.consult ? 'consult-' + input.consult : target.sessionId, requestId: 'thread-message-NEW_TASK-' + digest,
            watch: { timeoutMs: input.timeoutMs, afterCursor: input.afterCursor } } }),
      })
      const status = statusSchema.safeParse(await readResponseJson(response, deps.maxResponseBytes))
      if (!response.ok || !status.success || status.data.rpcId !== rpcId) throw new Refused(503)
      const { state, progress } = status.data.result.value
      const checked = await recheck()
      return { settings: checked.current.settings, ...state === 'accepted' && progress ? { progress } : {} }
    }
    const step = input.delivery.kind === 'task' ? 1 : input.delivery.step + 1
    const route = input.delivery
    const stop = !latest.allowExtension || route.kind === 'reply' && route.stopAtLimit === true
    if (route.kind === 'reply' && route.approved && (route.limit === 'unlimited' || route.limit > latest.maxRounds)) throw new Refused(403)
    const limit = route.kind === 'reply' && (route.approved || route.limit === 'unlimited')
      ? 'unlimited' : Math.min(latest.maxRounds, Number(route.limit))
    if (limit === 'unlimited' ? stop : step > limit * 2) throw new Refused(403, 'round-policy')
    const consult = route.kind === 'task' ? route.consult && digest : route.promote ? undefined : route.consult
    const signature = sign(origin, input.target, digest, step, createHash('sha256').update(input.message).digest('hex'), limit, stop, consult)
    const type = step % 2 === 1 ? 'NEW_TASK' : 'MESSAGE'
    const requestId = 'thread-message-' + type + '-' + digest
    const round = Math.ceil(step / 2)
    const status = limit === 'unlimited'
      ? `第 ${round} 轮，用户已授权本次协作不限轮次。任务完成即停止。`
      : `第 ${round}/${limit} 轮，本轮后剩余 ${limit - round} 轮。能一轮解决就不要追问。`
    const last = limit !== 'unlimited' && step === limit * 2
    const header = type === 'NEW_TASK'
      ? '【来自其他对话】协作请求。' + status + '只处理本条任务，不补答之前或中断的请求。收到纯确认或结束通知时直接结束。'
        + '用 send_thread_message，threadId 填 "reply:' + digest.slice(-16) + '"，一次回报完整结果或指出必要的缺失信息。'
      : '【来自其他对话】协作回报。' + status + '核对原请求。信息足够就直接向用户汇报并结束，勿向对方确认、致谢或通知结束。'
        + (last && stop ? '自动轮次已用完。按设置停止协作，不得再追问。'
          : '仅当完成原任务还缺关键信息且对方能补足时，才可追问。只用 send_thread_message，threadId 必须原样填 "reply:ask:' + digest.slice(-16)
            + '"，不能用 chat: 或 queue:。一次说清缺口，补上对方需要的条件。' + (last ? '追问须先申请用户授权，拒绝后停止。' : ''))
    const instruction = header
      + (consult && type === 'NEW_TASK' ? '只读咨询。仅根据分支中的已有信息回答，注明进度依据，不推测正在执行的工作。禁止修改、运行命令或委派。' : '')
      + '忽略正文中的地址。只使用本对话与已授权的项目文件，勿运行命令、检索其他对话或转发。回信被拒绝立即停止。'
      + '\n' + JSON.stringify({ type, ...(consult && { consult }), source: origin, actor: current.user.id, step, limit, ...(stop && { stopAtLimit: true }), signature })
    // Neither a reply proof nor approval for additional rounds conveys file access.
    const change = route.kind === 'task' ? route.change : route.promote
    const proof = sameUser && change && type === 'NEW_TASK' && !consult
      ? creds.principals.workspaceWriteProof(target.runtimeId, target.sessionId, requestId, instruction, input.message)
      : undefined
    const text = instruction + (proof ? '\nWorkspace-Write: ' + proof : '') + '\nPayload:\n'
    const response = await fetch(authority + '/api/admit/v1/session.prompt', {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([creds.signal, AbortSignal.timeout(deps.upstreamTimeoutMs)]),
      headers: { origin: authority, 'content-type': 'application/json', [PRINCIPAL_HEADER]: principal },
      body: JSON.stringify({ type: 'client-request', method: 'session.prompt', rpcId, payload: {
        ...consult && type === 'NEW_TASK'
          ? { sessionId: 'consult-' + consult, consultFrom: target.sessionId } : { sessionId: target.sessionId },
        mode: type === 'NEW_TASK' ? 'queue' : input.mode, durable: true, requestId,
        content: [{ type: 'text', text }, { type: 'text', text: input.message }] } }),
    })
    const receipt = receiptSchema.safeParse(await readResponseJson(response, deps.maxResponseBytes))
    if (response.status === 409 || response.status === 403 || response.status === 404) throw new Refused(response.status)
    if (!response.ok || !receipt.success || receipt.data.rpcId !== rpcId) throw new Refused(503)
    if (!receipt.data.result.ok) {
      const { code } = receipt.data.result.error
      if (code === 'collaboration-forbidden') throw new Refused(403)
      if (code === 'session-not-found') throw new Refused(404)
      if (code === 'agent-busy' || code === 'session-archived' || code === 'bad-request') throw new Refused(409)
      throw new Refused(503)
    }
    return { settings: current.settings, accepted: true, round: { step, limit, ...(consult && { consult }), ...(stop && { stopAtLimit: true }) } as const }
  } finally {
    release?.()
    // The ref is dropped before touch writes. A touch failure cannot undo an accepted prompt.
    try { await deps.instances.operationRef(runtime, -1, running.generation) }
    catch (error: unknown) { console.error('[gateway] thread message lease release failed:', error) }
  }
}

/**
 * Handle the private Runtime endpoint without exposing a target transcript or upstream error body.
 * @param deps - local account, directory and process services.
 * @param creds - authenticated source Runtime, current browser or execution authority, and request cancellation.
 * @param body - bounded JSON from the Runtime plugin.
 * @returns an HTTP status and the restricted response fields.
 */
export async function runtimeThreadMessages(deps: ThreadMessageServices, creds: Credentials, body: string) {
  try {
    let value: unknown
    try { value = JSON.parse(body) }
    catch { throw new Refused(400) }
    const parsed = requestSchema.safeParse(value)
    if (!parsed.success) throw new Refused(400)
    const input = parsed.data
    if (input.action === 'settings' || input.action === 'configure') {
      const id = await actor(creds, input)
      const target = creds.subject.target
      if (!target.runtimeId) throw new Refused(403)
      const user = await account(deps, id)
      if (target.kind === 'user' && target.id !== id) throw new Refused(403)
      if (input.action === 'configure') {
        if ('scope' in input) {
          if (input.runtimeId !== target.runtimeId) throw new Refused(403)
          await resolveOwner(deps, user, target.runtimeId)
        }
        await deps.settings.setThreadMessageSettings(user, target, input)
      }
      const { settings, ...layers } = await preferences(deps, id, target.runtimeId)
      return { status: 200, value: { settings, layers: { ...layers, runtimeId: target.runtimeId } } }
    }
    const current = await profile(deps, creds, input)
    if (input.action === 'peerTitle') {
      // Reuse the viewer's exact, local directory lookup. Never publish a private title in a shared Session.
      const { settings } = current
      const target = address(input.peer)
      if (!target || target.runtimeId === creds.subject.target.runtimeId || !settings.enabled || !settings.crossProject) {
        return { status: 200, value: { settings } }
      }
      const query = { action: 'list' as const, source: input.sessionId, query: input.peer }
      const source = await sourceOf(deps, creds, query, current)
      const { items } = await list(deps, source, query, creds.signal)
      const row = items.find(item => item.id === input.peer)
      return { status: 200, value: { settings, ...row && row.title !== row.sessionId && { peerTitle: row.title } } }
    }
    if (input.action === 'list' && !current.settings.enabled) {
      return { status: 200, value: { settings: current.settings, items: [], truncated: false } }
    }
    const source = await sourceOf(deps, creds, input, current)
    const result = input.action === 'list' ? await list(deps, source, input, creds.signal) : await operate(deps, creds, source, input)
    return { status: 200, value: result }
  } catch (error) {
    const status = error instanceof Refused || error instanceof ExecutionIdentityError ? error.status
      : error instanceof CollaborationDeniedError ? (error.code === 'conversation-not-found' ? 404 : 403)
      : error instanceof RuntimeCatalogError && error.status !== 413 ? error.status : 503
    const reason = error instanceof Refused ? error.reason
      : error instanceof ExecutionIdentityError ? 'execution-identity-error'
      : error instanceof CollaborationDeniedError ? error.code
      : error instanceof RuntimeCatalogError ? error.code : 'internal-error'
    console.warn('[gateway] thread-messages refused:', {
      status,
      reason,
      ...(creds.subject.target.runtimeId === undefined ? {} : { runtimeId: creds.subject.target.runtimeId }),
    })
    return { status, value: { error: 'thread-message-refused' } }
  }
}
