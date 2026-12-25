/**
 * JSON-RPC methods and notifications for out-of-process harness SDKs.
 * The surrounding context owns plugins, persistence, and configured adapters.
 *
 * @module @deepseek-ai/dsh-sdk-jsonrpc-server/server
 */

import { FiberState, type Context, type Fiber } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-mcp-manager'
import type {} from '@deepseek-ai/dsh-permission-presets'
import { resolveSessionPreset } from '@deepseek-ai/dsh-agent-preset-registry'
import { AsyncLocalStorage } from 'node:async_hooks'
import { resolve } from 'node:path'
import { QueryActivity } from './query-activity.ts'
import { SdkUserQuestionBridge } from './user-questions.ts'
import { queryCommand } from './query-input.ts'
import { queryCommandImages, queryContent } from './query-content.ts'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { admitEncodedImages, type EncodedImageAttachment, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { ReasoningEffortId, createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionLogOffset } from '@deepseek-ai/dsh-session'
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time'
import type { SubagentRunEndInfo } from '@deepseek-ai/dsh-subagent'
import * as LlmDeepSeek from '@deepseek-ai/dsh-llm-deepseek-api-key'
import type {
  ApprovalRequestParams,
  CommandExecution,
  InitializeParams,
  InitializeResult,
  JsonRpcTransportPeer,
  SdkEncodedImageBlock,
  SessionEventNotification,
  SessionQueryParams,
  SessionQueryResult,
  SessionPromptParams,
  SessionPromptResult,
  SessionResumeParams,
  SessionWaitParams,
  SessionWorkingDirectoryParams,
  SessionWorkingDirectoryResult,
  SessionWorkingDirectorySetParams,
  SubagentFinishedNotification,
  SubagentStartedNotification,
} from '@deepseek-ai/dsh-sdk-protocol'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-working-directory'

interface SessionRecord {
  handle: AgentHandle
  /** Latest live failure not superseded by a subsequently committed terminal. */
  failure: { readonly error: unknown; readonly atOffset: SessionLogOffset } | undefined
  /** When the registry dropped this Agent while the server still held its handle, and the first plugin unloading at that time. */
  disposal: { readonly at: Date; readonly origin: string | undefined } | undefined
}

/** A process event observed by the hosting plugin entry. */
export interface RuntimeProcessEvent {
  /** Event name and, for a failure, the first line of its message. */
  readonly description: string
  readonly at: Date
}

/** What the hosting plugin entry observes about the runtime that surrounds the server. */
export interface RuntimeObservation {
  /** Whether disposal of the whole runtime is in progress, which ends every plugin in the process. */
  unloading(): boolean
  /** The last process event recorded before that disposal began; an observation, not an established cause. */
  lastProcessEvent(): RuntimeProcessEvent | undefined
}

interface SessionAdmission {
  requests: number
  /** Fresh Agent opened to resolve the scoped command catalog. */
  candidate?: AgentHandle | undefined
  retirement?: Promise<void>
}

function encodedImage(block: SessionPromptParams['contentBlocks'][number]): block is SdkEncodedImageBlock {
  return block.type === 'image' && 'data' in block
}

async function durablePromptContent(ctx: Context, blocks: SessionPromptParams['contentBlocks']): Promise<ContentBlock[]> {
  const images = blocks.filter(encodedImage)
  if (images.length === 0) return blocks as ContentBlock[]
  const attachments = ctx.get('attachments')
  if (attachments === undefined) throw new Error('SDK image prompt requires an attachment store')
  const refs = await admitEncodedImages(attachments, images.map((image): EncodedImageAttachment => ({
    data: image.data,
    mediaType: image.mimeType,
    ...image.name === undefined ? {} : { name: image.name },
  })))
  let next = 0
  return blocks.map(block => encodedImage(block)
    ? { type: 'image', attachment: refs[next++] as ImageAttachmentRef }
    : block)
}

/** Deployment-specific status mapping for SDK turn and subagent outcomes. */
export interface HarnessSdkJsonRpcServerOptions {
  /** Report max-token termination as an accepted result instead of an infrastructure error. */
  maxTokensAsSuccess?: boolean
  /** Runtime state that a liveness failure reports; without it the failure makes no statement about the runtime. */
  runtime?: RuntimeObservation
  /** Longest `initialize` wait, in milliseconds, for startup work that finishes after Loader settlement; omission or `0` skips it. */
  startupWaitMs?: number
  /** Maximum live SDK sessions retained by one runtime. */
  maxSessions?: number
  /** Maximum UTF-8 bytes and number of blocks accepted by one prompt. */
  maxPromptBytes?: number
  maxPromptBlocks?: number
}

const DEFAULT_MAX_SESSIONS = 1_000
const DEFAULT_MAX_PROMPT_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_PROMPT_BLOCKS = 1_000

function successStatus(reason: string, options: HarnessSdkJsonRpcServerOptions): 'ok' | 'error' {
  if (reason === 'completed') return 'ok'
  return reason === 'max-tokens' && options.maxTokensAsSuccess === true ? 'ok' : 'error'
}

/**
 * SDK server over one booted harness context and transport peer. Construction
 * subscribes to session, agent, and subagent lifecycle events until shutdown;
 * reinitialization is unsupported.
 */
export class HarnessSdkJsonRpcServer {
  private cwd = process.cwd()
  private provider = 'deepseek-official'
  private model = 'deepseek-official'
  private reasoningEffort: ReturnType<typeof ReasoningEffortId> | undefined
  private maxTokens: number | undefined
  private llmFiber: { dispose(): Promise<void> } | undefined
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly unloading = new Set<Fiber>()
  private unloadOrigin: string | undefined
  private readonly sessionCreations = new Map<string, Promise<SessionRecord>>()
  private readonly sessionAdmissions = new Map<string, SessionAdmission>()
  private readonly commandTasks = new Set<Promise<CommandExecution | undefined>>()
  private readonly queryActivities = new Set<QueryActivity>()
  private readonly commandInvocation = new AsyncLocalStorage<symbol>()
  private readonly goalLifetime: { dispose(): Promise<void> }
  private readonly disposers: (() => void)[] = []
  private shutdownTask: Promise<Record<string, never>> | undefined
  private shuttingDown = false
  private initialized = false
  private approvalRequests = false
  private readonly lifetime = new AbortController()
  private readonly userQuestions: SdkUserQuestionBridge
  private initializeTask: Promise<InitializeResult> | undefined
  private initialization: {
    cwd: string
    provider: string
    model: string
    reasoningEffort?: ReturnType<typeof ReasoningEffortId>
    maxTokens?: number
    approvalRequests: boolean
    userQuestions: boolean
  } | undefined
  private readonly maxSessions: number
  private readonly maxPromptBytes: number
  private readonly maxPromptBlocks: number

  constructor(
    private readonly ctx: Context,
    private readonly transport: JsonRpcTransportPeer,
    private readonly options: HarnessSdkJsonRpcServerOptions = {},
  ) {
    this.maxSessions = positiveOption(options.maxSessions, DEFAULT_MAX_SESSIONS, 'maxSessions')
    this.maxPromptBytes = positiveOption(options.maxPromptBytes, DEFAULT_MAX_PROMPT_BYTES, 'maxPromptBytes')
    this.maxPromptBlocks = positiveOption(options.maxPromptBlocks, DEFAULT_MAX_PROMPT_BLOCKS, 'maxPromptBlocks')
    this.goalLifetime = ctx.inject(['goals'], (goalCtx) => {
      goalCtx.effect(() => () => {
        for (const activity of this.queryActivities) activity.goalUnavailable()
      })
    })
    this.disposers.push(ctx.on('approval/request', async (request, next) => {
      if (!this.approvalRequests || !this.ownsAgent(request.agent)) return next()
      const params: ApprovalRequestParams = {
        sessionId: request.agent.session.id,
        toolName: request.toolName,
        ...(request.callId === undefined ? {} : { callId: request.callId }),
        ...(request.reason === undefined ? {} : { reason: request.reason }),
      }
      const signal = request.signal === undefined
        ? this.lifetime.signal
        : AbortSignal.any([request.signal, this.lifetime.signal])
      const result = await this.transport.request('approval/request', params, signal)
      if (result === null || typeof result !== 'object' || !('outcome' in result)
        || (result.outcome !== 'allowed-once' && result.outcome !== 'rejected' && result.outcome !== 'cancelled')) {
        throw new TypeError('approval/request response requires an allowed-once, rejected, or cancelled outcome')
      }
      return result.outcome
    }))
    // Questions only route for a directly SDK-owned Agent; approvals also cover its delegation tree.
    this.userQuestions = new SdkUserQuestionBridge(ctx, transport, agent =>
      this.sessions.get(agent.session.id)?.handle.agent === agent)
    const serverOptions = this.options
    const notify = (method: string, params: object): void => { this.notify(method, params) }
    this.disposers.push(ctx.on('session/event', (session, event) => {
      const record = this.sessions.get(session.id)
      if (event.type === 'turn/end' && record?.handle.agent.session === session
        && record.failure !== undefined && event.seq >= record.failure.atOffset) {
        record.failure = undefined
      }
      const payload: SessionEventNotification = { sessionId: String(session.id), event }
      notify('session.event', payload)
    }))
    this.disposers.push(ctx.on('agent/error', ({ agent, error }) => {
      const record = this.sessions.get(agent.session.id)
      if (record?.handle.agent !== agent) return
      record.failure = { error, atOffset: agent.session.seq }
    }))
    this.disposers.push(ctx.on('agent/disposed', ({ agent }) => {
      const record = this.sessions.get(agent.session.id)
      if (record?.handle.agent === agent) record.disposal = { at: new Date(), origin: this.unloadOrigin }
    }))
    this.disposers.push(ctx.on('internal/status', (fiber, previous) => {
      if (fiber.state === FiberState.UNLOADING) {
        if (this.unloading.size === 0) this.unloadOrigin = fiber.name
        this.unloading.add(fiber)
      } else if (previous === FiberState.UNLOADING) {
        this.unloading.delete(fiber)
        if (this.unloading.size === 0) this.unloadOrigin = undefined
      }
    }))
    this.disposers.push(ctx.on('agent/status', ({ agent, status }) => {
      notify('session.status', { sessionId: String(agent.session.id), status })
    }))
    this.disposers.push(ctx.on('session/created', (session, setupEvents) => {
      const parentSession = session.header.parentSession
      if (session.header.origin === 'subagent' && parentSession !== undefined) {
        const payload: SubagentStartedNotification = {
          parentSessionId: String(parentSession),
          childSessionId: String(session.id),
        }
        notify('subagent.started', payload)
      }
      for (const event of setupEvents ?? []) {
        const payload: SessionEventNotification = { sessionId: String(session.id), event }
        notify('session.event', payload)
      }
    }))
    this.disposers.push(ctx.on('subagent/end', (info: SubagentRunEndInfo) => {
      // This protocol reports only in-process child sessions. The service
      // snapshots the provider name and local flag through child disposal;
      // matching ids or parent lineage alone never establishes locality.
      if (!info.local) return
      const payload: SubagentFinishedNotification = {
        provider: info.provider,
        agentId: String(info.id),
        parentSessionId: String(info.parentSessionId),
        childSessionId: String(info.id),
        status: successStatus(info.stopReason, serverOptions),
        stopReason: info.stopReason,
        ...(info.lastAssistantMessage === undefined
          ? {}
          : { lastAssistantMessage: [...info.lastAssistantMessage] }),
      }
      notify('subagent.finished', payload)
    }))
  }

  /**
   * Configure the SDK route, mounting the DeepSeek fallback only when unowned.
   * @param params - SDK handshake parameters.
   * @returns server identity for the handshake.
   */
  async initialize(params: InitializeParams): Promise<InitializeResult> {
    if (this.shuttingDown || this.shutdownTask !== undefined) throw new Error('SDK server is shutting down')
    if (params.approvalRequests !== undefined && typeof params.approvalRequests !== 'boolean') {
      throw new TypeError('initialize approvalRequests must be a boolean')
    }
    if (typeof params.cwd !== 'string' || params.cwd.length === 0 || params.cwd.length > 4096
      || typeof params.provider !== 'string' || params.provider.length === 0 || params.provider.length > 256
      || typeof params.model !== 'string' || params.model.length === 0 || params.model.length > 256) {
      throw new TypeError('initialize cwd, provider, and model must be non-empty bounded strings')
    }
    if (params.reasoningEffort !== undefined
      && (typeof params.reasoningEffort !== 'string' || params.reasoningEffort.length === 0)) {
      throw new TypeError('initialize reasoningEffort must be a non-empty string')
    }
    const cwd = resolve(params.cwd)
    const requested = {
      cwd,
      provider: params.provider,
      model: params.model,
      approvalRequests: params.approvalRequests === true,
      userQuestions: params.capabilities?.userQuestions === true,
      ...params.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(params.reasoningEffort) },
      ...params.maxTokens === undefined ? {} : { maxTokens: params.maxTokens },
    }
    if (requested.maxTokens !== undefined
      && (!Number.isSafeInteger(requested.maxTokens) || requested.maxTokens <= 0)) {
      throw new TypeError('initialize maxTokens must be a positive safe integer')
    }
    const sameInitialization = this.initialization !== undefined
      && this.initialization.cwd === requested.cwd
      && this.initialization.provider === requested.provider
      && this.initialization.model === requested.model
      && this.initialization.reasoningEffort === requested.reasoningEffort
      && this.initialization.maxTokens === requested.maxTokens
      && this.initialization.approvalRequests === requested.approvalRequests
      && this.initialization.userQuestions === requested.userQuestions
    if (this.initialized) {
      if (sameInitialization) return { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } }
      throw new Error('SDK server is already initialized with a different configuration')
    }
    if (this.initializeTask !== undefined) {
      if (!sameInitialization) throw new Error('SDK server initialization is already in progress')
      return this.initializeTask
    }
    this.initialization = requested
    const task = (async (): Promise<InitializeResult> => {
      if (!this.hasAdapterFor(requested.provider)) {
        if (requested.provider !== 'deepseek-official') throw new Error(`no adapter registered for provider "${requested.provider}"`)
        const fiber = this.ctx.plugin(LlmDeepSeek, {})
        this.llmFiber = fiber
        await fiber.await()
      }
      this.lifetime.signal.throwIfAborted()
      const llm = this.ctx.get('llm')
      if (llm === undefined) throw new Error('SDK server cannot resolve the configured LLM route')
      if (typeof llm.resolveCallConfig === 'function') {
        await llm.resolveCallConfig({
          provider: requested.provider,
          model: requested.model,
          ...requested.reasoningEffort === undefined ? {} : { reasoningEffort: requested.reasoningEffort },
          ...requested.maxTokens === undefined ? {} : { maxTokens: requested.maxTokens },
        }, this.lifetime.signal)
      }
      this.lifetime.signal.throwIfAborted()
      await this.awaitStartup()
      this.lifetime.signal.throwIfAborted()
      this.cwd = requested.cwd
      this.provider = requested.provider
      this.model = requested.model
      this.reasoningEffort = requested.reasoningEffort
      this.maxTokens = requested.maxTokens
      this.approvalRequests = requested.approvalRequests
      this.userQuestions.enabled = requested.userQuestions
      this.initialized = true
      return { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } }
    })().catch(async (error: unknown) => {
      const fiber = this.llmFiber
      this.llmFiber = undefined
      try { await fiber?.dispose() } catch (cleanup: unknown) {
        throw new AggregateError([error, cleanup], 'SDK initialization and adapter cleanup failed')
      }
      throw error
    })
    this.initializeTask = task
    void task.then(() => {
      if (this.initializeTask === task) this.initializeTask = undefined
    }, () => {
      if (this.initializeTask === task) {
        this.initializeTask = undefined
        this.initialization = undefined
      }
    })
    return task
  }

  /**
   * Wait, for at most `startupWaitMs`, for startup work that finishes after Loader settlement, so its results reach the
   * first prompt: MCP manager servers in their first connection attempt. An exhausted budget logs the work still
   * pending and returns; that work keeps running and its results join later requests.
   */
  private async awaitStartup(): Promise<void> {
    const timeoutMs = this.options.startupWaitMs
    const manager = this.ctx.get('mcpManager')
    if (manager === undefined || timeoutMs === undefined || timeoutMs === 0) return
    const pending = await manager.whenSettled(AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeoutMs)]))
    if (pending.length > 0) {
      this.ctx.logger.warn(`sdk-jsonrpc-server: initialize continues after ${String(timeoutMs)} ms while MCP servers are still connecting: ${pending.join(', ')}`)
    }
  }

  /**
   * Queue one identified prompt without assigning later activity to it.
   * @param params - target session, user content and optional UTC or IANA Area/Location time zone.
   * @throws TypeError before admission if a supplied zone is invalid.
   * @returns the admitted message identity.
   */
  async prompt(params: SessionPromptParams): Promise<SessionPromptResult> {
    if (!this.initialized) throw new Error('SDK server must be initialized before session/prompt')
    const clientTimeZone = this.validatePrompt(params, 'session/prompt')
    return this.withSessionAdmission(params.sessionId, admission => this.submitPrompt(params, admission, clientTimeZone))
  }

  /**
   * Dispatch text as a Desktop-style input; native commands own Session state changes.
   * An idle command-lookup Agent with an empty log releases its slot after unsuccessful admissions settle.
   * @param params - ordered content blocks, receiving Session and optional prompt time zone.
   * @throws TypeError before routing if a supplied zone is invalid. Native commands record no time zone.
   * @returns a prompt receipt or native command acknowledgment; command activity completes by notification.
   * @throws on runtime failure; a recognized command failure never falls back to a prompt.
   */
  async query(params: SessionQueryParams): Promise<SessionQueryResult> {
    if (!this.initialized) throw new Error('SDK server is not initialized')
    if (this.shuttingDown) throw new Error('SDK server is shutting down')
    const text = params.contentBlocks.find(block => block.type === 'text')
    const commands = text?.text.trim().startsWith('/') ? this.ctx.get('commands') : undefined
    if (text === undefined || commands === undefined) {
      return { kind: 'prompt', ...await this.prompt(params) }
    }
    const clientTimeZone = this.validatePrompt(params, 'session/query')
    return this.withSessionAdmission(params.sessionId, async (admission) => {
      const rec = await this.getOrCreateSession(params.sessionId, admission)
      this.lifetime.signal.throwIfAborted()
      this.assertLiveAgent(rec, params.sessionId)
      const line = queryCommand(text.text, commands.list(rec.handle.agent))
      if (line === undefined) return { kind: 'prompt', ...await this.submitPrompt(params, admission, clientTimeZone) }
      const images = queryCommandImages(params.contentBlocks, text)
      const invocation = Symbol()
      const activity = new QueryActivity(this.ctx, rec.handle.agent, this.transport,
        () => this.commandInvocation.getStore() === invocation, this.lifetime.signal,
        (current) => { this.queryActivities.delete(current) })
      this.queryActivities.add(activity)
      try {
        const task = this.commandInvocation.run(invocation, () => commands.execute(rec.handle.agent, line, images.map(image => ({
          type: 'image' as const, data: image.data, mediaType: image.mimeType,
          ...image.name === undefined ? {} : { name: image.name },
        })), this.lifetime.signal))
        this.commandTasks.add(task)
        try {
          const execution = await task
          if (execution === undefined) throw new Error('The selected command is unavailable in this SDK profile')
          this.assertLiveAgent(rec, params.sessionId)
          admission.candidate = undefined
          activity.accept(execution)
          return { kind: 'command', execution }
        } finally {
          this.commandTasks.delete(task)
        }
      } catch (error) {
        activity.close()
        throw error
      }
    })
  }

  private async submitPrompt(
    params: SessionPromptParams,
    admission: SessionAdmission,
    clientTimeZone: string | undefined,
  ): Promise<SessionPromptResult> {
    const existing = this.sessions.get(params.sessionId) ?? this.sessionCreations.get(params.sessionId)
    let rec: SessionRecord | undefined
    if (existing === undefined) {
      this.assertSessionCapacity()
    } else {
      rec = await existing
      this.lifetime.signal.throwIfAborted()
      this.assertLiveAgent(rec, params.sessionId)
    }
    const content = await durablePromptContent(this.ctx, params.contentBlocks)
    this.lifetime.signal.throwIfAborted()
    rec ??= await this.getOrCreateSession(params.sessionId)
    this.lifetime.signal.throwIfAborted()
    this.assertLiveAgent(rec, params.sessionId)
    const message = createUserMessage({
      content,
      source: clientTimeZone === undefined ? { kind: 'user' } : { kind: 'user', clientTimeZone },
    })
    rec.handle.agent.followup(message)
    admission.candidate = undefined
    return { messageId: message.id }
  }

  /**
   * Hold the exact Session through input admission. After the last request
   * settles, an unused command-lookup candidate may release its slot.
   * @param sessionId - identity shared by concurrent admissions.
   * @param use - operation that receives the admission owner.
   * @returns the operation result after releasing its hold.
   */
  private async withSessionAdmission<T>(sessionId: string, use: (admission: SessionAdmission) => Promise<T>): Promise<T> {
    this.lifetime.signal.throwIfAborted()
    let admission = this.sessionAdmissions.get(sessionId)
    while (admission?.retirement !== undefined) {
      await admission.retirement
      this.lifetime.signal.throwIfAborted()
      admission = this.sessionAdmissions.get(sessionId)
    }
    admission ??= { requests: 0 }
    this.sessionAdmissions.set(sessionId, admission)
    admission.requests += 1
    let result: T
    try {
      result = await use(admission)
    } catch (error) {
      try {
        await this.finishSessionAdmission(sessionId, admission)
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'SDK Session admission and cleanup failed', { cause: error })
      }
      throw error
    }
    await this.finishSessionAdmission(sessionId, admission)
    return result
  }

  private async finishSessionAdmission(sessionId: string, admission: SessionAdmission): Promise<void> {
    admission.requests -= 1
    if (admission.requests !== 0) return
    const handle = admission.candidate
    if (this.shuttingDown || handle === undefined) {
      this.sessionAdmissions.delete(sessionId)
      return
    }
    admission.retirement = Promise.resolve().then(async () => {
      try {
        if (handle.agent.session.seq === 0) await handle.tryDisposeIdle()
      } finally {
        if (this.ctx.agents.get(handle.agent.id) !== handle.agent) this.sessions.delete(sessionId)
        this.sessionAdmissions.delete(sessionId)
      }
    })
    await admission.retirement
  }

  /**
   * Resolves live SDK ownership; root lookup failures other than SubagentError/UNAUTHORIZED propagate.
   * @param agent - Agent whose requests need routing.
   * @returns Whether this server owns the Agent or its live subagent tree root.
   */
  private ownsAgent(agent: Agent): boolean {
    const agents = this.ctx.agents
    if (agents.get(agent.id) !== agent) return false
    if (this.sessions.get(agent.session.id)?.handle.agent === agent) return true
    const subagents = this.ctx.get('subagents')
    if (subagents === undefined) return false
    let root: Agent
    try {
      root = subagents.rootOf(agent)
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null
        && 'name' in error && error.name === 'SubagentError'
        && 'code' in error && error.code === 'UNAUTHORIZED') return false
      throw error
    }
    return this.sessions.get(root.session.id)?.handle.agent === root
  }

  /**
   * Restore a persisted session and repair its interrupted final turn without sending input.
   * Uses the initialized model route while preserving the stored session identity and directory.
   * Rejects subagent, missing, unreadable, or already owned sessions; never creates a replacement.
   * A supplied permission preset is validated before opening the Session and applied before publication.
   * @param params - persisted session identity and optional permission mode.
   * @returns an empty result after the Agent is ready for prompts.
   */
  async resume(params: SessionResumeParams): Promise<Record<string, never>> {
    if (!this.initialized) throw new Error('SDK server must be initialized before session/resume')
    if (this.shuttingDown) throw new Error('SDK server is shutting down')
    const sessionId = params.sessionId
    if (this.sessions.has(sessionId) || this.sessionCreations.has(sessionId)) {
      throw new Error(`SDK session is already open or opening: ${sessionId}`)
    }
    await this.openSession(sessionId, true, undefined, params.permissionMode)
    return {}
  }

  /**
   * Wait for an existing owned Agent and its managed descendants to finish.
   * The response follows all Session notifications emitted during the wait.
   * Rejects a live Agent failure that has no subsequent durable terminal.
   * @param params - the SDK-owned session to observe without creating one.
   * @returns an empty result after the root stays idle across the descendant check.
   */
  async wait(params: SessionWaitParams): Promise<Record<string, never>> {
    if (!this.initialized) throw new Error('SDK server must be initialized before session/wait')
    const rec = this.sessions.get(params.sessionId)
    if (rec === undefined) throw new Error(`unknown SDK session: ${params.sessionId}`)
    const agent = rec.handle.agent
    const subagents = this.ctx.get('subagents')
    while (true) {
      this.assertLiveAgent(rec, params.sessionId)
      await agent.whenIdle()
      const idleSeq = agent.session.seq
      const children = await subagents?.waitForChildren(agent)
      this.assertLiveAgent(rec, params.sessionId)
      if (!children && agent.status === 'idle' && agent.session.seq === idleSeq) {
        if (rec.failure !== undefined) throw rec.failure.error
        return {}
      }
    }
  }

  private assertLiveAgent(rec: SessionRecord, sessionId: string): void {
    // Root disposal also unloads the registry; reading it as optional keeps one failure for both stages.
    if (this.ctx.get('agents')?.get(rec.handle.agent.id) === rec.handle.agent) return
    throw new Error(`session agent was disposed outside the server: ${sessionId}; ${this.disposalContext(rec)}`)
  }

  private disposalContext(rec: SessionRecord): string {
    const runtime = this.options.runtime
    if (runtime?.unloading()) {
      const event = runtime.lastProcessEvent()
      return event === undefined
        ? 'the runtime is shutting down; no process event was observed before teardown'
        : `the runtime is shutting down; last process event before teardown: ${event.description} at ${event.at.toISOString()}`
    }
    if (this.shuttingDown) return 'the SDK server is shutting down'
    // Runtime disposal removes this server's listeners before the Agent leaves, so a record exists only here.
    const at = rec.disposal === undefined ? '' : ` at ${rec.disposal.at.toISOString()}`
    const running = runtime === undefined ? '' : ' while the runtime keeps running'
    const origin = rec.disposal?.origin ? `; first plugin unloading at that time: "${rec.disposal.origin}"` : ''
    return `the agent loop was unloaded${at}${running}${origin}`
  }

  /**
   * Read a Session's effective directory, recovering a missing directory to its origin.
   * @param params - target Session; an unknown id creates it.
   * @returns the absolute effective directory.
   */
  async getWorkingDirectory(params: SessionWorkingDirectoryParams): Promise<SessionWorkingDirectoryResult> {
    const agent = await this.workingDirectoryAgent(params.sessionId)
    return { cwd: await this.requireWorkingDirectory().ensure(agent) }
  }

  /**
   * Change a Session's directory and queue its model-visible transition.
   * @param params - target Session and absolute or current-directory-relative path.
   * @returns the validated absolute directory; origin and permissions are unchanged.
   */
  async setWorkingDirectory(params: SessionWorkingDirectorySetParams): Promise<SessionWorkingDirectoryResult> {
    const agent = await this.workingDirectoryAgent(params.sessionId)
    return { cwd: await this.requireWorkingDirectory().set(agent, params.path) }
  }

  private requireWorkingDirectory() {
    const service = this.ctx.get('workingDirectory')
    if (service === undefined) throw new Error('working-directory: service unavailable. Retry after the plugin reloads.')
    return service
  }

  private async workingDirectoryAgent(sessionId: string): Promise<Agent> {
    if (!this.initialized) throw new Error('SDK server must be initialized before session/working-directory')
    // A loader reload may briefly withdraw the service. Refuse before creating a durable Session.
    this.requireWorkingDirectory()
    return this.withSessionAdmission(sessionId, async (admission) => {
      const rec = await this.getOrCreateSession(sessionId)
      this.lifetime.signal.throwIfAborted()
      this.assertLiveAgent(rec, sessionId)
      admission.candidate = undefined
      return rec.handle.agent
    })
  }

  /**
   * Dispose server-owned agents, adapter, and subscriptions to quiescence.
   * The surrounding context remains running.
   * @returns empty JSON-RPC result.
   */
  shutdown(): Promise<Record<string, never>> {
    this.shutdownTask ??= this.performShutdown()
    return this.shutdownTask
  }

  private async performShutdown(): Promise<Record<string, never>> {
    this.shuttingDown = true
    this.lifetime.abort(new Error('SDK server is shutting down'))
    this.userQuestions.close()
    const initializeTask = this.initializeTask
    if (initializeTask !== undefined) await Promise.allSettled([initializeTask])
    const pendingCreations = [...this.sessionCreations.values()]
    const retiring = [...this.sessionAdmissions.values()].map(admission => admission.retirement)
    await Promise.allSettled([...pendingCreations, ...retiring])
    await Promise.allSettled([...this.commandTasks])
    this.sessionCreations.clear()
    const records = [...this.sessions.values()]
    this.sessions.clear()
    const failures: unknown[] = []
    while (this.disposers.length > 0) {
      try {
        this.disposers.pop()?.()
      } catch (error) {
        failures.push(error)
      }
    }
    try {
      await this.ctx.get('subagents')?.drainContinuableDescendants(records.map(rec => rec.handle.agent))
    } catch (error: unknown) {
      failures.push(error)
    }
    const teardownResults = await Promise.allSettled([
      this.goalLifetime.dispose(),
      ...records.map(rec => Promise.resolve().then(() => rec.handle.dispose())),
      ...(this.llmFiber === undefined ? [] : [Promise.resolve().then(() => this.llmFiber?.dispose())]),
    ])
    this.llmFiber = undefined
    failures.push(...teardownResults
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map(result => result.reason as unknown))
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'SDK server teardown failed')
    return {}
  }

  /**
   * Dispatch one incoming JSON-RPC request to its typed handler. Throws (→ a
   * JSON-RPC error response) on an unknown method.
   * @param method - the JSON-RPC method name.
   * @param params - the raw params object from the wire.
   * @returns the handler's result, to be serialized as the response.
   */
  async handleRequest(method: string, params: Record<string, unknown> | undefined): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.initialize(params as unknown as InitializeParams)
      case 'session/prompt':
        return this.prompt(params as unknown as SessionPromptParams)
      case 'session/query': {
        if (typeof params?.sessionId !== 'string' || params.sessionId.length === 0
          || Object.keys(params).some(key => key !== 'sessionId' && key !== 'contentBlocks' && key !== 'timeZone')) {
          throw new TypeError('session/query requires only a non-empty sessionId, contentBlocks and an optional timeZone')
        }
        if (params.timeZone !== undefined && typeof params.timeZone !== 'string') {
          throw new TypeError('session/query timeZone must be a string')
        }
        if (params.sessionId.length > 512 || Array.isArray(params.contentBlocks) && params.contentBlocks.length > this.maxPromptBlocks) {
          throw new TypeError('session/query sessionId and contentBlocks are too large')
        }
        return this.query({
          sessionId: SessionId(params.sessionId), contentBlocks: queryContent(params.contentBlocks),
          ...params.timeZone === undefined ? {} : { timeZone: params.timeZone },
        })
      }
      case 'session/resume': {
        if (typeof params?.sessionId !== 'string' || params.sessionId.length === 0) {
          throw new TypeError('session/resume requires a non-empty sessionId string')
        }
        const unknownKey = Object.keys(params).find(key => key !== 'sessionId' && key !== 'permissionMode')
        if (unknownKey !== undefined) {
          throw new TypeError(`unknown session/resume parameter ${JSON.stringify(unknownKey)}; expected sessionId and optional permissionMode`)
        }
        const { sessionId, permissionMode } = params
        if (permissionMode !== undefined && (typeof permissionMode !== 'string' || permissionMode.length === 0)) {
          throw new TypeError('session/resume permissionMode must be a non-empty string')
        }
        return this.resume({ sessionId, ...permissionMode === undefined ? {} : { permissionMode } })
      }
      case 'session/wait': {
        const sessionId = params?.sessionId
        if (typeof sessionId !== 'string') throw new TypeError('session/wait requires a sessionId string')
        return this.wait({ sessionId })
      }
      case 'session/working-directory/get':
      case 'session/working-directory/set': {
        if (typeof params?.sessionId !== 'string' || params.sessionId.length === 0) {
          throw new TypeError('working-directory requests require a non-empty sessionId')
        }
        if (method === 'session/working-directory/get') {
          return this.getWorkingDirectory({ sessionId: params.sessionId })
        }
        if (typeof params.path !== 'string') throw new TypeError('working-directory set requires a path string')
        return this.setWorkingDirectory({ sessionId: params.sessionId, path: params.path })
      }
      case 'shutdown':
        return this.shutdown()
      default:
        throw new Error(`unknown DeepSeek Harness SDK runtime method: ${method}`)
    }
  }

  private validatePrompt(params: SessionPromptParams, method: string): string | undefined {
    if (typeof params.sessionId !== 'string' || params.sessionId.length === 0 || params.sessionId.length > 512
      || !Array.isArray(params.contentBlocks) || params.contentBlocks.length > this.maxPromptBlocks) {
      throw new TypeError(`${method} sessionId and contentBlocks are invalid or too large`)
    }
    if (params.contentBlocks.some((block: unknown) => block === null || typeof block !== 'object'
      || !('type' in block) || typeof block.type !== 'string')) {
      throw new TypeError(`${method} content blocks require a string type`)
    }
    let promptBytes: number
    try {
      promptBytes = Buffer.byteLength(JSON.stringify(params.contentBlocks), 'utf8')
    } catch (error) {
      throw new TypeError(`${method} contentBlocks must be JSON-serializable`, { cause: error })
    }
    if (promptBytes > this.maxPromptBytes) {
      throw new TypeError(`${method} content exceeds ${String(this.maxPromptBytes)} bytes`)
    }
    if (params.timeZone === undefined) return undefined
    if (typeof params.timeZone !== 'string') throw new TypeError(`${method} timeZone must be a string`)
    const zone = canonicalClientTimeZone(params.timeZone)
    if (zone === undefined) {
      throw new TypeError(`timeZone must be UTC or a valid IANA Area/Location name: ${JSON.stringify(params.timeZone)}`)
    }
    return zone
  }

  private async getOrCreateSession(sessionId: string, admission?: SessionAdmission): Promise<SessionRecord> {
    if (this.shuttingDown) throw new Error('SDK server is shutting down')
    const existing = this.sessions.get(sessionId)
    if (existing) return existing
    const pending = this.sessionCreations.get(sessionId)
    if (pending) return pending
    return this.openSession(sessionId, false, admission)
  }

  private assertSessionCapacity(): void {
    if (this.sessions.size + this.sessionCreations.size >= this.maxSessions) {
      throw new Error(`SDK session limit exceeded (maximum ${String(this.maxSessions)})`)
    }
  }

  private openSession(
    sessionId: string, resume: boolean, admission?: SessionAdmission, permissionMode?: string,
  ): Promise<SessionRecord> {
    this.assertSessionCapacity()
    const creation = this.createSession(sessionId, resume, admission, permissionMode)
    this.sessionCreations.set(sessionId, creation)
    void creation.then(
      () => { this.sessionCreations.delete(sessionId) },
      () => { this.sessionCreations.delete(sessionId) },
    )
    return creation
  }

  private async createSession(
    sessionId: string, resume: boolean, admission?: SessionAdmission, permissionMode?: string,
  ): Promise<SessionRecord> {
    const permissions = permissionMode === undefined ? undefined : this.ctx.get('permissionPresets')
    if (permissionMode !== undefined) {
      if (permissions === undefined) throw new Error('session/resume permissionMode requires the permission-presets service')
      permissions.resolve(permissionMode)
    }
    if (resume && (await this.ctx.get('sessionPersistence')?.stat(SessionId(sessionId)))?.header.origin === 'subagent') {
      throw new Error(`subagent session "${sessionId}" cannot be resumed directly; resume its root session instead`)
    }
    const presets = this.ctx.get('agentPresets')
    const createdPreset = presets === undefined || resume ? undefined : (await presets.resolve()).id
    const fs = this.ctx.get('fs')
    const cwd = resume || fs === undefined ? this.cwd : fs.processPath(await fs.resolve(this.cwd, { signal: this.lifetime.signal }))
    const agentOptions = {
      provider: this.provider,
      model: this.model,
      ...this.reasoningEffort === undefined ? {} : { reasoningEffort: this.reasoningEffort },
      ...this.maxTokens === undefined ? {} : { maxTokens: this.maxTokens },
    }
    const handle = await (resume ? this.ctx.agents.resume({
      resumeSessionId: SessionId(sessionId),
      agentOptions,
      setup: async (agentCtx, agent) => {
        if (presets !== undefined) {
          const view = agent.session.readonlyView()
          const selected = resolveSessionPreset({ header: view.header, events: await view.readEvents() })
          await presets.mount(agentCtx, selected)
        }
        if (permissionMode !== undefined && permissions !== undefined) permissions.set(agent.session, permissionMode)
      },
    }) : this.ctx.agents.create({
      sessionId: SessionId(sessionId),
      meta: { cwd, ...createdPreset === undefined ? {} : { agentPreset: createdPreset } },
      agentOptions,
      setup: async (agentCtx) => { await presets?.mount(agentCtx, createdPreset) },
    }))
    const rec: SessionRecord = { handle, failure: undefined, disposal: undefined }
    if (admission !== undefined) admission.candidate = handle
    this.sessions.set(sessionId, rec)
    return rec
  }

  private hasAdapterFor(provider: string): boolean {
    return this.ctx.get('llm')?.listProviders().some(entry => entry.id === provider) ?? false
  }

  /** Deliver an observer notification without letting a closed transport unwind the runtime event. */
  private notify(method: string, params: object): void {
    try {
      this.transport.notify(method, params)
    } catch {
      // The peer may have closed independently; shutdown owns the remaining
      // context teardown and no event can revive that transport.
    }
  }
}

function positiveOption(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < 1) throw new TypeError(`${name} must be a positive safe integer`)
  return resolved
}
