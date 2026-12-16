/** One transport lifetime, including pending work and confirmed closure. */

import { SdkHttpError, SdkErrorCode, type Client, type Transport } from '@modelcontextprotocol/client'
export { Client } from '@modelcontextprotocol/client'
import { waitForOperation, withDeadline } from './deadline.ts'
import { McpLocalError } from './diagnostic.ts'
import type { McpProcessOwner } from './managed-stdio.ts'
import { createTransport } from './transport.ts'
import type { Config } from './index.ts'
import type { McpCloseResult } from './types.ts'

/** Tracks actual tasks separately from their interruptible callers. */
export class McpGeneration {
  /** Cancellation shared by the transport and all work owned by this generation. */
  readonly lifetime = new AbortController()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly closed = Promise.withResolvers<void>()
  private transport: Transport | undefined
  private started = false
  private closeObserved = false
  private closing: Promise<McpCloseResult> | undefined

  constructor(
    readonly client: Client,
    private readonly closeTimeoutMs: number,
    private readonly diagnostic: (error: unknown) => string,
    private readonly processes?: McpProcessOwner,
  ) {}

  /**
   * Connect within the caller's remaining startup or probe budget.
   * @param config - resolved transport configuration.
   * @param timeoutMs - remaining operation budget; undefined leaves the SDK default.
   * @returns completion of negotiation, or cancellation/deadline rejection.
   */
  connect(config: Config, timeoutMs: number | undefined): Promise<void> {
    this.lifetime.signal.throwIfAborted()
    const transport = this.transport = createTransport(config, this.processes)
    const close = transport.close.bind(transport)
    let closing: Promise<void> | undefined
    // A failed close of an owned process range stays repeatable for the owner's retry.
    const owned = this.processes?.owns(transport) === true
    transport.close = () => closing ??= owned
      ? close().catch((error: unknown) => { closing = undefined; throw error })
      : close()
    const start = transport.start.bind(transport)
    transport.start = () => {
      this.lifetime.signal.throwIfAborted()
      this.started = true
      return start()
    }
    transport.onclose = () => {
      this.closeObserved = true
      this.closed.resolve()
    }
    return this.run(async (signal) => {
      if (config.transport === 'stdio' && this.processes?.owns(transport)) {
        await this.processes.connect(this.client, transport, config)
      } else {
        await this.client.connect(transport, { signal,
          ...timeoutMs === undefined ? {} : { timeout: Math.max(1, timeoutMs) },
        })
      }
      this.assertOpen()
    }, timeoutMs)
  }

  /** Reject when this generation was cancelled or its transport reported closure. */
  assertOpen(): void {
    this.lifetime.signal.throwIfAborted()
    if (this.closeObserved) throw new McpLocalError('MCP transport closed')
  }

  /**
   * Track work through settlement, even when its caller times out or is cancelled.
   * @param operation - work receiving this generation's cancellation signal.
   * @param timeoutMs - optional caller deadline in milliseconds; does not cancel the work.
   * @returns the operation's result, or a cancellation/deadline rejection.
   */
  run<T>(operation: (signal: AbortSignal) => Promise<T>, timeoutMs?: number): Promise<T> {
    const signal = this.lifetime.signal
    const task = Promise.resolve().then(() => {
      signal.throwIfAborted()
      return operation(signal)
    })
    this.pending.add(task)
    void task.then(() => this.pending.delete(task), () => this.pending.delete(task))
    return waitForOperation(task, signal, timeoutMs)
  }

  /**
   * Cancel callers, close the transport, and await owned work within the cleanup budget.
   * @returns the shared cleanup result, distinguishing transport closure from cleanup failure.
   */
  close(): Promise<McpCloseResult> {
    return this.closing ??= this.finish()
  }

  private async finish(): Promise<McpCloseResult> {
    this.lifetime.abort(new McpLocalError('MCP connection closed'))
    let cleanupError: string | undefined
    const work = async (): Promise<void> => {
      try {
        await (this.client.transport === undefined ? this.transport?.close() : this.client.close())
      } catch (error) {
        cleanupError = this.diagnostic(error)
      }
      await Promise.allSettled([...this.pending])
      if (this.started && !this.closeObserved) await this.closed.promise
    }
    // Protocol dispatch can stop before the process owner confirms cleanup.
    const rangeRetained = (): boolean => this.transport !== undefined && this.processes?.owns(this.transport) === true
    try {
      await withDeadline(work(), this.closeTimeoutMs, 'MCP cleanup did not settle')
      return { closeConfirmed: !rangeRetained(), ...cleanupError === undefined ? {} : { cleanupError } }
    } catch (error) {
      return { closeConfirmed: (this.transport === undefined || this.closeObserved) && !rangeRetained(),
        cleanupError: cleanupError ?? this.diagnostic(error) }
    }
  }
}

/** Wording servers put in an HTTP 400 body when they no longer know the session. */
const SESSION_REJECTION = /session|not initialized/i

/**
 * Whether the server rejected a POST because it no longer knows the Streamable HTTP session. HTTP 404 is the
 * specified answer; HTTP 400 counts only when its body names the session, because servers also answer malformed
 * requests with 400.
 * @param error - SDK error from a connection that holds a session id.
 * @returns true when later requests can succeed only after a new `initialize`.
 */
export function sessionRejected(error: unknown): boolean {
  if (!(error instanceof SdkHttpError) || error.code !== SdkErrorCode.ClientHttpNotImplemented) return false
  if (error.status === 404) return true
  const body = error.data.text
  return error.status === 400 && typeof body === 'string' && SESSION_REJECTION.test(body)
}

/**
 * Whether the server refused the event-stream GET. The refusal does not say whether the session is alive: servers
 * without an event stream answer the GET of a live session with 404 or 400.
 * @param error - SDK error from a connection that holds a session id.
 * @returns true for a refused event-stream GET.
 */
export function eventStreamRefused(error: unknown): boolean {
  return error instanceof SdkHttpError && error.code === SdkErrorCode.ClientHttpFailedToOpenStream
}
