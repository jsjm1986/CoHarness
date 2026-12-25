/**
 * SDK-facing JSON-RPC plugin over stdio, mounted by the SDK app profile or
 * an explicit plugin composition; see the package README.
 * Stdout is reserved for protocol frames, so the tree must not load a stdout logger.
 * This plugin answers `shutdown`, disposes the complete root runtime, and exits 0; the app bin
 * owns EOF and signal exits. Keep named plugin exports with no default export so
 * Loader `unwrapExports` preserves `name`, `inject`, `Config`, and `apply`.
 *
 * @module @deepseek-ai/dsh-sdk-jsonrpc-server
 */

import { Context } from '@deepseek-ai/cordis'
import type { Readable, Writable } from 'node:stream'
import Schema from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { observeRuntime, type RuntimeProcessEvents } from './process-events.ts'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { HarnessSdkJsonRpcServer } from './server.ts'

export * from './server.ts'

export const name = 'sdk-jsonrpc-server'
// The optional LLM seam is read with ctx.get() during initialize; the
// working-directory handlers require their service at activation.
export const inject = ['agents']

/** JSON-RPC deployment config plus runtime-only test hooks. */
export interface JsonRpcConfig {
  /** Report max-token turn/subagent termination as a successful SDK result. */
  maxTokensAsSuccess?: boolean
  /** Maximum wait for first MCP connection attempts before initialize returns. Zero skips the wait. */
  startupWaitMs?: number
  /** Process event source for runtime disposal diagnostics. Defaults to the host process. */
  processEvents?: RuntimeProcessEvents
  /** Transport input override; production uses `process.stdin`. */
  input?: Readable
  /** Transport output override; production uses `process.stdout`. */
  output?: Writable
  /** Process-exit override; production uses `process.exit`. */
  exit?: (code: number) => void
  /** Maximum UTF-8 bytes accepted for one JSON-RPC input line. */
  maxLineBytes?: number
  /** Maximum pending outbound requests retained by the transport. */
  maxPendingRequests?: number
  /** Maximum concurrently handled inbound requests. */
  maxConcurrentIncoming?: number
  /** Maximum bytes queued on the protocol output stream. */
  maxOutputBytes?: number
  /** Maximum live sessions retained by the SDK server. */
  maxSessions?: number
  /** Maximum prompt content bytes accepted by the SDK server. */
  maxPromptBytes?: number
  /** Maximum content blocks accepted in one prompt. */
  maxPromptBlocks?: number
}

export const Config: Schema<JsonRpcConfig> = Schema.object({
  maxTokensAsSuccess: Schema.boolean().default(false),
  startupWaitMs: Schema.natural().max(MAX_TIMER_DELAY_MS).default(0),
  maxLineBytes: Schema.natural().min(1).default(1 * 1024 * 1024),
  maxPendingRequests: Schema.natural().min(1).default(1_000),
  maxConcurrentIncoming: Schema.natural().min(1).default(100),
  maxOutputBytes: Schema.natural().min(1).default(8 * 1024 * 1024),
  maxSessions: Schema.natural().min(1).default(1_000),
  maxPromptBytes: Schema.natural().min(1).default(4 * 1024 * 1024),
  maxPromptBlocks: Schema.natural().min(1).default(1_000),
})

/**
 * Serve SDK requests over the configured streams. Effect disposal shuts down
 * SDK-created agents and closes the transport. A `shutdown` response is flushed
 * before the root runtime is disposed and the process exits 0; the app bin
 * owns root-context disposal for EOF and signals.
 */
export function apply(ctx: Context, config: JsonRpcConfig): void {
  // Cordis applies the schema default before invoking the plugin.
  const resolvedConfig = config as JsonRpcConfig & { maxTokensAsSuccess: boolean; startupWaitMs: number }
  // Protocol shutdown owns the complete runtime process, so it must await the
  // root lifecycle (including persistence) before exiting.
  const rootFiber = ctx[Context.root].fiber
  /* v8 ignore next -- production stdio wiring; tests always inject the runtime hooks */
  const input = config.input ?? process.stdin
  /* v8 ignore next -- production stdio wiring; tests always inject the runtime hooks */
  const output = config.output ?? process.stdout
  /* v8 ignore next -- production exit wiring; tests always inject the runtime hooks */
  const exit = config.exit ?? ((code: number): void => { process.exit(code) })

  const transport = new JsonRpcLineTransport(input, output, {
    ...(config.maxLineBytes === undefined ? {} : { maxLineBytes: config.maxLineBytes }),
    ...(config.maxPendingRequests === undefined ? {} : { maxPendingRequests: config.maxPendingRequests }),
    ...(config.maxConcurrentIncoming === undefined ? {} : { maxConcurrentIncoming: config.maxConcurrentIncoming }),
    ...(config.maxOutputBytes === undefined ? {} : { maxOutputBytes: config.maxOutputBytes }),
  })
  const server = new HarnessSdkJsonRpcServer(ctx, transport, {
    maxTokensAsSuccess: resolvedConfig.maxTokensAsSuccess,
    startupWaitMs: resolvedConfig.startupWaitMs,
    runtime: observeRuntime(ctx, rootFiber, config.processEvents ?? process, input),
    ...(config.maxSessions === undefined ? {} : { maxSessions: config.maxSessions }),
    ...(config.maxPromptBytes === undefined ? {} : { maxPromptBytes: config.maxPromptBytes }),
    ...(config.maxPromptBlocks === undefined ? {} : { maxPromptBlocks: config.maxPromptBlocks }),
  })

  // Share one exit task so racing shutdown requests cannot dispose the root or
  // exit the process more than once.
  let exitTask: Promise<void> | undefined
  const disposeAndExit = (): Promise<void> => {
    exitTask ??= (async () => {
      await Promise.allSettled([Promise.resolve().then(() => transport.flush())])
      await Promise.allSettled([Promise.resolve().then(() => rootFiber.dispose())])
      exit(0)
    })()
    return exitTask
  }

  const lifetime = new AbortController()
  const stopped = Promise.withResolvers<void>()
  const requests = new Set<Promise<unknown>>()
  transport.onRequest((method, params) => {
    if (lifetime.signal.aborted) return Promise.reject(new Error('SDK runtime is shutting down'))
    const work = (async () => {
      if (method === 'initialize') {
        await Promise.race([ctx.get('loader')?.await(), stopped.promise])
        lifetime.signal.throwIfAborted()
      }
      const result = await server.handleRequest(method, params)
      if (method === 'shutdown') {
        setImmediate(() => { if (!lifetime.signal.aborted) void disposeAndExit() })
      }
      return result
    })()
    requests.add(work)
    return work.finally(() => { requests.delete(work) })
  })

  ctx.effect(() => {
    transport.start()
    return async () => {
      lifetime.abort(new Error('SDK runtime is shutting down'))
      stopped.resolve()
      try { await server.shutdown() }
      finally {
        await Promise.allSettled(requests)
        transport.close()
      }
    }
  }, 'jsonrpc.serve')
}
