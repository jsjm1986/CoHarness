/**
 * Connection supervisor: owns the MCP client/transport generations for one
 * plugin instance, keeps the harness tool registry in sync with the live
 * generation, and — when the connection drops — restarts the configured
 * server with bounded exponential backoff.
 *
 * Each outage allows up to `maxAttempts` reconnect attempts. Delays double
 * from `initialDelayMs` up to `maxDelayMs`. A connection that lasts at least
 * `maxDelayMs` resets the count on disconnect. Shorter connections do not.
 * When the budget runs out, the supervisor stops reconnecting and queues
 * tool cleanup. A changed credential binding or a fresh instance resets the budget.
 *
 * @module
 */

import { assertRecoveryMcpConnection } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import { assertNever, deepEqualJson, type JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ServerContext } from './server-context.ts'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { waitForOperation, withDeadline } from './deadline.ts'
import { McpLocalError } from './diagnostic.ts'
import { McpProcessOwner } from './managed-stdio.ts'
import { loadConnectionDependencies } from './sdk.ts'
import { DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH } from './limits.ts'
import { McpToolLoader } from './tool-loading.ts'
import type { McpStatusCell } from './status.ts'
import type { McpCloseResult } from './types.ts'
import type { McpGeneration } from './generation.ts'
import { McpTemplateBinding } from './credentials.ts'
import { MissingTemplateValue } from './templates.ts'
import { McpToolRegistrationError, syncTools } from './tools.ts'
import type { ToolAttempt, ToolDisposers } from './tools.ts'
import type { Config } from './index.ts'

/** Automatic reconnect policy for one MCP server connection. */
export interface ReconnectConfig {
  /** Whether reconnect attempts run after a lost connection (default true). */
  enabled?: boolean
  /** Delay before the first reconnect attempt, in milliseconds (default 500). */
  initialDelayMs?: number
  /** Maximum reconnect delay cap for exponential backoff, in milliseconds (default 30000). */
  maxDelayMs?: number
  /** Maximum reconnect attempts per outage, including brief reconnections (default 10). */
  maxAttempts?: number
}

/** Resolved values used when a `reconnect` field is omitted. */
export const RECONNECT_DEFAULTS: Required<ReconnectConfig> = Object.freeze({
  enabled: true,
  initialDelayMs: 500,
  maxDelayMs: 30_000,
  maxAttempts: 10,
})

/** Maximum UTF-8 bytes accepted from a server's `instructions`, including attribution. */
export const DEFAULT_MAX_INSTRUCTION_BYTES = 32_768

/** The reconnect policy after `resolveReconnectPolicy` applies defaults and bounds. */
export type ResolvedReconnectPolicy = Readonly<Required<ReconnectConfig>>

/**
 * The one explicit resolve step from raw reconnect config to the policy the
 * supervisor runs. Programmatic construction may bypass Schemastery
 * normalization, so every default and bound is re-judged here — misconfiguration
 * fails the plugin instance at load.
 *
 * @param config - Raw `reconnect` config; omission uses the defaults.
 * @param path - Diagnostic prefix naming the config location in thrown messages.
 * @returns The frozen resolved policy.
 */
export function resolveReconnectPolicy(config: ReconnectConfig | undefined, path: string): ResolvedReconnectPolicy {
  if (config !== undefined) {
    for (const key of Object.keys(config)) {
      if (!Object.hasOwn(RECONNECT_DEFAULTS, key)) throw new Error(`${path}.${key} is not a reconnect option`)
    }
  }
  const enabled = config?.enabled ?? RECONNECT_DEFAULTS.enabled
  const initialDelayMs = config?.initialDelayMs ?? RECONNECT_DEFAULTS.initialDelayMs
  const maxDelayMs = config?.maxDelayMs ?? RECONNECT_DEFAULTS.maxDelayMs
  const maxAttempts = config?.maxAttempts ?? RECONNECT_DEFAULTS.maxAttempts
  /* jscpd:ignore-start — domain-specific delay validation parallels llm retry-policy; not extractable */
  if (!Number.isFinite(initialDelayMs) || initialDelayMs <= 0 || initialDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`${path}.initialDelayMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs <= 0 || maxDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`${path}.maxDelayMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (initialDelayMs > maxDelayMs) {
    throw new Error(`${path}.initialDelayMs must be less than or equal to maxDelayMs`)
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`${path}.maxAttempts must be a positive integer`)
  }
  /* jscpd:ignore-end */
  return Object.freeze({ enabled, initialDelayMs, maxDelayMs, maxAttempts })
}

/** Result from the initial connection attempt, for startup-await semantics. */
export interface ConnectionOutcome {
  /** If the initial connection or tool sync failed, the error; otherwise absent. */
  error?: unknown
}

/** Handle for one plugin instance's supervised connection. */
export interface ConnectionHandle extends ServerContext {
  /**
   * Settles when the first connection attempt completes or the instance is disposed.
   * The supervisor applies its retry or credential-wait policy; the caller
   * decides whether a failed startup is fatal via `failOnStartupError`.
   */
  ready: Promise<ConnectionOutcome>
  /**
   * Stop reconnection, cancel owned work, and unregister this server's tools.
   * Cleanup is bounded by `closeTimeoutMs`; incomplete cleanup is recorded in
   * the status cell and blocks replacement.
   */
  dispose(): Promise<void>
}

/**
 * Start the supervised connection for one MCP server and keep it alive per
 * the reconnect policy. The first attempt starts in a microtask; the caller
 * must register disposal before yielding.
 *
 * @param ctx - Cordis context providing the `tools` registry and logger.
 * @param config - Resolved plugin config selecting the transport and server identity.
 * @param policy - Resolved reconnect policy from {@link resolveReconnectPolicy}.
 * @param status - Instance status cell this supervisor publishes transitions to.
 * @returns Handle with a `ready` promise for startup-await and a `dispose` for teardown.
 */
export function startConnection(ctx: Context, config: Config, policy: ResolvedReconnectPolicy, status: McpStatusCell): ConnectionHandle {
  assertRecoveryMcpConnection(ctx, config)
  const processes = config.transport === 'stdio' ? new McpProcessOwner(ctx, config) : undefined
  const label = `mcp-client(${config.serverName})`
  const binding = new McpTemplateBinding(ctx, config)
  const diagnostic = (error: unknown, operation: string): string => binding.diagnostic(error, operation)
  const lifetime = new AbortController()
  const readiness = Promise.withResolvers<ConnectionOutcome>()
  const loader = config.toolLoading === 'on-demand'
    ? new McpToolLoader(ctx, config.serverName, config.catalogDescriptionMaxLength ?? DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH, status)
    : undefined
  type Generation = {
    wire: McpGeneration
    probing?: boolean
    connectedAt?: number
    attempts?: ReadonlyMap<string, ToolAttempt>
    refused?: { errors: Set<unknown>; next: Promise<Generation | undefined> }
  }
  let current: Generation | undefined
  let bindingValue: { config?: Config } | undefined
  let disposed = false
  let serverInstructions = ''
  let disposers: ToolDisposers = new Map()
  let syncChain: Promise<void> = Promise.resolve()
  let settling: Promise<void> = Promise.resolve()
  let reconnectTimer: NodeJS.Timeout | undefined
  let failedAttempts = 0
  let closureFailure: McpCloseResult | undefined
  // Set by a failure the process owner cannot retry: tool cleanup, an unsettled
  // supervisor, or a transport without a managed process range.
  let permanentFailure = false
  let checkingCredentials: Promise<void> | undefined
  let credentialsDirty = false
  const isCurrent = (record: Generation): boolean => !disposed && current === record && !record.wire.lifetime.signal.aborted

  function stopTimers(): void {
    clearTimeout(reconnectTimer)
    reconnectTimer = undefined
  }

  function clearTools(): void {
    for (const dispose of disposers.values()) {
      try { dispose() }
      catch (error) {
        closureFailure = { ...status.closure(), cleanupError: diagnostic(error, 'tool cleanup') }
        permanentFailure = true
        status.recordClosure(closureFailure)
        ctx.logger.error(`${label}: tool cleanup failed: ${diagnostic(error, 'tool cleanup')}`)
      }
    }
    disposers = new Map()
    serverInstructions = ''
  }

  async function close(record: Generation): Promise<boolean> {
    const result = await record.wire.close()
    if (!result.closeConfirmed || result.cleanupError !== undefined) {
      closureFailure ??= result
      if (processes === undefined) permanentFailure = true
    }
    status.recordClosure(closureFailure ?? result)
    if (closureFailure !== undefined && !disposed) {
      const error = new Error(closureFailure.cleanupError)
      status.update({ state: 'failed', reason: 'unclosed-generation', lastError: error.message })
      readiness.resolve({ error })
    }
    return closureFailure === undefined
  }

  function enqueueSync(record: Generation): Promise<void> {
    const run = syncChain.then(async () => {
      if (!isCurrent(record)) return
      await record.wire.run(async (signal) => {
        // Closure waits for this task to take ownership, even if cancellation rejects its caller first.
        disposers = await syncTools(record.wire.client, ctx, {
          serverName: config.serverName,
          toolCallTimeoutMs: config.toolCallTimeoutMs,
          registrar: status,
          ...loader !== undefined ? { loader } : {},
          signal,
          recovery: {
            publish: (attempts) => { record.attempts = attempts },
            replacement: async (error, name, caller) => {
              const refusal = record.refused
              if (refusal === undefined || !refusal.errors.has(error)) return undefined
              const next = await waitForOperation(refusal.next, caller, config.toolCallTimeoutMs)
              if (next === undefined || !isCurrent(next)) return undefined
              return next.attempts?.get(name)
            },
          },
          ...config.expandTemplates ? { redact: (text: string) => binding.redact(text) } : {},
        }, disposers, () => isCurrent(record))
      })
    })
    syncChain = run.then(() => undefined, () => undefined)
    return run
  }

  function scheduleReconnect(error: string, connectedAt?: number): void {
    if (disposed || closureFailure !== undefined) return
    if (!policy.enabled) {
      const message = connectedAt !== undefined
        ? 'connection lost and reconnect is disabled — registered tools will fail until an HMR reload or Host restart'
        : 'connection failed and reconnect is disabled — no tools were registered; reload the plugin or restart the Host to connect'
      status.update({ state: 'failed', reason: 'reconnect-disabled', lastError: error })
      ctx.logger.error(`${label}: ${message}`)
      return
    }
    if (connectedAt !== undefined && Date.now() - connectedAt >= policy.maxDelayMs) failedAttempts = 0
    failedAttempts++
    if (failedAttempts > policy.maxAttempts) {
      syncChain = syncChain.then(clearTools)
      status.update({ state: 'failed', reason: 'gave-up', lastError: error })
      ctx.logger.error(`${label}: stopped reconnecting after ${policy.maxAttempts} ${policy.maxAttempts === 1 ? 'attempt' : 'attempts'}. Tool cleanup is queued. Reload the plugin or restart the Host to reconnect.`)
      return
    }
    const delayMs = Math.min(policy.maxDelayMs, policy.initialDelayMs * 2 ** (failedAttempts - 1))
    const action = connectedAt !== undefined ? 'connection lost; reconnecting' : 'connection failed; retrying'
    ctx.logger.warn(`${label}: ${action} in ${delayMs}ms (attempt ${failedAttempts}/${policy.maxAttempts})`)
    status.update({ state: 'reconnecting', attempt: failedAttempts, maxAttempts: policy.maxAttempts,
      nextRetryAtMs: Date.now() + delayMs, lastError: error })
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      settling = connectGeneration()
    }, delayMs)
    reconnectTimer.unref()
  }

  function lost(record: Generation, error: string): void {
    if (!isCurrent(record)) return
    current = undefined
    settling = close(record).then((confirmed) => {
      readiness.resolve({ error: new Error(error) })
      if (confirmed) scheduleReconnect(error, record.connectedAt)
    })
  }

  function isStopped(): boolean { return disposed || closureFailure !== undefined }

  function requestCredentialRefresh(): void {
    if (isStopped()) return
    credentialsDirty = true
    checkingCredentials ??= (async () => {
      while (credentialsDirty && !isStopped()) {
        credentialsDirty = false
        let next: Config | undefined
        try { next = await binding.resolve(lifetime.signal) }
        catch (error) {
          if (!(error instanceof MissingTemplateValue)) throw error
        }
        if (disposed || bindingValue !== undefined && deepEqualJson(next, bindingValue.config)) continue
        stopTimers()
        const record = current
        const attempt = settling
        current = undefined
        if (record !== undefined) await close(record)
        await attempt
        await syncChain
        stopTimers()
        clearTools()
        loader?.forgetSelections()
        if (isStopped()) {
          readiness.resolve({ error: new Error('MCP credential refresh cleanup is incomplete') })
          return
        }
        failedAttempts = 0
        bindingValue = next === undefined ? {} : { config: next }
        settling = connectGeneration()
      }
    })().catch((error: unknown) => {
      if (!disposed) ctx.logger.error(`${label}: credential refresh failed: ${diagnostic(error, 'credential refresh')}`)
    }).finally(() => {
      checkingCredentials = undefined
      if (credentialsDirty) requestCredentialRefresh()
    })
  }

  if (binding.refs.size > 0) {
    ctx.on('credentials/reference-updated', (ref) => {
      if (binding.refs.has(String(ref))) requestCredentialRefresh()
    })
  }

  async function connectGeneration(): Promise<void> {
    if (isStopped()) return
    const startedAt = Date.now()
    const remaining = (): number | undefined => config.startupTimeoutMs === undefined ? undefined
      : config.startupTimeoutMs - (Date.now() - startedAt)
    let dependencies: Awaited<ReturnType<typeof loadConnectionDependencies>>
    try {
      dependencies = await loadConnectionDependencies(lifetime.signal, remaining())
    } catch (error) {
      if (isStopped()) return
      readiness.resolve({ error })
      scheduleReconnect(diagnostic(error, 'startup'))
      return
    }
    const { Client, McpGeneration } = dependencies
    if (isStopped()) return
    const client = new Client({ name: 'dsh-mcp-client', version: '0.0.1' }, {
      capabilities: {}, versionNegotiation: { mode: 'auto' },
      listChanged: { tools: { autoRefresh: false, debounceMs: 0, onChanged: () => { void refreshTools() } } },
    })
    const record: Generation = { wire: new McpGeneration(client, config.closeTimeoutMs, error => diagnostic(error, 'cleanup'), processes) }
    current = record
    status.opened()
    status.update({ state: 'connecting', attempt: failedAttempts })
    client.onclose = () => {
      if (record.connectedAt !== undefined) lost(record, 'connection closed')
    }
    client.onerror = (error) => {
      if (!isCurrent(record) || record.connectedAt === undefined || client.transport?.sessionId === undefined) return
      if (dependencies.sessionRejected(error)) {
        // Only the exact refused POST is safe to retry. Unknown outcomes and credential changes never replay.
        if (record.refused !== undefined) {
          record.refused.errors.add(error)
          return
        }
        const previous = bindingValue?.config
        const next = Promise.withResolvers<Generation | undefined>()
        let attempted = false
        const finish = (candidate?: Generation): void => {
          stop()
          lifetime.signal.removeEventListener('abort', cancel)
          next.resolve(candidate)
        }
        const cancel = (): void => { finish() }
        const stop = status.onChange((value) => {
          if (value.state === 'connecting') {
            attempted = true
            return
          }
          if (value.state === 'reconnecting' && !attempted) return
          const same = previous !== undefined && deepEqualJson(previous, bindingValue?.config)
          finish(value.state === 'connected' && same ? current : undefined)
        })
        lifetime.signal.addEventListener('abort', cancel, { once: true })
        record.refused = { errors: new Set([error]), next: next.promise }
        // The SDK emits onerror before rejecting the refused POST. Allow it to deliver that
        // exact error to the caller before closing unrelated requests on this transport.
        setImmediate(() => { lost(record, 'server session expired') })
      } else if (!record.probing && dependencies.eventStreamRefused(error)) {
        // Servers without an event stream may refuse a GET even while the session is healthy.
        record.probing = true
        void record.wire.run(signal => client.ping({ signal, timeout: config.toolCallTimeoutMs }))
          .catch(() => { /* Only a rejected session reported through onerror invalidates the connection. */ })
          .finally(() => { record.probing = false })
      }
    }
    async function refreshTools(): Promise<void> {
      if (!isCurrent(record)) return
      ctx.logger.info(`${label}: tool list changed, re-syncing`)
      try {
        await enqueueSync(record)
        if (isCurrent(record) && record.connectedAt !== undefined) {
          status.update({ state: 'connected', toolCount: loader?.size ?? disposers.size, connectedAt: record.connectedAt })
        }
      } catch (error) {
        if (error instanceof McpToolRegistrationError) lost(record, diagnostic(error, 'tool synchronization'))
        else if (isCurrent(record)) ctx.logger.error(`${label}: tool re-sync failed: ${diagnostic(error, 'tool synchronization')}`)
      }
    }
    try {
      assertRecoveryMcpConnection(ctx, config)
      const resolved = await record.wire.run(signal => binding.resolve(signal), remaining())
      bindingValue = { config: resolved }
      await record.wire.connect(resolved, remaining())
      if (!isCurrent(record)) return
      const text = client.getInstructions()?.trimEnd() ?? ''
      const instructions = text ? `### MCP server: ${config.serverName}\n\n${text}` : ''
      const maxInstructionBytes = config.maxInstructionBytes ?? DEFAULT_MAX_INSTRUCTION_BYTES
      if (Buffer.byteLength(instructions) > maxInstructionBytes) throw new McpLocalError(`${label}: server instructions exceed maxInstructionBytes (${maxInstructionBytes})`)
      const sync = enqueueSync(record)
      const budget = remaining()
      await (budget === undefined ? sync : withDeadline(sync, budget, `${label}: startup timed out`))
      if (!isCurrent(record)) return
      record.wire.assertOpen()
      serverInstructions = instructions
      record.connectedAt = Date.now()
      status.update({ state: 'connected', toolCount: loader?.size ?? disposers.size, connectedAt: record.connectedAt })
      readiness.resolve({})
      if (failedAttempts > 0) ctx.logger.info(`${label}: reconnected and re-synced tools (attempt ${failedAttempts}/${policy.maxAttempts})`)
    } catch (error) {
      if (current !== record) return
      current = undefined
      const confirmed = await close(record)
      readiness.resolve({ error: config.expandTemplates ? new Error(diagnostic(error, 'startup')) : error })
      if (disposed || !confirmed) return
      if (error instanceof MissingTemplateValue) {
        bindingValue = {}
        status.update({ state: 'waiting-credentials', lastError: diagnostic(error, 'credential resolution') })
        return
      }
      ctx.logger.warn(`${label}: connection attempt failed: ${diagnostic(error, 'startup')}`)
      scheduleReconnect(diagnostic(error, 'startup'))
    }
  }

  settling = Promise.resolve().then(connectGeneration)

  return {
    ready: readiness.promise,
    instructions: () => serverInstructions,
    resources: {
      async request(request, exec): Promise<JsonValue> {
        const record = current
        if (record?.connectedAt === undefined) throw new Error(`${label}: server is disconnected`)
        try {
          return await record.wire.run(async (signal) => {
            const options = { signal: AbortSignal.any([signal, exec.signal]), timeout: config.toolCallTimeoutMs }
            const generation = record.wire.client
            // The SDK answers an unadvertised capability with the same empty page, but
            // writes a console.debug line to stdout, which the ACP profile reserves for JSON-RPC.
            const listable = generation.getServerCapabilities()?.resources !== undefined
            switch (request.method) {
              case 'resources/list':
                return listable
                  ? await generation.listResources(
                    request.cursor === undefined ? undefined : { cursor: request.cursor }, options,
                  ) as JsonValue
                  : { resources: [] }
              case 'resources/templates/list':
                return listable
                  ? await generation.listResourceTemplates(
                    request.cursor === undefined ? undefined : { cursor: request.cursor }, options,
                  ) as JsonValue
                  : { resourceTemplates: [] }
              case 'resources/read': return await generation.readResource({ uri: request.uri }, options) as JsonValue
              /* v8 ignore next -- exhaustive over the closed resource request union */
              default: return assertNever(request)
            }
          })
        } catch (error) {
          if (config.expandTemplates) throw new Error(diagnostic(error, request.method))
          throw error
        }
      },
    },
    async dispose(): Promise<void> {
      if (disposed) {
        if (closureFailure === undefined || permanentFailure || processes === undefined) return
        try {
          await processes.close()
        } catch (_rangeStillRetained) {
          // The owner keeps the unreleased range; the recorded failure stands.
          return
        }
        closureFailure = undefined
        const result: McpCloseResult = { closeConfirmed: true }
        status.recordClosure(result)
        status.update({ state: 'closed', result })
        return
      }
      disposed = true
      readiness.resolve({ error: new Error('MCP client disposed') })
      lifetime.abort(new Error('MCP client disposed'))
      stopTimers()
      const processClosure = processes?.close()
      void processClosure?.catch(() => {})
      const record = current
      current = undefined
      if (record !== undefined) await close(record)
      try {
        await withDeadline(Promise.all([settling, syncChain, checkingCredentials]), config.closeTimeoutMs, 'MCP cleanup did not settle')
      } catch (error) {
        closureFailure ??= { ...status.closure(), cleanupError: diagnostic(error, 'cleanup') }
        permanentFailure = true
      }
      try {
        await processClosure
      } catch (error) {
        closureFailure ??= { ...status.closure(), cleanupError: diagnostic(error, 'local process cleanup') }
      }
      clearTools()
      const result = closureFailure ?? status.closure()
      status.recordClosure(result)
      status.update({ state: 'closed', result })
      if (!result.closeConfirmed || result.cleanupError !== undefined) ctx.logger.error(`${label}: cleanup incomplete`)
    },
  }
}
