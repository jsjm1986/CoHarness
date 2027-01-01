/** Managed execution identity, replay, and authorization. @module @deepseek-ai/dsh-gateway-execution */
import { AsyncLocalStorage } from 'node:async_hooks'
import { addAbortListener } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import ExecutionAuthority from '@deepseek-ai/dsh-execution-authority'
import Schema from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, freezeMessage, MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { materializesSession, type Session, type SessionEvent, type SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-hmr'
import { readGatewayResponseJson, type GatewayRequestPrincipal } from '@deepseek-ai/dsh-gateway-runtime'
import type { ToolExecution, ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-goal'
import { AUTO_PRESET } from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { executionInputOf, executionScope, executionState, hasUnverifiedExecutionInput, inputDigest } from './input.ts'
import { EXECUTION_PROJECTION, type ExecutionProjectionState } from './projection.ts'
import { desktopApplicationRequired, discardGatewayRead } from './response.ts'
import type {} from '@deepseek-ai/dsh-session-projection'
import { desktopConfirmationController } from './desktop-confirmation.ts'
import { DesktopApplicationRequiredError, GatewayDesktopPolicy } from './desktop.ts'
import { GatewaySshAuthorization } from './ssh.ts'
import { GatewayUserTerminalAuthorization } from './user-terminal.ts'
import { registerWebhookDispatch } from './webhook.ts'
import { gatewayPluginManagementAuthorization, parseInstallSourcePolicy, verifyGatewayProjectProfile } from './plugin-management.ts'
import type { ExecutionCapability, ExecutionInheritance, ExecutionInputId, ExecutionQuestionId, ExecutionScopeId, ExecutionState } from '@deepseek-ai/dsh-execution-authority/types'

export type { ExecutionCapability, ExecutionInheritance, ExecutionInputId, ExecutionQuestionId, ExecutionScopeId, ExecutionState } from '@deepseek-ai/dsh-execution-authority/types'

/** Reconnection applies to authorization updates, never to model or tool effects. */
export interface Config {
  /** Delay before reconnecting a lost Gateway authorization stream, in milliseconds. */
  reconnectDelayMs?: number
  /** Negotiate separate verification grants and revocations on a standard project. */
  verificationHosts?: boolean
  /** Maximum wait for a revoked background job or detached tool call to release its resources, in milliseconds. */
  jobStopTimeoutMs?: number
  /** Node-local interactive desktop identifier; absent disables managed desktop effects. */
  desktop?: string
  /** Queue polling and maximum lease-renewal interval, in milliseconds. */
  desktopPollMs?: number
  /** Maximum wait for desktop lease cleanup, in milliseconds. */
  desktopCleanupMs?: number
  /** Time without a desktop operation before the lease is released, in milliseconds. */
  desktopIdleMs?: number
  /** Maximum time a desktop operation waits for a participant to apply, in milliseconds. */
  desktopApplicationWaitMs?: number
}

const MAX_UPDATE_CHARS = 8192

interface CapturedScope extends ExecutionInheritance { readonly scopeId: ExecutionScopeId }
interface ScopedState extends ExecutionState { readonly scopeId: ExecutionScopeId }

interface ToolScope {
  agent: Agent
  scope: ExecutionInheritance
  controller: AbortController
  settled: PromiseWithResolvers<undefined>
}

interface RequiredScope {
  scope: ExecutionInheritance
  state: ExecutionState
  capabilities: Set<ExecutionCapability>
}

interface InboxTiming {
  insertedAt: number
  inserted: number
  claimed?: number
  preparation?: {
    assemblyStarted: number
    assemblyFinished: number
    preStepStarted: number
    preStepFinished: number
  }
}

interface AdmittedInput {
  inputId: ExecutionInputId
  hash: string
  timing?: InboxTiming | undefined
}

interface ModelInputTiming {
  turn: number
  step: number
  inbox?: InboxTiming | undefined
  enterStartedAt: number
  enterStarted: number
  inheritanceMs: number
  enterRpcMs: number
  enterOperationId?: string | undefined
  accepted: number
  request?: { started: number; authorized: number; authorizeOperationId?: string | undefined }
}

/** Watch updates observed during one permission request, including an idle owner. */
interface PendingAuthorization {
  readonly users: Set<number>
  invalidated: boolean
}

/** Gateway-only provider; standalone profiles deliberately do not compose it. */
export class GatewayExecution extends ExecutionAuthority {
  static inject = ['gatewayRuntime', 'agents', 'sessions', 'sessionQuery', 'permissionPresets', 'sandboxPolicy', 'sessionProjections']
  static Config: Schema<Config> = Schema.object({
    verificationHosts: Schema.boolean().default(false),
    reconnectDelayMs: Schema.natural().min(1).max(2_147_483_647).default(1000),
    jobStopTimeoutMs: Schema.natural().min(1).max(2_147_483_647).default(30_000),
    desktop: Schema.string().min(1).max(256),
    desktopPollMs: Schema.natural().min(1).max(2_147_483_647).default(1000),
    desktopCleanupMs: Schema.natural().min(1).max(2_147_483_647).default(30_000),
    desktopIdleMs: Schema.natural().min(1).max(2_147_483_647).default(1_800_000),
    desktopApplicationWaitMs: Schema.natural().min(1).max(2_147_483_647).default(300_000),
  })

  private readonly lifetime = new AbortController()
  private readonly webhookAdmission = new AsyncLocalStorage<{ principal: GatewayRequestPrincipal; active: boolean }>()
  private readonly execution = new AsyncLocalStorage<{ agent: Agent; scope: ExecutionInheritance }>()
  private readonly toolScopes = new Map<ToolExecutionToken, ToolScope>()
  private readonly answeredScopes = new WeakMap<Session, Map<ExecutionScopeId, ScopedState>>()
  private readonly scopeAdvances = new WeakMap<Session, Promise<void>>()
  private readonly admittedTurns = new WeakMap<Agent, number>()
  private readonly currentStep = new WeakMap<Agent, ExecutionState>()
  private readonly registration = new Map<SessionId, Promise<void>>()
  private readonly unregisteredDrafts = new WeakSet<Session>()
  private readonly inherited = new WeakMap<Session, ExecutionInheritance>()
  private readonly admitted = new WeakMap<Agent, Map<string, AdmittedInput>>()
  private readonly required = new Map<Agent, Set<ExecutionCapability>>()
  private readonly scopeRequirements = new WeakMap<Agent, Map<string, RequiredScope>>()
  private readonly grants = new WeakMap<Agent, Map<ExecutionCapability, string>>()
  private readonly checks = new Set<Promise<unknown>>()
  private readonly desktops = new WeakMap<Agent, Set<string>>()
  private readonly invalidations = new WeakMap<Agent, Map<string, number>>()
  private readonly pendingAuthorizations = new Set<PendingAuthorization>()
  private readonly jobStopTimeoutMs: number
  private readonly dependencies: { readonly ctx: Context }
  private readonly userTerminals: GatewayUserTerminalAuthorization
  private readonly ssh: GatewaySshAuthorization
  private readonly verification?: GatewaySshAuthorization
  private verificationWatching = false
  private watching = false
  private readonly watchWaiters = new Set<() => void>()
  private watchGeneration = 0

  constructor(ctx: Context, config: Config = {}) {
    super(ctx)
    this.dependencies = { ctx }
    this.userTerminals = new GatewayUserTerminalAuthorization(ctx.gatewayRuntime, () => this.watching)
    this.ssh = new GatewaySshAuthorization(ctx.gatewayRuntime, () => this.watching)
    ctx.provide('userTerminalAuthorization', this.userTerminals)
    ctx.provide('userTerminalAdministration', this.userTerminals)
    ctx.provide('sshAuthorization', this.ssh)
    if (config.verificationHosts && ctx.gatewayRuntime.identity.kind === 'project') {
      const verification = new GatewaySshAuthorization(ctx.gatewayRuntime, () => this.watching && this.verificationWatching)
      this.verification = verification
      ctx.provide('verificationAuthorization', {
        onInvalidated: listener => verification.onInvalidated(listener),
        resolveForTool: (targetId, request, signal) => verification.verification(targetId, request, signal, async (input, abort) => {
          const scope = await this.authorize('execute', request.agent, abort)
          if (!scope.scopeId || !scope.primaryActorUserId || scope.unverifiedHistory || scope.actors.length !== 1
            || scope.actors[0]?.userId !== scope.primaryActorUserId) {
            throw this.denied('execute', 'Verification requires one verified project operator.')
          }
          const response = await this.post('/verification-host', { ...input, scopeId: scope.scopeId }, undefined, abort)
          return { actor: scope.primaryActorUserId, response }
        }),
      })
    }
    // A timer can wake several Sessions. Its creator's tool scope must never
    // override the execution references admitted from each Session's inbox.
    ctx.on('agent/background', (_payload, next) => this.webhookAdmission.exit(() => this.execution.exit(next)), { prepend: true })
    registerWebhookDispatch(ctx, this.lifetime.signal, (principal, operation) => {
      const admission = { principal, active: true }
      return this.webhookAdmission.run(admission, async () => {
        try { return await operation() } finally { admission.active = false }
      })
    })
    ctx.effect(() => async () => {
      this.userTerminals.dispose()
      this.ssh.dispose()
      this.verification?.dispose()
      await ctx.get('terminalController')?.drainRevoked()
    }, 'gateway-execution: user terminal authority')
    ctx.sessionProjections.register(EXECUTION_PROJECTION)
    /* v8 ignore next -- Cordis resolves the schema default before mounting this plugin. */
    this.jobStopTimeoutMs = config.jobStopTimeoutMs ?? 30_000
    if (ctx.gatewayRuntime.identity.kind === 'project') {
      ctx.on('hmr/authorize-reload',()=>verifyGatewayProjectProfile(ctx.gatewayRuntime,this.lifetime.signal))
    }
    const policy = gatewayPluginManagementAuthorization({
      current: () => ctx.gatewayRuntime.interactive(),
      request: (path, options) => ctx.gatewayRuntime.request(path, options),
    }, this.lifetime.signal, parseInstallSourcePolicy(ctx.gatewayRuntime.pluginInstallSources ?? process.env.HGW_PLUGIN_INSTALL_SOURCES))
    ctx.provide('pluginManagementAuthorization', {
      protectedModules: policy.protectedModules,
      ...ctx.gatewayRuntime.identity.kind === 'project'
        ? { approvedMarketIndexes: ctx.gatewayRuntime.approvedPluginMarketIndexes ?? [] } : {},
      // The deployment policy gates reads and writes alike: an unqualified
      // account must not even enumerate the managed profile.
      authorize: async () => {
        const agent = ctx.agents.currentInitiator()
        if (agent === undefined) await policy.authorize()
        else await this.authorize('plugin-management', agent)
      },
      // Desired-state sync is runtime-scoped, not caller-scoped: the profile's
      // composition is shared, so publish and read ride the runtime credential.
      readDesiredState: policy.readDesiredState?.bind(policy),
      observeSelection: policy.observeSelection?.bind(policy),
      publishDesiredState: policy.publishDesiredState?.bind(policy),
      reportInventory: policy.reportInventory?.bind(policy),
      // Install sources are deployment policy, uniform for every caller.
      authorizeInstall: policy.authorizeInstall?.bind(policy),
      allowsInstallRegistry: policy.allowsInstallRegistry?.bind(policy),
    })
    ctx.provide('permissionPresetAuthorization', {
      canSelect: (preset: string) => {
        if (preset !== 'danger-full-access') return true
        const principal = ctx.gatewayRuntime.interactive()
        if (principal !== undefined) return principal.claims.user.role === 'admin'
        const agent = ctx.agents.currentInitiator()
        return agent !== undefined && this.grants.get(agent)?.get('plugin-management') === this.mirror(agent.session).state.revision
      },
      authorizeSelection: (agent: Agent, preset: string) => this.authorizeSelection(agent, preset),
      authorizeDefault: async (preset: string) => {
        if (preset === 'danger-full-access') await policy.authorize()
      },
    })
    if (config.desktop !== undefined) {
      const desktop = config.desktop
      const rootOf = (agent: Agent): Agent => {
        const id = this.desktopOwners(agent).at(-1)
        return id === undefined ? agent : ctx.agents.get(id) ?? agent
      }
      const track = (task: Promise<unknown>) => {
        this.checks.add(task)
        void task.catch((error: unknown) => { ctx.logger.error('Desktop cleanup failed: %s', String(error)) })
          .finally(() => { this.checks.delete(task) })
      }
      const policy = new GatewayDesktopPolicy({
        root: rootOf,
        bind: (agent, source) => {
          const scope = source === 'caller' ? this.capture(agent) : this.scopeOf(agent.id, this.mirror(agent.session).state)
          return operation => this.runCaptured(agent, scope, operation)
        },
        authorize: async (agent, signal) => { await this.authorizeDesktop(agent, desktop, signal) },
        request: async (agent, action, body, signal) => {
          // Cleanup retains a root even after removal from the live registry.
          const cleanup = action === 'cancel' || action === 'stop' || action === 'release' || action === 'view-end'
          const principal = action === 'view-start' ? ctx.gatewayRuntime.interactive() : undefined
          const owners = cleanup ? [] : this.desktopOwners(agent)
          const response = await ctx.gatewayRuntime.request(`/internal/runtime/desktop/${action}`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: agent.id, desktop, ownerSessionIds: owners, ...(cleanup ? {} : { scopeId: this.currentScope(agent).scopeId }), ...body }), signal,
            ...(principal === undefined ? {} : { principal }),
          })
          if (!response.ok) {
            discardGatewayRead(response.body)
            throw this.denied('desktop', `Desktop coordination failed (${String(response.status)}).`)
          }
          return readGatewayResponseJson(response, undefined, signal)
        },
        idle: root => ctx.agents.list().every(agent => rootOf(agent) !== root
          || (agent.status === 'idle' && this.activeJobs(agent).length === 0)),
        participates: (agent, userId) => this.mirror(agent.session).state.actors.some(actor => actor.userId === userId),
        changed: (root) => { ctx.emit('computer-use/activity', root.id) },
        released: (root) => { this.releaseDesktop(root) },
        background: track,
      }, {
        pollMs: config.desktopPollMs ?? 1000, cleanupMs: config.desktopCleanupMs ?? 30_000,
        idleMs: config.desktopIdleMs ?? 1_800_000, applicationWaitMs: config.desktopApplicationWaitMs ?? 300_000,
      }, desktopConfirmationController(ctx.gatewayRuntime, rootOf, desktop))
      ctx.provide('computerUseAuthorization', policy)
      const settle = () => Promise.all(ctx.agents.roots().map(root => policy.settled(root)))
      ctx.on('agent/status', () => { track(settle()) })
      ctx.on('agent/disposed', ({ agent }) => { track(policy.settled(agent).then(settle)) })
      ctx.inject(['jobs'], (jobCtx) => { jobCtx.jobs.events.subscribe({ owners: 'all' }, (event) => {
        if (event.type !== 'output') track(settle())
      }) })
      ctx.effect(() => () => policy.dispose(), 'gateway-execution: desktop workflows')
    }
    ctx.on('agent/created', async ({ agent, source }) => {
      const { session } = agent
      const { header } = session
      const caller = ctx.gatewayRuntime.interactive()?.claims
      if (caller?.personalDraft === 'prepare' && caller.expiresAt > Date.now()
        && source === 'startup' && header.draft === true && !header.isSeeded && header.parentSession === undefined
        && header.origin === undefined && this.mirror(session).inheritance === null
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        && !session.events.some(materializesSession)) {
        this.unregisteredDrafts.add(session)
        return
      }
      await this.register(session)
      await this.restoreInheritance(session)
    })
    ctx.on('goal/changed', ({ agent, change }) => {
      if (!['create', 'edit', 'resume'].includes(change.operation) || change.goal === undefined) return
      if (ctx.agents.get(agent.id) !== agent) return
      const current = this.execution.getStore()
      const scope = current?.agent === agent ? this.currentScope(agent)
        : executionScope({ parentSessionId: agent.id, inputs: [], unverifiedHistory: true })
      this.ensureScopedProtocol(agent.session, scope.scopeId)
      agent.session.append('gateway/continuation', {
        key: `goal:${change.goal.id}:${String(change.goal.revision)}`, scope })
    }, { prepend: true })
    const timings = ctx.gatewayRuntime.modelTimings ? {
      inbox: new WeakMap<UserMessage, InboxTiming>(),
      input: new WeakMap<Agent, ModelInputTiming>(),
      assembly: new WeakMap<Agent, { signal: AbortSignal; started: number; finished: number }>(),
      preStep: new WeakMap<Agent, { turn: number; step: number; hooks: ReadonlyArray<{ plugin: string; elapsedMs: number }> }>(),
    } : undefined
    if (timings !== undefined) {
      const reportPreStep: NonNullable<Context['agentPreStepTiming']> = ({ agent, turn, step }, hooks) => {
        timings.preStep.set(agent, { turn, step, hooks })
      }
      ctx.provide('agentPreStepTiming', reportPreStep)
      ctx.on('agent/inbox/inserted', ({ message }) => {
        if (executionInputOf(message) !== undefined) timings.inbox.set(message, { insertedAt: Date.now(), inserted: performance.now() })
      })
      ctx.on('agent/inbox/claimed', ({ message }) => {
        const timing = timings.inbox.get(message)
        if (timing !== undefined) timing.claimed = performance.now()
      })
      ctx.on('system-prompt/assemble', async (_assembly, { agent, signal }, next) => {
        if (agent === undefined || signal === undefined) return next()
        const started = performance.now()
        const assembled = await next()
        timings.assembly.set(agent, { signal, started, finished: performance.now() })
        return assembled
      }, { prepend: true })
      ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        if (frame.type !== 'start') return
        const timing = timings.input.get(agent)
        if (timing === undefined || timing.turn !== frame.turn || timing.step !== frame.step || timing.request === undefined) return
        timings.input.delete(agent)
        const { inbox, enterStartedAt, enterStarted, inheritanceMs, enterRpcMs, enterOperationId, accepted, request } = timing
        const prep = inbox?.preparation, claimed = inbox?.claimed
        const preStep = timings.preStep.get(agent)
        timings.preStep.delete(agent)
        const round = (ms: number): number => Math.round(ms * 100) / 100
        const streamStartedAt = Date.now(), streamStarted = performance.now()
        try {
          console.info(`[model-input-timing] ${JSON.stringify({
            enterStartedAt, streamStartedAt, elapsedMs: round(streamStarted - (inbox?.inserted ?? enterStarted)),
            ...(inbox?.claimed === undefined ? {} : { inboxAt: inbox.insertedAt, inboxWaitMs: round(inbox.claimed - inbox.inserted),
              claimToEnterMs: round(enterStarted - inbox.claimed) }),
            ...(prep === undefined || claimed === undefined ? {} : {
              claimToAssemblyHookMs: round(prep.assemblyStarted - claimed),
              assemblyHooksMs: round(prep.assemblyFinished - prep.assemblyStarted),
              assemblyToPreStepMs: round(prep.preStepStarted - prep.assemblyFinished),
              preStepHooksMs: round(prep.preStepFinished - prep.preStepStarted),
              preStepToEntryMs: round(enterStarted - prep.preStepFinished),
            }),
            ...(preStep?.turn !== frame.turn || preStep.step !== frame.step ? {} : {
              preStepPlugins: preStep.hooks.map(hook => ({ plugin: hook.plugin, elapsedMs: round(hook.elapsedMs) })),
            }),
            inheritanceMs: round(inheritanceMs), enterRpcMs: round(enterRpcMs),
            ...(enterOperationId === undefined ? {} : { enterOperationId }),
            enterToAcceptedMs: round(accepted - enterStarted),
            acceptedToRequestMs: round(request.started - accepted), requestAuthorizationMs: round(request.authorized - request.started),
            ...(request.authorizeOperationId === undefined ? {} : { authorizeOperationId: request.authorizeOperationId }),
            afterAuthorizationToStreamMs: round(streamStarted - request.authorized),
          })}`)
        } catch { /* Diagnostic output cannot interrupt the assistant stream. */ }
      })
    }
    ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
      const assembly = timings?.assembly.get(agent)
      timings?.assembly.delete(agent)
      const preStepStarted = assembly === undefined ? 0 : performance.now()
      const originals = new Map<string, AdmittedInput>()
      for (const message of messages) {
        const inputId = executionInputOf(message)
        if (inputId !== undefined) originals.set(message.id, {
          inputId, hash: inputDigest(message.content), timing: timings?.inbox.get(message),
        })
      }
      const decision = await next()
      if (assembly !== undefined && assembly.signal === signal) {
        const preStepFinished = performance.now()
        for (const { timing } of originals.values()) {
          if (timing?.claimed === undefined || timing.claimed > assembly.started) continue
          timing.preparation = { assemblyStarted: assembly.started, assemblyFinished: assembly.finished, preStepStarted, preStepFinished }
        }
      }
      // Trusted context plugins may render references in the admitted content;
      // input identity continues to refer to the exact original human input.
      this.admitted.set(agent, originals)
      if (decision.kind === 'enter') {
        const continuation = this.mirror(agent.session).continuation
        return { ...decision, messages: decision.messages.map((message) => {
          if (message.source.kind !== 'goal') return message
          const key = `goal:${message.source.goalId}:${String(message.source.revision)}`
          const scope = continuation?.key === key ? continuation.scope
            : executionScope({ parentSessionId: agent.id, inputs: [], unverifiedHistory: true })
          return freezeMessage({ ...message, source: { ...message.source, gatewayExecutionScope: scope } })
        }) }
      }
      return decision
    }, { prepend: true })
    ctx.on('agent/message-entered', async ({ agent, event, turn, step, signal }) => {
      if (this.unregisteredDrafts.has(agent.session)) await this.registerForOperation(agent.session, signal)
      const inputId = executionInputOf(event.data)
      const enterStarted = timings === undefined || inputId === undefined ? undefined : performance.now()
      const enterStartedAt = enterStarted === undefined ? 0 : Date.now()
      await this.restoreInheritance(agent.session, signal)
      const inheritanceMs = enterStarted === undefined ? 0 : performance.now() - enterStarted
      if (this.admittedTurns.get(agent) !== turn) {
        this.admittedTurns.set(agent, turn)
        this.currentStep.delete(agent)
      }
      const source = event.data.source as unknown as Record<string, unknown>
      let state: ExecutionState | undefined
      let modelInput: Omit<ModelInputTiming, 'accepted'> | undefined
      if (inputId !== undefined) {
        const original = this.admitted.get(agent)?.get(event.data.id)
        if (original?.inputId !== inputId) throw this.denied('execute', 'The admitted input has no verified request identity.')
        let currentScopeId = this.currentStep.get(agent)?.scopeId
        if (currentScopeId === undefined && !this.dependencies.ctx.agents.roots().includes(agent)) {
          currentScopeId = this.mirror(agent.session).state.scopeId
          if (currentScopeId === undefined) throw this.denied('execute', 'The delegated execution scope is unavailable.')
        }
        const beforeRpc = enterStarted === undefined ? 0 : performance.now()
        let enterOperationId: string | undefined
        state = executionState(await this.post('/enter', {
          sessionId: agent.id, inputId, messageId: event.data.id, contentHash: original.hash,
          currentScopeId: currentScopeId ?? null,
          unverifiedHistory: false,
        }, undefined, signal, enterStarted === undefined ? undefined : (id) => { enterOperationId = id }))
        if (enterStarted !== undefined) {
          modelInput = {
            turn, step, inbox: original.timing, enterStartedAt, enterStarted, inheritanceMs, enterRpcMs: performance.now() - beforeRpc,
            ...(enterOperationId === undefined ? {} : { enterOperationId }),
          }
        }
      } else if (source.gatewayExecutionScope !== undefined) {
        const captured = this.resolvedScope(executionScope(source.gatewayExecutionScope))
        const own = captured.parentSessionId === agent.id ? captured
          : await this.relay(agent.session, captured, source.kind === 'team-message' && typeof source.messageId === 'string'
            ? MessageId(source.messageId) : event.data.id, signal)
        const existing = this.currentStep.get(agent)?.scopeId
        state = executionState(await this.post('/combine', { sessionId: agent.id,
          scopeIds: [...new Set([...(existing === undefined ? [] : [existing]), ...(own.scopeId === undefined ? [] : [own.scopeId])])],
          unverified: own.unverifiedHistory,
        }, undefined, signal))
      } else if (hasUnverifiedExecutionInput(event.data)) {
        const current = this.currentStep.get(agent)?.scopeId
        state = executionState(await this.post('/combine', { sessionId: agent.id,
          scopeIds: current === undefined ? [] : [current], unverified: true,
        }, undefined, signal))
      }
      if (state !== undefined) {
        this.currentStep.set(agent, state)
        this.record(agent.session, state)
      }
      if (modelInput !== undefined) timings?.input.set(agent, { ...modelInput, accepted: performance.now() })
    })
    ctx.on('agent/request', async ({ agent, turn, step, signal }, next) => {
      if (this.admittedTurns.has(agent) && !this.currentStep.has(agent)) {
        if (this.unregisteredDrafts.has(agent.session)) await this.registerForOperation(agent.session, signal)
        const unknown = executionState(await this.post('/combine', { sessionId: agent.id, scopeIds: [], unverified: true }, undefined, signal))
        this.currentStep.set(agent, unknown)
        this.record(agent.session, unknown)
      }
      const scope = this.capture(agent)
      return this.runCaptured(agent, scope, async () => {
        const timing = timings?.input.get(agent)
        const started = timing !== undefined && timing.turn === turn && timing.step === step ? performance.now() : undefined
        let authorizeOperationId: string | undefined
        await this.authorizeOperation(this.capabilityFor(agent), agent, signal,
          started === undefined ? {} : { onOperationId: (id) => { authorizeOperationId = id } })
        if (timing !== undefined && started !== undefined) {
          timing.request = {
            started, authorized: performance.now(),
            ...(authorizeOperationId === undefined ? {} : { authorizeOperationId }),
          }
        }
        return next()
      })
    })
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.agent === undefined) return next()
      const agent = exec.agent
      const scope = this.toolScope(exec, agent)
      return this.runCaptured(exec.agent, scope, async () => {
        const decision = await next()
        if (decision.kind === 'allow') await this.authorize(this.capabilityFor(agent), agent, exec.signal)
        return decision
      })
    }, { prepend: true })
    ctx.on('tools/execute', async (exec, next) => {
      if (exec.agent === undefined) return next()
      const captured = this.toolScopes.get(exec.token)
      if (captured === undefined) throw this.denied('execute', 'The tool execution identity is unavailable.')
      const originalSignal = exec.signal
      exec.signal = AbortSignal.any([originalSignal, captured.controller.signal])
      try { return await this.runCaptured(exec.agent, captured.scope, next) }
      finally { exec.signal = originalSignal }
    }, { prepend: true })
    ctx.on('tools/post-execute', (exec, _result, next) => {
      this.toolScopes.get(exec.token)?.settled.resolve(undefined)
      this.toolScopes.delete(exec.token)
      return next()
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.required.delete(agent); this.grants.delete(agent); this.scopeRequirements.delete(agent)
      for (const [token, entry] of this.toolScopes) if (entry.agent === agent) {
        entry.controller.abort(new Error('The execution owner was disposed'))
        entry.settled.resolve(undefined)
        this.toolScopes.delete(token)
      }
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && this.activeJobs(agent).length === 0) { this.required.delete(agent); this.grants.delete(agent); this.scopeRequirements.delete(agent) }
    })
    ctx.inject(['jobs'], (jobCtx) => {
      jobCtx.jobs.events.subscribe({ owners: 'all' }, (event) => {
        const ownerId = event.type === 'output' ? event.owner : event.job.owner
        const agent = ownerId === undefined ? undefined : ctx.agents.get(ownerId)
        if (agent?.status === 'idle' && this.activeJobs(agent).length === 0) {
          this.required.delete(agent)
          this.grants.delete(agent)
          this.scopeRequirements.delete(agent)
        }
      })
    })
    ctx.effect(() => {
      /* v8 ignore next -- Cordis resolves the schema default before mounting this plugin. */
      const work = this.watch(config.reconnectDelayMs ?? 1000)
      return async () => {
        this.lifetime.abort(new Error('Gateway execution authorization provider stopped'))
        await work
        await Promise.allSettled([...this.checks])
      }
    }, 'gateway-execution: authorization updates')
  }

  private denied(capability: ExecutionCapability, message: string): RemoteError<'execution/forbidden'> {
    return new RemoteError('execution/forbidden', message, { capability })
  }

  private toolScope(exec: ToolExecution, agent: Agent): ExecutionInheritance {
    const previous = this.toolScopes.get(exec.token)
    if (previous !== undefined) {
      if (previous.agent !== agent) throw this.denied('execute', 'The tool execution owner changed.')
      return previous.scope
    }
    const parent = exec.parent === undefined ? undefined : this.toolScopes.get(exec.parent.token)
    if (exec.parent !== undefined && (parent === undefined || parent.agent !== agent)) {
      throw this.denied('execute', 'The parent tool execution identity is unavailable.')
    }
    const scope = parent?.scope ?? this.capture(agent)
    this.toolScopes.set(exec.token, { agent, scope, controller: new AbortController(), settled: Promise.withResolvers<undefined>() })
    return scope
  }

  private capabilityFor(agent: Agent): ExecutionCapability {
    const ctx = this.dependencies.ctx
    if (ctx.permissionPresets.current(agent.session) === AUTO_PRESET) return 'auto-review'
    return ctx.sandboxPolicy.resolve({ session: agent.session }).mode === 'danger-full-access'
      ? 'plugin-management' : 'execute'
  }

  private async post(
    path: string,
    body: unknown,
    principal?: GatewayRequestPrincipal,
    signal?: AbortSignal,
    onOperationId?: (id: string) => void,
  ): Promise<unknown> {
    this.lifetime.signal.throwIfAborted()
    const operationSignal = signal === undefined ? this.lifetime.signal : AbortSignal.any([signal, this.lifetime.signal])
    const response = await this.dependencies.ctx.gatewayRuntime.request(`/internal/runtime/execution${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      ...(principal === undefined ? {} : { principal }),
      signal: operationSignal,
    })
    if (!response.ok) {
      if (path === '/desktop-authorize' && await desktopApplicationRequired(response, operationSignal)) throw new DesktopApplicationRequiredError()
      discardGatewayRead(response.body)
      throw this.denied('execute', 'The Gateway refused execution authorization. Use a verified account and an ordinary permission mode.')
    }
    const operationId = response.headers.get('x-dsh-operation-id')
    if (onOperationId !== undefined && operationId !== null && operationId.length > 0 && operationId.length <= 64) {
      onOperationId(operationId)
    }
    return response.status === 204 ? undefined : readGatewayResponseJson(response, undefined, operationSignal)
  }

  private mirror(session: Session): ExecutionProjectionState {
    const projected = this.dependencies.ctx.sessionProjections.stateOf(session, 'gateway-execution')
    /* v8 ignore next -- this provider owns the registry entry for its entire mounted lifetime. */
    if (projected === undefined) throw new Error('Gateway execution projection is unavailable')
    return projected.seeded && projected.inheritance === null && projected.state.inputs.length === 0
      ? { ...projected, unverified: true } : projected
  }

  private record(session: Session, state: ExecutionState): void {
    this.ensureScopedProtocol(session, state.scopeId)
    const current = this.mirror(session).state
    if (state.scopeId !== undefined) {
      if (JSON.stringify(current) !== JSON.stringify(state)) session.append('gateway/execution', { kind: 'accepted', state })
      return
    }
    if (BigInt(state.revision) < BigInt(current.revision)) return
    if (state.revision === current.revision && JSON.stringify(current) !== JSON.stringify(state)) {
      throw new Error('Gateway execution revision changed without advancing')
    }
    if (current.actors.some(actor => !state.actors.some(next => next.userId === actor.userId))
      || (current.unverifiedHistory && !state.unverifiedHistory)) {
      throw new Error('Gateway execution participants cannot be removed')
    }
    if (JSON.stringify(current) !== JSON.stringify(state)) {
      session.append('gateway/execution', { kind: 'accepted', state })
    }
    this.mirror(session)
  }

  private ensureScopedProtocol(session: Session, scopeId: ExecutionScopeId | undefined): void {
    if (scopeId !== undefined && !this.mirror(session).scopedProtocol) session.append('gateway/scoped-execution', { version: 1 })
  }

  private register(session: Session): Promise<void> {
    return this.registerHeader(session.header, session)
  }

  /** Cancel one caller's wait without cancelling the provider-owned shared registration. */
  private async registerForOperation(session: Session, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const registration = this.register(session)
    if (signal === undefined) return registration
    const aborted = Promise.withResolvers<never>()
    const listener = addAbortListener(signal, () => {
      const reason: unknown = signal.reason
      aborted.reject(reason)
    })
    try {
      await Promise.race([registration, aborted.promise])
      signal.throwIfAborted()
    } finally { listener[Symbol.dispose]() }
  }

  private registerHeader(header: SessionHeader, live?: Session, ancestors: ReadonlySet<SessionId> = new Set()): Promise<void> {
    if (ancestors.has(header.id)) return Promise.reject(new Error('Gateway execution lineage contains a cycle'))
    const lineage = new Set([...ancestors, header.id])
    const previous = this.registration.get(header.id)
    if (previous !== undefined) return previous
    const task = (async () => {
      if (header.parentSession !== undefined) {
        if (lineage.has(header.parentSession)) throw new Error('Gateway execution lineage contains a cycle')
        const registered = this.registration.get(header.parentSession)
        if (registered !== undefined) await registered
        else {
          using parent = await this.dependencies.ctx.sessionQuery.observeSession(header.parentSession)
          await this.registerHeader(parent.header, undefined, lineage)
        }
      }
      if (live !== undefined && this.dependencies.ctx.gatewayRuntime.identity.kind === 'project') await this.dependencies.ctx.sessions.flush(live)
      await this.post('/register-session', {
        sessionId: header.id,
        ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
        isSeeded: header.isSeeded,
      })
    })().catch((error: unknown) => {
      this.registration.delete(header.id)
      throw error
    })
    this.registration.set(header.id, task)
    return task
  }

  private async restoreInheritance(session: Session, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const scope = this.mirror(session).inheritance
    if (scope !== null && this.inherited.get(session) !== scope) {
      const state = await this.post('/inherit', { sessionId: session.id, ...scope, scoped: true }, undefined, signal)
      signal?.throwIfAborted()
      if (this.mirror(session).state.scopeId === undefined) this.record(session, executionState(state))
      this.inherited.set(session, scope)
    }
  }

  override async enterProjectReply(agent: Agent, reply: SessionEvent<'user/message'>, scopeId: ExecutionScopeId, turn: number, signal: AbortSignal): Promise<void> {
    const ctx = this.dependencies.ctx
    signal.throwIfAborted()
    const inputId = executionInputOf(reply.data)
    if (ctx.gatewayRuntime.identity.kind !== 'project' || !agent.session.isOwnSeq(reply.seq)
      || !ctx.agents.roots().includes(agent) || reply.data.source.kind !== 'user-question-reply'
      || reply.data.source.projectDecision === undefined || inputId === undefined) {
      throw this.denied('execute', 'The committed project decision is unavailable.')
    }
    const work = ctx.get('userQuestions')?.projectWork(agent.session).get(reply.data.source.projectDecision.id)
    if (work?.reply?.seq !== reply.seq || work.reply.id !== reply.data.id
      || work.reply.version !== reply.data.source.projectDecision.version
      || work.continuedTurn !== turn || work.scopeId !== scopeId
      || work.needsReview || work.complete) throw this.denied('execute', 'The original project work is unavailable.')
    let state = executionState(await this.post('/enter', {
      sessionId: agent.id, inputId, messageId: reply.data.id, contentHash: inputDigest(reply.data.content),
      currentScopeId: scopeId, unverifiedHistory: false,
    }, undefined, signal))
    if (state.scopeId === undefined || !state.inputs.includes(inputId) || state.unverifiedHistory) {
      throw this.denied('execute', 'The original work and adopted answer could not be verified.')
    }
    const prior = this.admittedTurns.get(agent) === turn ? this.currentStep.get(agent) : undefined
    if (prior?.scopeId !== undefined && prior.scopeId !== state.scopeId) {
      state = executionState(await this.post('/combine', {
        sessionId: agent.id, scopeIds: [prior.scopeId, state.scopeId], unverified: false,
      }, undefined, signal))
      if (state.scopeId === undefined || state.unverifiedHistory || !state.inputs.includes(inputId)
        || !prior.inputs.every(input => state.inputs.includes(input))) {
        throw this.denied('execute', 'The project decision participants could not be verified together.')
      }
    }
    signal.throwIfAborted()
    if (!ctx.agents.roots().includes(agent) || ctx.sessions.get(agent.id) !== agent.session) {
      throw this.denied('execute', 'The original project conversation is unavailable.')
    }
    this.admittedTurns.set(agent, turn)
    this.currentStep.set(agent, state)
    this.record(agent.session, state)
  }

  /**
   * Attest a new or edited human message using its live HTTP caller; managed
   * webhook dispatch attests through its purpose-bound Gateway assertion instead.
   * @param session - actual target Session, never a caller-supplied actor.
   * @param message - admitted content; project human-source attribution is replaced by the live caller snapshot.
   * @returns a frozen message carrying the immutable input reference and project human attribution when applicable.
   */
  async stamp(session: Session, message: UserMessage): Promise<UserMessage> {
    const principal = this.admissionPrincipal()
    if (principal === undefined) throw this.denied('execute', 'A verified interactive caller is required.')
    if (!this.watching && this.watchGeneration > 0) await this.waitForReconnection(principal)
    const previousInputId = executionInputOf(message)
    const registerRoot = principal.claims.personalDraft === 'admit-input' && previousInputId === undefined
      && this.unregisteredDrafts.has(session) && !this.registration.has(session.id)
    if (!registerRoot) await this.register(session)
    const value = await this.post('/input', {
      sessionId: session.id, messageId: message.id, kind: 'message', contentHash: inputDigest(message.content),
      ...(previousInputId === undefined ? {} : { previousInputId }),
      ...(registerRoot ? { registerRoot: true } : {}),
    }, principal)
    if (typeof value !== 'object' || value === null || !('inputId' in value) || typeof value.inputId !== 'string') {
      throw new TypeError('invalid Gateway input registration')
    }
    const claims = principal.claims
    const participant = claims.scope.kind === 'project' && ['user', 'user-question-reply'].includes(message.source.kind)
      ? { userId: claims.user.id, username: claims.user.username, displayName: claims.user.displayName,
        role: claims.user.role, scope: { kind: 'project' as const, projectId: claims.scope.projectId,
          projectName: claims.scope.projectName, mode: claims.scope.mode },
        ...(claims.share === undefined ? {} : { share: { ...claims.share, sessionId: SessionId(claims.share.sessionId) } }) }
      : undefined
    const stamped = freezeMessage({ ...message, source: { ...message.source, gatewayExecutionInput: value.inputId,
      ...(participant === undefined ? {} : { participant }) } })
    executionInputOf(stamped)
    if (registerRoot && !this.registration.has(session.id)) this.registration.set(session.id, Promise.resolve())
    this.unregisteredDrafts.delete(session)
    return stamped
  }

  /**
   * Verified caller allowed to admit execution inputs: an interactive principal
   * without a restricted purpose, or the managed webhook dispatch assertion.
   * @returns the caller to attest inputs under, or undefined.
   */
  private admissionPrincipal(): GatewayRequestPrincipal | undefined {
    const interactive = this.dependencies.ctx.gatewayRuntime.interactive()
    if (interactive !== undefined && interactive.claims.purpose === undefined) return interactive
    const webhook = this.webhookAdmission.getStore()
    return webhook?.active === true && webhook.principal.claims.expiresAt > Date.now() ? webhook.principal : undefined
  }

  /**
   * Atomically claim a human answer and include its verified responder.
   * @param session - Session that owns the pending question.
   * @param questionId - exact question request identity verified by the caller.
   * @param answer - validated answer which the caller will deliver to the tool.
   * @returns whether this responder owns the committed answer.
   */
  async answer(session: Session, questionId: ExecutionQuestionId, answer: unknown,
    scope?: ExecutionInheritance, callId?: string): Promise<boolean> {
    const principal = this.dependencies.ctx.gatewayRuntime.interactive()
    if (principal === undefined || principal.claims.purpose !== undefined) throw this.denied('execute', 'A verified answerer is required.')
    if (scope?.scopeId === undefined && this.mirror(session).state.scopeId !== undefined) {
      throw this.denied('execute', 'The question execution scope is unavailable. Cancel the legacy question before continuing.')
    }
    await this.register(session)
    const value = await this.post('/question', { sessionId: session.id, questionId, answer, scopeId: scope?.scopeId, callId }, principal)
    if (typeof value !== 'object' || value === null || !('claimed' in value) || typeof value.claimed !== 'boolean') {
      throw new TypeError('invalid Gateway question claim')
    }
    if (!value.claimed) return false
    const state = executionState(value)
    if (scope?.scopeId !== undefined) await this.advanceScope(session, { ...scope, scopeId: scope.scopeId }, state)
    else {
      if (this.mirror(session).state.scopeId !== undefined) {
        throw this.denied('execute', 'The question execution scope is unavailable. Cancel the legacy question before continuing.')
      }
      this.record(session, state)
    }
    return true
  }

  runCaptured<T>(agent: Agent, scope: ExecutionInheritance, work: () => T): T {
    if (scope.parentSessionId !== agent.id || this.dependencies.ctx.agents.get(agent.id) !== agent) {
      throw this.denied('execute', 'The captured execution owner is unavailable.')
    }
    return this.execution.run({ agent, scope }, work)
  }

  async runRequest<T>(agent: Agent, input: unknown, work: () => T): Promise<Awaited<T>> {
    const principal = this.dependencies.ctx.gatewayRuntime.interactive()
    if (principal === undefined || principal.claims.purpose !== undefined) return await work()
    await this.register(agent.session)
    await this.restoreInheritance(agent.session)
    const inherited = this.execution.getStore()?.agent === agent || !this.dependencies.ctx.agents.roots().includes(agent)
    const currentScopeId = inherited ? this.currentScope(agent).scopeId : null
    if (currentScopeId === undefined) throw this.denied('execute', 'The delegated execution scope is unavailable.')
    const message = await this.stamp(agent.session, createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: JSON.stringify(input) }],
    }))
    const state = executionState(await this.post('/enter', { sessionId: agent.id,
      inputId: executionInputOf(message), messageId: message.id, contentHash: inputDigest(message.content),
      currentScopeId, unverifiedHistory: false,
    }))
    this.ensureScopedProtocol(agent.session, state.scopeId)
    const scope = this.scopeOf(agent.id, state)
    return await this.runCaptured(agent, scope, work)
  }

  private scopeOf(sessionId: SessionId, state: ScopedState): CapturedScope
  private scopeOf(sessionId: SessionId, state: ExecutionState): ExecutionInheritance
  private scopeOf(sessionId: SessionId, state: ExecutionState): ExecutionInheritance {
    return executionScope({ parentSessionId: sessionId, scopeId: state.scopeId, inputs: state.inputs,
      primaryActorUserId: state.primaryActorUserId, unverifiedHistory: state.unverifiedHistory || state.inputs.length === 0 })
  }

  private currentScope(agent: Agent): ExecutionInheritance {
    const captured = this.execution.getStore()
    const mirror = this.mirror(agent.session)
    const current = captured?.agent === agent ? captured.scope : executionScope({ ...this.scopeOf(agent.id, mirror.state),
      unverifiedHistory: mirror.unverified || mirror.state.inputs.length === 0 })
    return this.resolvedScope(current)
  }

  private resolvedScope(scope: CapturedScope): CapturedScope
  private resolvedScope(scope: ExecutionInheritance): ExecutionInheritance
  private resolvedScope(scope: ExecutionInheritance): ExecutionInheritance {
    let current = scope
    const session = this.dependencies.ctx.sessions.get(scope.parentSessionId)
    const updates = session === undefined ? undefined : this.answeredScopes.get(session)
    for (;;) {
      const update = current.scopeId === undefined ? undefined : updates?.get(current.scopeId)
      if (update === undefined || update.scopeId === current.scopeId) return current
      current = this.scopeOf(scope.parentSessionId, update)
    }
  }

  private advanceScope(session: Session, original: CapturedScope, admitted: ExecutionState): Promise<void> {
    const previous = this.scopeAdvances.get(session)
    const task = (async () => {
      // The previous caller observes its own failure; a later answer still verifies its exact origin.
      await previous?.catch(() => {})
      await this.advanceScopeAdmitted(session, original, admitted)
    })()
    this.scopeAdvances.set(session, task)
    this.checks.add(task)
    const settled = () => {
      if (this.scopeAdvances.get(session) === task) this.scopeAdvances.delete(session)
      this.checks.delete(task)
    }
    void task.then(settled, settled)
    return task
  }

  private async advanceScopeAdmitted(session: Session, original: CapturedScope, admitted: ExecutionState): Promise<void> {
    if (admitted.scopeId === undefined) throw this.denied('execute', 'The Gateway response omitted the captured execution scope.')
    const latest = this.resolvedScope(original)
    const state = latest.scopeId === original.scopeId ? admitted : executionState(await this.post('/combine', {
      sessionId: session.id, scopeIds: [latest.scopeId, admitted.scopeId], unverified: false,
    }))
    if (state.scopeId === undefined) throw this.denied('execute', 'The Gateway response omitted the merged execution scope.')
    const scoped: ScopedState = { ...state, scopeId: state.scopeId }
    let updates = this.answeredScopes.get(session)
    if (updates === undefined) this.answeredScopes.set(session, updates = new Map<ExecutionScopeId, ScopedState>())
    if (state.scopeId !== original.scopeId) updates.set(original.scopeId, scoped)
    if (state.scopeId !== latest.scopeId) updates.set(latest.scopeId, scoped)
    const agent = this.dependencies.ctx.agents.get(session.id)
    const required = agent?.session === session ? this.scopeRequirements.get(agent) : undefined
    const previous = required?.get(latest.scopeId)
    if (previous !== undefined) {
      required?.set(state.scopeId, { scope: this.scopeOf(session.id, scoped), state: scoped, capabilities: new Set(previous.capabilities) })
    }
    for (;;) {
      const current = this.mirror(session).state
      if (current.scopeId === state.scopeId || current.scopeId === undefined) return
      const exact = current.scopeId === original.scopeId || current.scopeId === latest.scopeId
      if (!exact && (original.inputs.length === 0 || !original.inputs.every(input => current.inputs.includes(input)))) return
      const combined = exact ? state : executionState(await this.post('/combine', {
        sessionId: session.id, scopeIds: [current.scopeId, state.scopeId], unverified: false,
      }))
      if (this.mirror(session).state.scopeId !== current.scopeId) continue
      this.record(session, combined)
      if (agent?.session === session) this.currentStep.set(agent, combined)
      return
    }
  }

  /**
   * Capture delegation restrictions synchronously before child creation awaits.
   * @param agent - exact live parent Agent.
   * @returns immutable references to the parent's currently confirmed participants.
   */
  capture(agent: Agent): ExecutionInheritance {
    if (this.dependencies.ctx.agents.get(agent.id) !== agent) throw this.denied('execute', 'The execution owner is no longer active.')
    const scope = this.currentScope(agent)
    return executionScope(scope)
  }

  current(): ExecutionInheritance | undefined {
    const captured = this.execution.getStore()
    return captured === undefined ? undefined : this.capture(captured.agent)
  }

  /**
   * Read current authority without starting an Agent or restricting it to a fork prefix.
   * @param sessionId - source whose write ACL the fork transport has checked.
   * @returns the selected execution references; historical audit participants do not replace them.
   */
  async captureSession(sessionId: SessionId): Promise<ExecutionInheritance> {
    const live = this.dependencies.ctx.sessions.get(sessionId)
    let unverified: boolean
    let current: ExecutionState | undefined
    if (live !== undefined) {
      await this.register(live)
      unverified = this.mirror(live).unverified
      current = this.mirror(live).state
    } else {
      using observed = await this.dependencies.ctx.sessionQuery.observeSession(sessionId)
      await this.registerHeader(observed.header)
      let projected = EXECUTION_PROJECTION.init(observed.header, observed.inheritedEventCount)
      for (const event of observed.events) projected = EXECUTION_PROJECTION.apply(projected, event)
      current = projected.state
      unverified = projected.unverified
        || (projected.seeded && projected.inheritance === null && projected.state.inputs.length === 0)
    }
    const state = executionState(await this.post('/capture', { sessionId, scopeId: current.scopeId }))
    return executionScope({ parentSessionId: sessionId, scopeId: state.scopeId, inputs: state.inputs,
      primaryActorUserId: state.primaryActorUserId,
      unverifiedHistory: unverified || state.unverifiedHistory || state.inputs.length === 0 })
  }

  /**
   * Record captured restrictions inside the unpublished child setup.
   * @param session - newly created child's own Session.
   * @param scope - parent restrictions captured before asynchronous creation.
   */
  inherit(session: Session, scope: ExecutionInheritance): void {
    this.ensureScopedProtocol(session, scope.scopeId)
    session.append('gateway/execution', { kind: 'inherit', scope })
  }

  /**
   * Retain a captured sender or same-Session job origin before delivering its content.
   * @param session - recipient owned by this runtime.
   * @param scope - sender identity captured at message creation.
   * @param messageId - durable message identity, stable across delivery retries.
   * @param signal - caller's delivery cancellation.
   * @returns recipient scope retaining this delivery's primary actor.
   */
  async relay(session: Session, scope: ExecutionInheritance, messageId: MessageId, signal?: AbortSignal): Promise<ExecutionInheritance> {
    await this.registerForOperation(session, signal)
    const state = scope.parentSessionId === session.id
      ? executionState(await this.post(scope.scopeId === undefined ? '/combine' : '/capture', scope.scopeId === undefined
        ? { sessionId: session.id, scopeIds: [], unverified: true } : { sessionId: session.id, scopeId: scope.scopeId }, undefined, signal))
      : executionState(await this.post('/relay', {
        sessionId: session.id, senderSessionId: scope.parentSessionId, messageId, scoped: true,
        inputs: scope.inputs, scopeId: scope.scopeId, primaryActorUserId: scope.primaryActorUserId,
        unverifiedHistory: scope.unverifiedHistory,
      }, undefined, signal))
    this.ensureScopedProtocol(session, state.scopeId)
    const operation = this.execution.getStore()
    if (operation?.agent.session === session && operation.scope.scopeId !== undefined && state.scopeId !== undefined) {
      const combined = executionState(await this.post('/combine', { sessionId: session.id,
        scopeIds: [this.resolvedScope(operation.scope).scopeId, state.scopeId], unverified: false,
      }, undefined, signal))
      await this.advanceScope(session, { ...operation.scope, scopeId: operation.scope.scopeId }, combined)
    }
    return executionScope({ parentSessionId: session.id, scopeId: state.scopeId, inputs: state.inputs,
      primaryActorUserId: state.inputs.length === 0 ? undefined : scope.primaryActorUserId ?? state.primaryActorUserId,
      unverifiedHistory: state.unverifiedHistory || scope.unverifiedHistory })
  }

  /**
   * Check every participant against current Gateway permissions.
   * @param capability - privilege needed by the real operation.
   * @param agent - exact executing Agent, including Host-owned PTC calls.
   * @param signal - cancellation owned by that operation.
   * @param execution - original tool token for checks that precede other execution wrappers.
   * @returns Gateway-confirmed participants for auditing and attribution; permission checks do not bill model requests.
   */
  async authorize(capability: ExecutionCapability, agent: Agent, signal?: AbortSignal, execution?: ToolExecution): Promise<ExecutionState> {
    return this.authorizeOperation(capability, agent, signal, execution === undefined ? {} : { execution })
  }

  private async authorizeOperation(
    capability: ExecutionCapability,
    agent: Agent,
    signal: AbortSignal | undefined,
    { execution, onOperationId, desktop }: { execution?: ToolExecution; onOperationId?: (id: string) => void; desktop?: string },
  ): Promise<ExecutionState> {
    if (!this.available(agent)) throw this.denied(capability, 'Gateway execution authorization is unavailable.')
    const scope = execution === undefined ? this.currentScope(agent) : this.resolvedScope(this.toolScope(execution, agent))
    const generation = this.watchGeneration
    const invalidation = this.invalidationOf(agent, scope)
    const pending: PendingAuthorization = { users: new Set(), invalidated: false }
    this.pendingAuthorizations.add(pending)
    try {
      await this.registerForOperation(agent.session, signal)
      await this.restoreInheritance(agent.session, signal)
      if (capability !== 'execute' && (scope.scopeId === undefined ? this.mirror(agent.session).unverified : scope.unverifiedHistory)) {
        throw this.denied(capability, 'This execution includes input without verified human identity. Use an ordinary permission mode.')
      }
      const address = { sessionId: agent.id, scopeId: scope.scopeId }
      let state: ExecutionState
      if (desktop === undefined) {
        state = executionState(await this.post('/authorize', {
          ...address, capability, unverifiedHistory: scope.unverifiedHistory,
        }, undefined, signal, onOperationId))
      } else {
        const owners = this.desktopOwners(agent)
        state = executionState(await this.post('/desktop-authorize', { ...address, desktop, ownerSessionIds: owners }, undefined, signal))
        if (!this.available(agent) || JSON.stringify(owners) !== JSON.stringify(this.desktopOwners(agent))) {
          throw this.denied('desktop', 'Desktop runtime ownership changed during authorization.')
        }
      }
      if (!this.available(agent) || generation !== this.watchGeneration || invalidation !== this.invalidationOf(agent, scope)
        || pending.invalidated || state.actors.some(actor => pending.users.has(actor.userId))
        || signal?.aborted
        || this.dependencies.ctx.agents.get(agent.id) !== agent
        || (scope.scopeId === undefined && BigInt(state.revision) < BigInt(this.mirror(agent.session).state.revision))
        || (scope.scopeId !== undefined
          && (state.scopeId !== scope.scopeId || this.resolvedScope(scope).scopeId !== scope.scopeId))) {
        throw this.denied(capability, 'Execution authorization changed while the operation was being checked.')
      }
      if (state.scopeId === undefined) this.record(agent.session, state)
      let required = this.required.get(agent)
      if (required === undefined) this.required.set(agent, required = new Set())
      required.add(capability)
      let scopes = this.scopeRequirements.get(agent)
      if (scopes === undefined) this.scopeRequirements.set(agent, scopes = new Map<string, RequiredScope>())
      const key = scope.scopeId ?? 'legacy'
      let entry = scopes.get(key)
      if (entry === undefined) {
        const admitted = scope.scopeId === undefined ? this.scopeOf(agent.id, state) : scope
        scopes.set(key, entry = { scope: admitted, state, capabilities: new Set() })
      } else if (scope.scopeId === undefined && entry.state.revision !== state.revision) {
        entry.scope = this.scopeOf(agent.id, state)
        entry.state = state
      }
      entry.capabilities.add(capability)
      let grants = this.grants.get(agent)
      if (grants === undefined) this.grants.set(agent, grants = new Map<ExecutionCapability, string>())
      grants.set(capability, state.revision)
      if (desktop !== undefined) {
        let desktops = this.desktops.get(agent)
        if (desktops === undefined) this.desktops.set(agent, desktops = new Set())
        desktops.add(desktop)
      }
      return state
    } finally {
      this.pendingAuthorizations.delete(pending)
    }
  }

  /**
   * Validate root-shared consent for the actual executing desktop resource.
   * @param agent - live caller; PTC uses its owning Agent.
   * @param desktop - resource selected by the deployment policy.
   * @param signal - driver cancellation.
   * @returns canonical actor state after qualification and consent checks.
   */
  async authorizeDesktop(agent: Agent, desktop: string, signal: AbortSignal): Promise<ExecutionState> {
    // Legacy unverified history must reach /authorize to persist the restriction before refusal.
    if (this.available(agent) && this.currentScope(agent).unverifiedHistory) await this.authorize('desktop', agent, signal)
    return this.authorizeOperation('desktop', agent, signal, { desktop })
  }

  /** Later revocation stops a turn only while it requests or holds the desktop; each new operation is authorized again. */
  private releaseDesktop(root: Agent): void {
    for (const agent of new Set([root, ...this.dependencies.ctx.agents.list()])) {
      if (agent !== root && this.desktopOwners(agent).at(-1) !== root.id) continue
      this.desktops.delete(agent)
      for (const entry of this.scopeRequirements.get(agent)?.values() ?? []) entry.capabilities.delete('desktop')
    }
  }

  /**
   * Resolve live runtime owners for desktop consent inheritance.
   * @param agent - the exact registered desktop caller.
   * @returns immediate parent through runtime root; historical lineage supplies no ownership.
   */
  private desktopOwners(agent: Agent): SessionId[] {
    const registry = this.dependencies.ctx.agents
    const owners: SessionId[] = [], visited = new Set<Agent>([agent])
    let current = agent
    while (!registry.roots().includes(current)) {
      const parent = registry.list().find(candidate => registry.isOwnedBy(current.id, candidate))
      if (parent === undefined || visited.has(parent)) throw this.denied('desktop', 'The live desktop ownership chain is unavailable.')
      owners.push(parent.id)
      visited.add(parent)
      current = parent
    }
    return owners
  }

  /**
   * Validate the live selector before choosing a privileged preset; execution checks its own participants.
   * @param agent - Agent whose preset will change.
   * @param preset - requested preset; ordinary modes remain selectable without privilege.
   */
  async authorizeSelection(agent: Agent, preset: string): Promise<void> {
    if (preset !== 'auto' && preset !== 'danger-full-access') return
    const capability = preset === 'auto' ? 'auto-review' : 'plugin-management'
    const principal = this.admissionPrincipal()
    if (principal === undefined) {
      await this.authorize(capability, agent)
      return
    }
    await this.register(agent.session)
    await this.post('/selection', { sessionId: agent.id, capability }, principal)
  }

  private available(agent: Agent): boolean {
    return this.watching && this.dependencies.ctx.agents.get(agent.id) === agent
  }

  private stopped(): boolean {
    return this.lifetime.signal.aborted
  }

  private activeJobs(agent: Agent) {
    return this.dependencies.ctx.get('jobs')?.list(agent.id).filter(job => job.owner === agent.id
      && (job.status === 'running' || job.status === 'stopping')) ?? []
  }

  private invalidate(subject?: { userId?: number; projectId?: number }): void {
    const runtime = this.dependencies.ctx.gatewayRuntime.identity
    if (subject?.projectId !== undefined && (runtime.kind !== 'project' || runtime.id !== subject.projectId)) return
    for (const pending of this.pendingAuthorizations) {
      if (subject?.userId === undefined) pending.invalidated = true
      else pending.users.add(subject.userId)
    }
    const terminals = this.userTerminals.invalidate(subject).then(async () => {
      await this.dependencies.ctx.get('terminalController')?.drainRevoked()
    })
    this.ssh.invalidate(subject)
    this.verification?.invalidate(subject)
    this.checks.add(terminals)
    void terminals.catch((error: unknown) => { this.dependencies.ctx.logger.error('Revoked user terminal cleanup failed', error) })
      .finally(() => { this.checks.delete(terminals) })
    for (const agent of this.dependencies.ctx.agents.list()) {
      const active = new Map<string, { scope: ExecutionInheritance; state?: ExecutionState; capabilities: Set<ExecutionCapability> }>()
      const remember = (scope: ExecutionInheritance, state?: ExecutionState) => {
        const resolved = this.resolvedScope(scope), key = resolved.scopeId ?? 'legacy'
        const known = this.scopeRequirements.get(agent)?.get(key)
        active.set(key, known ?? { scope: resolved, ...(state === undefined ? {} : { state }), capabilities: new Set(['execute']) })
      }
      if (agent.status === 'running') remember(this.currentScope(agent), this.mirror(agent.session).state)
      for (const job of this.activeJobs(agent)) remember(job.executionScope ?? this.currentScope(agent))
      for (const entry of this.toolScopes.values()) if (entry.agent === agent) remember(entry.scope)
      const required = [...active.values()].filter(entry => subject?.userId === undefined || entry.state === undefined
        || entry.state.actors.some(actor => actor.userId === subject.userId))
      if (required.length === 0) continue
      let invalidations = this.invalidations.get(agent)
      if (invalidations === undefined) this.invalidations.set(agent, invalidations = new Map<string, number>())
      for (const entry of required) {
        const key = entry.scope.scopeId ?? 'legacy'
        invalidations.set(key, (invalidations.get(key) ?? 0) + 1)
      }
      const task = (async () => {
        const refused: ExecutionInheritance[] = []
        for (const entry of required) {
          try {
            if (subject === undefined) throw new Error('Gateway authorization updates were interrupted')
            await this.runCaptured(agent, entry.scope, async () => {
              for (const capability of entry.capabilities) {
                await this.authorize(capability, agent)
                if (capability === 'desktop') for (const desktop of this.desktops.get(agent) ?? []) {
                  await this.authorizeDesktop(agent, desktop, this.lifetime.signal)
                }
              }
            })
          } catch {
            // Only this captured execution failed its fresh check; other requests retain their own authority.
            refused.push(entry.scope)
          }
        }
        if (refused.length === 0 || this.dependencies.ctx.agents.get(agent.id) !== agent) return
        const denied = new Set(refused.map(scope => this.resolvedScope(scope).scopeId ?? 'legacy'))
        const affected = (scope: ExecutionInheritance) => subject === undefined || denied.has(this.resolvedScope(scope).scopeId ?? 'legacy')
        const reason = 'Gateway execution authority was revoked or could not be verified.'
        const waits: Promise<unknown>[] = []
        if (agent.status === 'running' && affected(this.currentScope(agent))) {
          this.grants.delete(agent)
          const stopped = subject?.userId !== undefined && (agent.inbox.nextStep.length > 0 || agent.inbox.nextTurn.length > 0)
            ? `${reason} Remaining queued input is kept. Send a new message to continue.` : reason
          agent.cancel({ kind: 'hook', reason: stopped }, subject?.userId === undefined ? undefined : { keepInbox: true })
          waits.push(agent.whenIdle())
        }
        for (const entry of this.toolScopes.values()) if (entry.agent === agent && affected(entry.scope)) {
          entry.controller.abort(new Error(reason))
          waits.push(this.waitForRevokedTool(entry))
        }
        const jobs = this.dependencies.ctx.get('jobs')
        if (jobs !== undefined) for (const job of this.activeJobs(agent)) {
          if (job.executionScope !== undefined && !affected(job.executionScope)) continue
          jobs.kill(job.id, agent.id, reason)
          waits.push(jobs.wait(job.id, this.jobStopTimeoutMs, agent.id).then((settled) => {
            if (settled.status === 'running' || settled.status === 'stopping') {
              throw new Error(`Revoked job ${job.id} has not released its resources.`)
            }
          }))
        }
        const settled = await Promise.allSettled(waits)
        const failures: unknown[] = settled.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : [])
        if (failures.length > 0) throw new AggregateError(failures, 'Revoked execution cleanup failed')
      })()
      this.checks.add(task)
      void task.finally(() => { this.checks.delete(task) }).catch((error: unknown) => {
        this.dependencies.ctx.logger.warn('Gateway execution cancellation did not settle: %o', error)
      })
    }
  }

  private invalidationOf(agent: Agent, scope: ExecutionInheritance): number {
    return this.invalidations.get(agent)?.get(scope.scopeId ?? 'legacy') ?? 0
  }

  private async waitForRevokedTool(entry: ToolScope): Promise<void> {
    const timer = new AbortController()
    try {
      await Promise.race([entry.settled.promise, delay(this.jobStopTimeoutMs, undefined, { signal: timer.signal }).then(() => {
        throw new Error('A revoked tool call has not released its resources.')
      })])
    } finally { timer.abort() }
  }

  /** Do not admit work into a disconnected execution stream. The original authority bounds the wait. */
  private async waitForReconnection(principal: GatewayRequestPrincipal): Promise<void> {
    const remaining = principal.claims.expiresAt - Date.now()
    if (remaining <= 0) throw this.denied('execute', 'Gateway execution authorization expired.')
    const signal = AbortSignal.any([this.lifetime.signal, principal.signal ?? this.lifetime.signal, AbortSignal.timeout(remaining)])
    const gate = Promise.withResolvers<void>()
    const wake = () => { gate.resolve() }
    this.watchWaiters.add(wake)
    signal.addEventListener('abort', wake, { once: true })
    try {
      if (!signal.aborted) await gate.promise
      if (signal.aborted || !this.watching || principal.claims.expiresAt <= Date.now()) {
        throw this.denied('execute', 'Gateway execution authorization is unavailable.')
      }
    } finally {
      signal.removeEventListener('abort', wake)
      this.watchWaiters.delete(wake)
    }
  }

  private async watch(reconnectDelayMs: number): Promise<void> {
    const signal = this.lifetime.signal
    while (!signal.aborted) {
      try {
        const ctx = this.dependencies.ctx
        const project = ctx.gatewayRuntime.identity.kind === 'project'
        const query = project ? '?projectQuestions=1' + (this.verification ? '&verification=1' : '') : ''
        const response = await ctx.gatewayRuntime.request('/internal/runtime/execution/watch' + query, { signal })
        if (!response.ok || response.body === null) {
          discardGatewayRead(response.body)
          throw new Error('Gateway execution updates unavailable')
        }
        const reader = response.body.getReader()
        const decoder = new TextDecoder('utf-8', { fatal: true })
        let pending = ''
        try {
          for (;;) {
            const chunk = await reader.read()
            if (chunk.done) throw new Error('Gateway execution update stream ended')
            pending += decoder.decode(chunk.value, { stream: true })
            for (let at = pending.indexOf('\n'); at >= 0; at = pending.indexOf('\n')) {
              if (at > MAX_UPDATE_CHARS) throw new Error('Gateway execution update exceeds its limit')
              const update: unknown = JSON.parse(pending.slice(0, at))
              pending = pending.slice(at + 1)
              if (typeof update !== 'object' || update === null || !('type' in update)) throw new Error('invalid execution update')
              if (update.type === 'ready') {
                this.watchGeneration++
                this.verificationWatching = !!this.verification && 'verification' in update && update.verification === true
                this.watching = true
                for (const wake of this.watchWaiters) wake()
                if (project) ctx.emit('project-questions/changed')
              } else if (this.verificationWatching && update.type === 'verification/changed') {
                this.verification?.invalidate()
              } else if (project && this.watching && update.type === 'project-questions/changed') {
                ctx.emit('project-questions/changed')
              }
              else if (update.type === 'heartbeat' && this.watching) { /* connection liveness never grants authority */ }
              else if (update.type === 'invalidate') {
                const subject = update as { userId?: unknown; projectId?: unknown }
                if ((subject.userId !== undefined && (!Number.isSafeInteger(subject.userId) || Number(subject.userId) < 1))
                  || (subject.projectId !== undefined && (!Number.isSafeInteger(subject.projectId) || Number(subject.projectId) < 1))) {
                  throw new Error('invalid execution update subject')
                }
                this.invalidate(subject as { userId?: number; projectId?: number })
              } else throw new Error('unknown execution update')
            }
            if (pending.length > MAX_UPDATE_CHARS) throw new Error('Gateway execution update exceeds its limit')
          }
        } finally {
          discardGatewayRead(reader)
          reader.releaseLock()
        }
      } catch {
        this.watchGeneration++
        this.verificationWatching = false
        this.watching = false
        this.invalidate()
        if (this.stopped()) break
        try { await delay(reconnectDelayMs, undefined, { signal }) } catch { /* own shutdown interrupts reconnect delay */ }
      }
    }
  }
}

export default GatewayExecution
