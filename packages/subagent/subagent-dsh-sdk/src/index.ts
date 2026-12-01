/**
 * Out-of-process SDK subagent backend. Each child is a complete DeepSeek
 * Harness runtime in its own process — own `cordis.yml`-decided composition,
 * session, model route, and tools — driven over stdio JSON-RPC through the
 * TypeScript SDK client, so it shares no Cordis context and advertises no
 * parent-enforced start capabilities. The child retains its parent's origin
 * directory while starting in the directory selected by the subagent service.
 * This plugin uses named exports only; a default would hide its loader
 * metadata (see `docs/postmortem/0001-acp-default-export-drops-inject.md`).
 * @module @deepseek-ai/dsh-subagent-dsh-sdk
 */

import { statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SubagentCapabilities, SubagentProvider, ResolvedSubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import { assertPositiveFinite, assertUsableCwd, NO_START_CAPABILITIES, SubagentError } from '@deepseek-ai/dsh-subagent'
import {
  DEFAULT_DISPOSE_EOF_GRACE_MS,
  DEFAULT_DISPOSE_GRACE_MS,
  DEFAULT_INITIALIZE_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  sdkConfigurationFailure,
  type SdkRunSpec,
} from './run.ts'
import { SdkRunLifetime } from './admission.ts'

export const name = 'subagent-dsh-sdk'
export const inject = ['subagents']

/** Config: how to spawn and drive the child SDK runtime process. */
export interface Config {
  /** Maximum serialized private parent-control request or response bytes. */
  maxControlBytes?: number
  /** Maximum simultaneous model spans and resource operations; HTTP concurrency permits two requests per operation. */
  maxControlOperations?: number
  /** Maximum duration of one private parent-control exchange. */
  controlRequestTimeoutMs?: number
  /** Polling interval and maximum held output read. */
  controlPollMs?: number
  /** Maximum joined control and resource shutdown time. */
  controlCleanupTimeoutMs?: number
  /** Provider name on `ctx.subagents` (default `dsh-sdk`). */
  providerName: string
  /** Explicit dsh CLI module, resolved and checked at plugin load; omission uses the SDK dependency. */
  dshBin?: string
  /** Named child profile (default `sdk`). */
  profile: string
  /** Ordered per-launch profile patch files, resolved and checked at plugin load. */
  patches: string[]
  /** Absolute isolated Harness home for every nested child process. */
  dshHome: string
  /** Provider route the child runtime initializes with (default `deepseek-official`). */
  provider: string
  /** Model the child runtime initializes with (default `deepseek-v4-flash`). */
  model: string
  /** Optional adapter-owned reasoning effort for the child runtime. */
  reasoningEffort?: ReasoningEffortId
  /** Optional per-request output-token cap for the child runtime. */
  maxTokens?: number
  /**
   * Extra environment variables for the child process — e.g. the child
   * runtime's own `DEEPSEEK_API_KEY`, or `DSH_CORDIS_CONFIG` naming its
   * config. Forwarded on top of a credential-scrubbed copy of the parent
   * env, so an explicit key here reaches the child while ambient secrets do
   * not leak implicitly.
   */
  env: Record<string, string>
  /** Bound (ms) on the child's protocol `initialize` handshake during start. */
  initializeTimeoutMs?: number
  /** Bound (ms) on the protocol `shutdown` exchange during dispose. */
  shutdownTimeoutMs?: number
  /**
   * Grace period (ms) for the child's EOF-driven quiesce on dispose — its
   * window to flush persistence and tear down its own nested subprocesses
   * before the parent escalates to a signal.
   */
  disposeEofGraceMs?: number
  /** Termination confirmation window (ms), including forced exit on every platform. */
  disposeGraceMs?: number
}

const MAX_TIMER_DELAY_MS = 2_147_483_647

export const Config: z<Config> = z.object({
  maxControlBytes: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(8 * 1024 * 1024),
  maxControlOperations: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(1024),
  controlRequestTimeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(1000),
  controlPollMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(100),
  controlCleanupTimeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(4000),
  providerName: z.string().default('dsh-sdk'),
  dshBin: z.string(),
  profile: z.string().default('sdk'),
  patches: z.array(z.string()).default([]),
  dshHome: z.string().required(),
  provider: z.string().default('deepseek-official'),
  model: z.string().default('deepseek-v4-flash'),
  reasoningEffort: z.string().min(1) as z<ReasoningEffortId>,
  maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  env: z.dict(z.string()).default({}),
  initializeTimeoutMs: z.number().default(DEFAULT_INITIALIZE_TIMEOUT_MS),
  shutdownTimeoutMs: z.number().default(DEFAULT_SHUTDOWN_TIMEOUT_MS),
  disposeEofGraceMs: z.number().default(DEFAULT_DISPOSE_EOF_GRACE_MS),
  disposeGraceMs: z.number().default(DEFAULT_DISPOSE_GRACE_MS),
})

/** The shape after schemastery applied the defaults (`maxTokens` has none). */
type ResolvedConfig = Required<Omit<Config, 'maxTokens' | 'dshBin' | 'reasoningEffort'>> & Pick<Config, 'maxTokens' | 'dshBin' | 'reasoningEffort'>

/** Resolve one configured runtime file against the harness launch directory and require a regular file. */
function resolveConfiguredFile(field: string, value: string): string {
  const path = resolve(value)
  try {
    if (statSync(path).isFile()) return path
  } catch {
    // The diagnostic below owns missing, inaccessible, and non-file paths uniformly.
  }
  throw new TypeError(`subagent-dsh-sdk ${field} must name an existing file: ${path}`)
}

/**
 * The SDK provider. It resolves Agent route options into the child runtime's
 * process-wide handshake; output schema, depth, and independent preset selection stay
 * unsupported because their ownership does not cross this process boundary.
 */
class SdkSubagentProvider implements SubagentProvider {
  private readonly lifetime: SdkRunLifetime
  readonly capabilities: SubagentCapabilities = { ...NO_START_CAPABILITIES, agentOptions: true }
  readonly agentRouteDefaults: Readonly<{ provider: string; model: string }>
  // Context contract: an out-of-process SDK child starts fresh — no parent conversation crosses the process boundary.
  readonly inheritsParentContext = false

  constructor(readonly name: string, private readonly ctx: Context, private readonly config: ResolvedConfig) {
    this.lifetime = new SdkRunLifetime(ctx, { maxBytes: config.maxControlBytes, maxOperations: config.maxControlOperations,
      requestTimeoutMs: config.controlRequestTimeoutMs, pollMs: config.controlPollMs, cleanupTimeoutMs: config.controlCleanupTimeoutMs })
    this.agentRouteDefaults = Object.freeze({ provider: config.provider, model: config.model })
  }

  start(request: ResolvedSubagentStartRequest) {
    if (request.signal.aborted) {
      throw new Error('subagent request was aborted before the SDK child started')
    }
    if (request.parent.session.header.sshTarget !== undefined) {
      throw new SubagentError('SDK subagents require a local Session. Choose a subagent provider that supports the Session’s SSH target.',
        'UNSUPPORTED_CAPABILITY')
    }
    let cwd: string
    try {
      cwd = assertUsableCwd('subagent-dsh-sdk', 'child cwd', request.cwd)
    } catch (error: unknown) {
      const failure = sdkConfigurationFailure(error)
      this.ctx.logger.warn(`subagent-dsh-sdk "${this.name}": child start failed: %o`, error)
      throw failure
    }
    const requested = request.agentOptions
    const maxTokens = requested?.maxTokens ?? this.config.maxTokens
    const reasoningEffort = requested?.reasoningEffort ?? this.config.reasoningEffort
    const route = {
      provider: requested?.provider ?? this.config.provider,
      model: requested?.model ?? this.config.model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
      ...maxTokens === undefined ? {} : { maxTokens },
    }
    const spec: SdkRunSpec = {
      ...this.config.dshBin === undefined ? {} : { dshBin: this.config.dshBin },
      profile: this.config.profile,
      patches: this.config.patches,
      dshHome: this.config.dshHome,
      cwd,
      originCwd: request.parent.session.header.cwd,
      ...route,
      env: this.config.env,
      initializeTimeoutMs: this.config.initializeTimeoutMs,
      shutdownTimeoutMs: this.config.shutdownTimeoutMs,
      disposeEofGraceMs: this.config.disposeEofGraceMs,
      disposeGraceMs: this.config.disposeGraceMs,
      onError: (error, stopReason) => {
        // The seam forbids `result` rejecting, so a child-level failure is
        // flattened to a stop reason — preserve it here rather than losing it.
        this.ctx.logger.warn(`subagent-dsh-sdk "${this.name}": child run failed (${stopReason}): ${error.message}`)
      },
    }
    return this.lifetime.start(request, spec)
  }
}

export function apply(ctx: Context, config: Config): void {
  // schemastery (Config) has already filled every defaulted field.
  const resolved = config as ResolvedConfig
  if (resolved.controlPollMs >= resolved.controlRequestTimeoutMs
    || resolved.controlRequestTimeoutMs >= resolved.controlCleanupTimeoutMs) {
    throw new TypeError('SDK parent control requires poll < request timeout < cleanup timeout.')
  }
  for (const field of ['initializeTimeoutMs', 'shutdownTimeoutMs', 'disposeEofGraceMs', 'disposeGraceMs'] as const) {
    assertPositiveFinite('subagent-dsh-sdk', field, resolved[field])
    if (resolved[field] > MAX_TIMER_DELAY_MS) {
      throw new TypeError(`subagent-dsh-sdk ${field} must be no greater than ${MAX_TIMER_DELAY_MS}`)
    }
  }
  if (resolved.maxTokens !== undefined && (!Number.isSafeInteger(resolved.maxTokens) || resolved.maxTokens <= 0)) {
    throw new TypeError('subagent-dsh-sdk maxTokens must be a positive safe integer')
  }
  if (!isAbsolute(resolved.dshHome)) throw new TypeError('subagent-dsh-sdk dshHome must be an absolute path')
  const validated: ResolvedConfig = {
    ...resolved,
    patches: resolved.patches.map((path, index) => resolveConfiguredFile(`patches[${String(index)}]`, path)),
    ...resolved.dshBin === undefined ? {} : { dshBin: resolveConfiguredFile('dshBin', resolved.dshBin) },
  }
  ctx.subagents.registerProvider(new SdkSubagentProvider(validated.providerName, ctx, validated))
}
