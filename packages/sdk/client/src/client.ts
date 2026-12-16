/**
 * Low-level JSON-RPC client for a DeepSeek Harness SDK runtime subprocess.
 * {@link HarnessClient} owns the child process: it spawns the runtime, speaks
 * the `@deepseek-ai/dsh-sdk-protocol` wire over the child's stdio, fans
 * server notifications out to subscriptions, and tears the child down to
 * quiescence through a private EOF → SIGTERM → SIGKILL ladder. The design
 * twin is the Python SDK's `HarnessClient` (`python/sdk`); both drive the
 * same runtime protocol. This client runs OUTSIDE any harness context, so it
 * spawns directly rather than through the `dsh-subprocess` service — the
 * seam's documented exception for SDK-managed transports.
 *
 * @module @deepseek-ai/dsh-sdk-client/client
 */

import { spawn, type ChildProcess } from 'node:child_process'
import {
  JsonRpcLineTransport,
  JsonRpcResponseError,
  type CommandExecution,
  type InitializeParams,
  type InitializeResult,
  type SessionPromptParams,
  type SessionResumeParams,
  type SessionQueryParams,
  type SessionQueryResult,
  type SdkPromptContentBlock,
  type SdkUserQuestionRequest,
} from '@deepseek-ai/dsh-sdk-protocol'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { disposeRuntimeProcess } from './dispose.ts'
import { resolveDshLaunch, type RuntimeProcessOptions } from './launch.ts'
import type { HarnessClientOptions, HarnessNotification, NotificationFilter } from './types.ts'

/** Retained stderr lines used to diagnose an unexpected runtime death. */
const STDERR_TAIL_LIMIT = 400
const STDERR_TAIL_BYTES = 64 * 1024
const STDERR_LINE_BYTES = 4096

/** Grace for the runtime's stdio streams to settle after its exit edge. */
const STREAM_SETTLE_MS = 100
const MAX_TIMER_DELAY_MS = 2_147_483_647
const DEFAULT_SESSION_RELATIONSHIP_LIMIT = 10_000

function boundedStderrLine(line: string): string {
  const suffix = line.slice(-STDERR_LINE_BYTES)
  const bytes = Buffer.from(suffix, 'utf8')
  let start = Math.max(0, bytes.length - STDERR_LINE_BYTES)
  while (start > 0 && (bytes.readUInt8(start) & 0xc0) === 0x80) start += 1
  return bytes.toString('utf8', start)
}

function validateTimerDelay(value: number | undefined, name: string): void {
  if (value === undefined) return
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_DELAY_MS) {
    throw new RangeError(`${name} must be a positive safe integer no greater than ${MAX_TIMER_DELAY_MS}`)
  }
}

/**
 * The runtime subprocess is gone or unusable: it exited, its stdio closed, or
 * it was never launchable. The message carries the exit code and a stderr
 * tail when available.
 */
export class TransportClosedError extends Error {
  /** @param message - the failure description, including any stderr tail. */
  constructor(message: string) {
    super(message)
    this.name = 'TransportClosedError'
  }
}

/** A request exceeded {@link HarnessClientOptions.requestTimeoutMs}. */
export class RequestTimeoutError extends Error {
  /** @param message - which method timed out. */
  constructor(message: string) {
    super(message)
    this.name = 'RequestTimeoutError'
  }
}

/**
 * The runtime answered outside its documented protocol (for example a
 * `session/prompt` response without `accepted: true`).
 */
export class SdkProtocolError extends Error {
  /** @param message - the protocol violation description. */
  constructor(message: string) {
    super(message)
    this.name = 'SdkProtocolError'
  }
}

interface SubscriptionState {
  readonly queue: FifoQueue<HarnessNotification>
  readonly maxQueue: number
  readonly waiters: FifoQueue<{ resolve: (item: HarnessNotification) => void; reject: (error: Error) => void }>
  readonly filter: NotificationFilter | undefined
  failure: Error | undefined
}

/**
 * Head-indexed FIFO used by notification queues and waiter lists. Repeated
 * `Array#shift()` moves the remaining tail on every delivery; retaining a
 * cursor keeps each operation amortized O(1) and compacts only retired prefixes.
 */
class FifoQueue<T> {
  private values: T[] = []
  private head = 0

  /** Number of live entries. */
  get length(): number {
    return this.values.length - this.head
  }

  /** Append one entry. */
  push(value: T): void {
    this.values.push(value)
  }

  /** Remove the oldest entry, if any. */
  shift(): T | undefined {
    if (this.head >= this.values.length) return undefined
    const value = this.values[this.head]
    this.head += 1
    if (this.head >= 64 && this.head * 2 >= this.values.length) {
      this.values = this.values.slice(this.head)
      this.head = 0
    }
    return value
  }

  /** Drop every queued entry. */
  clear(): void {
    this.values = []
    this.head = 0
  }
}

/** One client-side notification stream returned by {@link HarnessClient.subscribe}. */
export interface NotificationSubscription extends AsyncIterable<HarnessNotification> {
  /**
   * Await the next matching notification.
   * @returns the notification; after runtime stdio closes, drains queued
   * frames and then rejects; after {@link close}, rejects
   * immediately (the queue is dropped).
   */
  next(): Promise<HarnessNotification>

  /**
   * Drain one already-delivered notification without waiting.
   * @returns the next queued notification, or `undefined` when none is queued.
   */
  tryNext(): HarnessNotification | undefined

  /** Detach from the client; queued items drop and pending waiters reject. */
  close(): void
}

/** Internal producer side of a public notification subscription. */
class NotificationSubscriptionImpl implements NotificationSubscription {
  constructor(
    private readonly state: SubscriptionState,
    private readonly unsubscribe: () => void,
  ) {}

  private hasFailed(): boolean {
    return this.state.failure !== undefined
  }

  /**
   * Await the next matching notification.
   * @returns the notification; after the runtime died, drains what was
   * already delivered and then rejects; after {@link close}, rejects
   * immediately (the queue is dropped).
   */
  next(): Promise<HarnessNotification> {
    const queued = this.state.queue.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    if (this.state.failure !== undefined) return Promise.reject(this.state.failure)
    return new Promise((resolve, reject) => {
      this.state.waiters.push({ resolve, reject })
    })
  }

  /**
   * Drain one already-delivered notification without waiting.
   * @returns the next queued notification, or `undefined` when none is queued.
   */
  tryNext(): HarnessNotification | undefined {
    return this.state.queue.shift()
  }

  /** Detach from the client; queued items drop and pending waiters reject. */
  close(): void {
    this.unsubscribe()
    // The drop is part of this method's contract; a runtime-death fail() keeps
    // the queue so already-delivered notifications remain drainable.
    this.state.queue.clear()
    this.fail(new TransportClosedError('notification subscription closed'))
  }

  /**
   * Reject pending and future waits (delivery stops; the first failure wins).
   * Already-queued notifications remain drainable via {@link next}/{@link tryNext}.
   * @param error - the terminal failure delivered to waiters.
   */
  fail(error: Error): void {
    this.state.failure ??= error
    for (;;) {
      const waiter = this.state.waiters.shift()
      if (waiter === undefined) break
      waiter.reject(this.state.failure)
    }
  }

  /**
   * Deliver one notification to a waiter or the queue when the filter
   * matches. A throwing filter fails only THIS subscription (detached, the
   * throw becomes its terminal error) — it never disturbs sibling
   * subscriptions or the transport's read loop, mirroring the Python client.
   * @param notification - the wire notification to deliver.
   */
  push(notification: HarnessNotification): void {
    // A terminal runtime/close event stops delivery immediately. The state is
    // retained by the caller so already queued notifications can still drain,
    // but late frames must not repopulate that queue.
    if (this.hasFailed()) return
    let matches: boolean
    try {
      matches = this.state.filter === undefined || this.state.filter(notification)
    } catch (error) {
      this.unsubscribe()
      this.fail(error instanceof Error ? error : new Error(String(error)))
      return
    }
    if (!matches || this.hasFailed()) return
    const waiter = this.state.waiters.shift()
    if (waiter !== undefined) waiter.resolve(notification)
    else {
      if (this.state.queue.length >= this.state.maxQueue) {
        this.unsubscribe()
        this.fail(new TransportClosedError('notification subscription queue limit exceeded'))
        return
      }
      this.state.queue.push(notification)
    }
  }

  /**
   * Iterate notifications until the subscription or runtime closes (the
   * terminating rejection propagates).
   * @returns an async iterator over {@link next} results.
   */
  async * [Symbol.asyncIterator](): AsyncIterator<HarnessNotification> {
    for (;;) yield await this.next()
  }
}

/**
 * JSON-RPC client for the DeepSeek Harness SDK runtime over subprocess stdio.
 *
 * The subprocess starts lazily on {@link start} and is owned by this instance
 * until {@link close}, which requests protocol `shutdown` and then walks the
 * shared EOF → SIGTERM → SIGKILL dispose ladder to quiescence. There is no
 * wire-level cancel: a timed-out request stays running server-side until the
 * runtime is closed.
 */
export class HarnessClient {
  /** Public launch configuration and transport limits. */
  readonly options: HarnessClientOptions
  private readonly runtime: RuntimeProcessOptions
  private child: ChildProcess | undefined
  private transport: JsonRpcLineTransport | undefined
  private readonly stderrTail: string[] = []
  private stderrTailBytes = 0
  private readonly subscriptions = new Map<string, NotificationSubscriptionImpl>()
  private readonly sessionParents = new Map<string, string>()
  private subscriptionSerial = 0
  private exitCode: number | null | undefined
  private spawnError: Error | undefined
  private notificationFailure: TransportClosedError | undefined
  private streamsSettled: Promise<void> = Promise.resolve()
  private closed = false
  private closeTask: Promise<void> | undefined
  private readonly userQuestions = new Map<string, AbortController>()
  private userQuestionHandler: HarnessClientOptions['onUserQuestion']
  private requestHandler: ((method: string, params: Record<string, unknown>) => Promise<unknown>) | undefined

  /** @param options - launch spec, complete child environment, and timeouts. */
  constructor(options?: HarnessClientOptions)
  constructor(options: HarnessClientOptions = {}, runtime?: RuntimeProcessOptions) {
    this.options = options
    this.runtime = runtime ?? resolveDshLaunch(options)
    validateTimerDelay(this.runtime.initializeTimeoutMs, 'initializeTimeoutMs')
    validateTimerDelay(options.requestTimeoutMs, 'requestTimeoutMs')
    validateTimerDelay(options.shutdownTimeoutMs, 'shutdownTimeoutMs')
    validateTimerDelay(options.disposeEofGraceMs, 'disposeEofGraceMs')
    validateTimerDelay(options.disposeGraceMs, 'disposeGraceMs')
    const queueLimit = options.maxNotificationQueue
    if (queueLimit !== undefined && (!Number.isSafeInteger(queueLimit) || queueLimit < 1)) {
      throw new RangeError('maxNotificationQueue must be a positive safe integer')
    }
    const relationshipLimit = options.maxSessionRelationships
    if (relationshipLimit !== undefined && (!Number.isSafeInteger(relationshipLimit) || relationshipLimit < 1)) {
      throw new RangeError('maxSessionRelationships must be a positive safe integer')
    }
  }

  /**
   * Spawn the runtime subprocess and start reading frames. Idempotent while
   * the process is live; rejects reuse after {@link close}.
   */
  start(): void {
    if (this.notificationFailure !== undefined && this.exitCode === undefined && this.spawnError === undefined) {
      throw this.notificationFailure
    }
    if (this.closed) throw new TransportClosedError('DeepSeek Harness runtime client is closed')
    if (this.child !== undefined) return
    this.userQuestionHandler = this.options.onUserQuestion
    const child = spawn(this.runtime.command, this.runtime.args, {
      cwd: this.runtime.cwd,
      env: this.runtime.environment(),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    child.once('error', (error) => {
      this.spawnError = error
      // A spawn failure destroys the pipes without an input 'end' edge, so the
      // transport's pending requests must be failed here.
      this.transport?.close()
      this.failSubscriptions(this.closedError('DeepSeek Harness runtime failed to start'))
    })
    // Writes racing the runtime's death EPIPE on stdin; the exit edge below is
    // the real signal, so the stream-level error only needs to be non-fatal.
    // The timing of that race is not deterministically reproducible.
    /* v8 ignore next */
    child.stdin.on('error', () => {})
    let stderrBuffer = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderrBuffer += chunk
      const newline = stderrBuffer.lastIndexOf('\n')
      if (newline >= 0) this.appendStderr(stderrBuffer.slice(0, newline).split('\n'))
      stderrBuffer = boundedStderrLine(stderrBuffer.slice(newline + 1))
    })
    child.once('exit', (code) => {
      this.exitCode = code
    })
    this.streamsSettled = new Promise<void>((resolve) => {
      child.once('close', () => {
        // Node's child close follows stdio drainage, including frames and
        // descendant lineage still in the pipe at the process exit event.
        if (stderrBuffer.length > 0) this.appendStderr([stderrBuffer])
        this.transport?.close()
        this.sessionParents.clear()
        this.failSubscriptions(this.closedError('DeepSeek Harness runtime exited'))
        resolve()
      })
    })
    const transport = new JsonRpcLineTransport(child.stdout, child.stdin, {
      ...(this.options.maxLineBytes === undefined ? {} : { maxLineBytes: this.options.maxLineBytes }),
      ...(this.options.maxPendingRequests === undefined ? {} : { maxPendingRequests: this.options.maxPendingRequests }),
      ...(this.options.maxConcurrentIncoming === undefined ? {} : { maxConcurrentIncoming: this.options.maxConcurrentIncoming }),
      ...(this.options.maxOutputBytes === undefined ? {} : { maxOutputBytes: this.options.maxOutputBytes }),
    })
    transport.onRequest(async (method, params) => {
      if (method !== 'user-question/ask') {
        if (this.requestHandler !== undefined) return this.requestHandler(method, params)
        throw new SdkProtocolError(`unknown runtime request: ${method}`)
      }
      const handler = this.userQuestionHandler
      if (handler === undefined) throw new SdkProtocolError('user-question/ask requires an onUserQuestion callback')
      if (!isUserQuestionRequest(params)) {
        throw new SdkProtocolError('user-question/ask requires requestId, sessionId, and questions')
      }
      const requestId = params.requestId
      if (this.userQuestions.has(requestId)) throw new SdkProtocolError('duplicate user-question requestId')
      const controller = new AbortController()
      this.userQuestions.set(requestId, controller)
      const cancelled = Promise.withResolvers<never>()
      const onAbort = (): void => { cancelled.reject(controller.signal.reason) }
      controller.signal.addEventListener('abort', onAbort, { once: true })
      try {
        return await Promise.race([
          Promise.resolve().then(() => {
            controller.signal.throwIfAborted()
            return handler(params, { signal: controller.signal })
          }),
          cancelled.promise,
        ])
      } finally {
        controller.signal.removeEventListener('abort', onAbort)
        this.userQuestions.delete(requestId)
      }
    })
    transport.onNotification((method, params) => {
      if (method === 'user-question.cancelled' && typeof params.requestId === 'string') {
        this.userQuestions.get(params.requestId)?.abort(new Error('SDK runtime cancelled the user question'))
      }
      this.dispatchNotification({ method, params })
    })
    // A peer can close its output while keeping stdin open. No further notification can reach a subscriber.
    void transport.ended.then((error) => {
      this.notificationFailure ??= this.closedError(error.message)
      this.sessionParents.clear()
      this.failSubscriptions(this.notificationFailure)
    })
    transport.start()
    this.transport = transport
  }

  /**
   * Install the additional-request handler; native questions retain their onUserQuestion callback.
   * @param handler - receives wire parameters and returns the JSON-RPC result; rejection sends an error.
   * @throws when the client has not started or has already closed.
   */
  onRequest(handler: (method: string, params: Record<string, unknown>) => Promise<unknown>): void {
    if (this.closeTask !== undefined || this.closed) {
      throw new TransportClosedError('DeepSeek Harness runtime client is closed; create a new client to install a request handler')
    }
    if (this.transport === undefined) {
      throw new TransportClosedError('start the SDK client before installing a request handler')
    }
    this.requestHandler = handler
  }

  /**
   * Perform the process-wide handshake.
   * @param params - workspace cwd plus the provider/model route.
   * @returns the runtime's wire identity.
   */
  async initialize(params: InitializeParams): Promise<InitializeResult> {
    this.start()
    const result = await this.request('initialize', {
      ...params,
      ...this.userQuestionHandler === undefined ? {} : { capabilities: { ...params.capabilities, userQuestions: true } },
    }, this.runtime.initializeTimeoutMs)
    if (!isRecord(result) || !isRecord(result.serverInfo)
      || typeof result.serverInfo.name !== 'string' || typeof result.serverInfo.version !== 'string') {
      throw new SdkProtocolError(`initialize returned no server identity: ${JSON.stringify(result)}`)
    }
    return { serverInfo: { name: result.serverInfo.name, version: result.serverInfo.version } }
  }

  /**
   * Queue one prompt and return its inbox admission identity.
   * @param sessionId - target session; an unknown id creates it.
   * @param contentBlocks - the user message, sent verbatim.
   * @param options - optional UTC or IANA Area/Location zone for this prompt only.
   * @returns the queued message id.
   */
  async prompt(sessionId: string, contentBlocks: SdkPromptContentBlock[], options?: { timeZone?: string }): Promise<string> {
    const params: SessionPromptParams = {
      sessionId, contentBlocks, ...options?.timeZone === undefined ? {} : { timeZone: options.timeZone },
    }
    const result = await this.request('session/prompt', { ...params })
    if (!isRecord(result) || typeof result.messageId !== 'string') {
      throw new SdkProtocolError(`session/prompt returned no message id: ${JSON.stringify(result)}`)
    }
    return result.messageId
  }

  /**
   * Restore persisted history without sending a prompt; failures propagate without creating a session.
   * @param sessionId - persisted identity in this runtime's configured persistence store.
   * @param options - explicit permission preset to persist before execution; omission retains saved permissions.
   * @returns after the session is ready for prompts.
   */
  async resumeSession(sessionId: string, options: Omit<SessionResumeParams, 'sessionId'> = {}): Promise<void> {
    await this.request('session/resume', { ...options, sessionId })
  }

  /**
   * Read a Session's effective working directory, recovering it if missing.
   * @param sessionId - target session; an unknown id creates it.
   * @returns the absolute effective directory.
   */
  getWorkingDirectory(sessionId: string): Promise<string> {
    return this.workingDirectoryRequest('session/working-directory/get', { sessionId })
  }

  /**
   * Change a Session's effective directory without changing origin or permissions.
   * @param sessionId - target session; an unknown id creates it.
   * @param path - absolute or Session-current-directory-relative path.
   * @returns the validated absolute directory.
   */
  setWorkingDirectory(sessionId: string, path: string): Promise<string> {
    return this.workingDirectoryRequest('session/working-directory/set', { sessionId, path })
  }

  private async workingDirectoryRequest(method: string, params: object): Promise<string> {
    const result = await this.request(method, params)
    if (!isRecord(result) || typeof result.cwd !== 'string') {
      throw new SdkProtocolError(`${method} returned no working directory: ${JSON.stringify(result)}`)
    }
    return result.cwd
  }

  /**
   * Send one JSON-RPC request and await its result.
   * @param method - the wire method name.
   * @param params - the params object; omitted params send `{}`.
   * @param timeoutMs - per-call override of {@link HarnessClientOptions.requestTimeoutMs}.
   * @returns the raw result; rejects with {@link JsonRpcResponseError} on a
   * protocol error response, {@link RequestTimeoutError} on timeout, and
   * {@link TransportClosedError} when the runtime is gone.
  */
  async request(method: string, params?: object, timeoutMs?: number): Promise<unknown> {
    const timeout = timeoutMs ?? this.options.requestTimeoutMs
    validateTimerDelay(timeout, 'timeoutMs')
    this.start()
    return this.requestStarted(method, params, timeout)
  }

  private async requestStarted(method: string, params: object | undefined, timeout: number | undefined): Promise<unknown> {
    // A dead runtime cannot answer; fail with process context instead of
    // writing into a destroyed pipe and hanging until the timeout.
    if (this.exitCode !== undefined || this.spawnError !== undefined) {
      await this.settleStreams()
      throw this.closedError('DeepSeek Harness runtime is not running')
    }
    const transport = this.transport
    /* v8 ignore next -- start() either sets the transport or throws */
    if (transport === undefined) throw new TransportClosedError('DeepSeek Harness runtime is not running')
    try {
      if (timeout === undefined) return await transport.request(method, params ?? {})
      // The abort signal makes the timeout an abandonment: the transport drops
      // its pending entry, so repeated bounded requests against a hung method
      // retain no per-call state (the server-side work still runs to close).
      const abandon = new AbortController()
      const timer = setTimeout(() => {
        const stderr = this.stderrTail.length === 0 ? '' : `; stderr tail:\n${this.stderrTail.join('\n')}`
        abandon.abort(new RequestTimeoutError(`${method} timed out after ${timeout}ms waiting for ${this.runtime.description}${stderr}`))
      }, timeout)
      try {
        return await transport.request(method, params ?? {}, abandon.signal)
      } finally {
        clearTimeout(timer)
      }
    } catch (error) {
      if (error instanceof JsonRpcResponseError || error instanceof RequestTimeoutError) throw error
      // Transport-level failures gain process context: exit code + stderr tail.
      await this.settleStreams()
      throw this.closedError(errorMessage(error))
    }
  }

  /**
   * Subscribe to server notifications.
   * @param filter - optional predicate; omitted means every notification.
   * @returns the subscription handle; close it to stop delivery. After
   * {@link close} or runtime death the handle is born failed — there is no
   * producer left, so `next()` rejects instead of waiting forever.
   */
  subscribe(filter?: NotificationFilter): NotificationSubscription {
    const id = String(this.subscriptionSerial++)
    const maxQueue = this.options.maxNotificationQueue ?? 10_000
    if (!Number.isSafeInteger(maxQueue) || maxQueue < 1) {
      throw new RangeError('maxNotificationQueue must be a positive safe integer')
    }
    const state: SubscriptionState = {
      queue: new FifoQueue(), maxQueue, waiters: new FifoQueue(), filter, failure: undefined,
    }
    const subscription = new NotificationSubscriptionImpl(state, () => { this.subscriptions.delete(id) })
    if (this.closed || this.exitCode !== undefined
      || this.spawnError !== undefined || this.notificationFailure !== undefined) {
      subscription.fail(this.notificationFailure ?? this.closedError('DeepSeek Harness runtime closed'))
      return subscription
    }
    this.subscriptions.set(id, subscription)
    return subscription
  }

  /**
   * Subscribe to one session and the descendants discovered from
   * `subagent.started` lineage edges (the runtime notifies for every session
   * in its context, with the same client-side filtering as the Python SDK).
   * Finishing a child under a previous parent leaves its current parent intact.
   * @param sessionId - the root session id.
   * @returns the filtered subscription handle.
   */
  subscribeSessionTree(sessionId: string): NotificationSubscription {
    return this.subscribe((notification) => {
      const params = notification.params
      if (notification.method === 'subagent.started' || notification.method === 'subagent.finished') {
        const parentId = params.parentSessionId
        if (typeof parentId === 'string' && this.isDescendantOf(parentId, sessionId)) return true
        return params.childSessionId === sessionId
      }
      const relatedId = params.sessionId
      return typeof relatedId === 'string' && this.isDescendantOf(relatedId, sessionId)
    })
  }

  /**
   * Shut the runtime down and reap it: a best-effort protocol `shutdown`
   * bounded by `shutdownTimeoutMs`, then the shared stdin-EOF → SIGTERM →
   * SIGKILL ladder until the process actually exits. The remaining streams
   * drain within the disposal grace. Calls share pending or successful
   * teardown; a failed attempt can be retried on the same child.
   * Starting or submitting new work remains forbidden after the first call.
   * @returns settlement of the complete teardown; rejects when exit is unconfirmed.
   */
  close(): Promise<void> {
    this.closed = true
    this.closeTask ??= Promise.resolve().then(() => this.performClose()).catch((error: unknown) => {
      this.closeTask = undefined
      throw error
    })
    return this.closeTask
  }

  private async performClose(): Promise<void> {
    this.abortUserQuestions(new TransportClosedError('SDK client is closing'))
    const child = this.child
    if (child === undefined) {
      // A subscription may be created before lazy start. Closing such a client
      // still has to wake every waiter; otherwise `next()` has no producer left
      // but waits forever.
      this.transport?.close()
      this.sessionParents.clear()
      this.failSubscriptions(this.closedError('DeepSeek Harness runtime closed'))
      return
    }
    try {
      await this.requestStarted('shutdown', undefined, this.options.shutdownTimeoutMs ?? 1_000)
    } catch (error) {
      // Diagnostic only: the dispose ladder below is the authoritative teardown
      // for a runtime that cannot answer shutdown anymore.
      this.appendStderr([`shutdown request failed: ${errorMessage(error)}`])
    }
    await disposeRuntimeProcess(child, {
      disposeEofGraceMs: this.options.disposeEofGraceMs ?? 6_000,
      disposeGraceMs: this.options.disposeGraceMs ?? 3_000,
    })
    await this.settleStreams(this.options.disposeGraceMs ?? 3_000)
    child.stdout?.destroy()
    child.stderr?.destroy()
    this.transport?.close()
    this.sessionParents.clear()
    this.failSubscriptions(this.closedError('DeepSeek Harness runtime closed'))
  }

  private dispatchNotification(notification: HarnessNotification): void {
    if (this.notificationFailure !== undefined) return
    this.recordSessionRelationship(notification)
    for (const subscription of this.subscriptions.values()) subscription.push(notification)
    this.forgetSessionRelationship(notification)
  }

  private recordSessionRelationship(notification: HarnessNotification): void {
    if (notification.method !== 'subagent.started') return
    const parentId = notification.params.parentSessionId
    const childId = notification.params.childSessionId
    if (typeof parentId === 'string' && parentId !== '' && typeof childId === 'string' && childId !== '' && parentId !== childId) {
      const limit = this.options.maxSessionRelationships ?? DEFAULT_SESSION_RELATIONSHIP_LIMIT
      if (!this.sessionParents.has(childId) && this.sessionParents.size >= limit) {
        this.notificationFailure = new TransportClosedError('Session relationship limit exceeded')
        this.sessionParents.clear()
        this.failSubscriptions(this.notificationFailure)
        this.transport?.close()
        return
      }
      this.sessionParents.set(childId, parentId)
    }
  }

  private forgetSessionRelationship(notification: HarnessNotification): void {
    if (notification.method !== 'subagent.finished') return
    const childId = notification.params.childSessionId
    const parentId = notification.params.parentSessionId
    if (typeof childId === 'string' && typeof parentId === 'string' && this.sessionParents.get(childId) === parentId) {
      this.sessionParents.delete(childId)
    }
  }

  private isDescendantOf(sessionId: string, rootSessionId: string): boolean {
    const visited = new Set<string>()
    let current = sessionId
    while (!visited.has(current)) {
      if (current === rootSessionId) return true
      visited.add(current)
      const parent = this.sessionParents.get(current)
      if (parent === undefined) return false
      current = parent
    }
    // The parent map only ever extends chains upward, so a cycle cannot form.
    /* v8 ignore next */
    return false
  }

  private failSubscriptions(error: Error): void {
    this.abortUserQuestions(error)
    const subscriptions = [...this.subscriptions.values()]
    // Detach the producer map at the same time as failing the handles. Each
    // handle owns its queue, so callers can drain prior notifications while no
    // dead-runtime references or late deliveries remain in this client.
    this.subscriptions.clear()
    for (const subscription of subscriptions) subscription.fail(error)
  }

  private abortUserQuestions(error: Error): void {
    for (const controller of this.userQuestions.values()) controller.abort(error)
  }

  private appendStderr(lines: string[]): void {
    for (const line of lines) {
      if (line === '') continue
      const retained = boundedStderrLine(line)
      this.stderrTail.push(retained)
      this.stderrTailBytes += Buffer.byteLength(retained) + 1
    }
    while (this.stderrTail.length > STDERR_TAIL_LIMIT || this.stderrTailBytes > STDERR_TAIL_BYTES) {
      const removed = this.stderrTail.shift()
      if (removed === undefined) break
      this.stderrTailBytes -= Buffer.byteLength(removed) + 1
    }
  }

  private settleStreams(timeoutMs = STREAM_SETTLE_MS): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false
      const timer = setTimeout(() => { finish() }, timeoutMs)
      timer.unref()
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      void this.streamsSettled.then(finish, finish)
    })
  }

  private closedError(reason: string): TransportClosedError {
    const parts = [`${this.runtime.description}: ${reason}`]
    if (this.spawnError !== undefined) parts.push(`spawn error: ${this.spawnError.message}`)
    if (this.exitCode !== undefined) parts.push(`exit code: ${String(this.exitCode)}`)
    if (this.stderrTail.length > 0) parts.push(`stderr tail:\n${this.stderrTail.join('\n')}`)
    return new TransportClosedError(parts.join('\n'))
  }
}

/**
 * Send routed input for the package's high-level run API; absent from the package exports.
 * @param client - client owning the initialized runtime connection.
 * @param sessionId - target Session; an unknown id creates it.
 * @param input - text or content blocks, without client-side command interpretation.
 * @param timeZone - optional UTC or IANA Area/Location zone for this prompt only.
 * @returns the validated prompt receipt or native command execution.
 */
export async function queryInput(
  client: HarnessClient,
  sessionId: string,
  input: string | SdkPromptContentBlock[],
  timeZone?: string,
): Promise<SessionQueryResult> {
  const params: SessionQueryParams = {
    sessionId: SessionId(sessionId), contentBlocks: normalizeInput(input),
    ...timeZone === undefined ? {} : { timeZone },
  }
  const value = await client.request('session/query', params)
  if (isRecord(value)) {
    if (value.kind === 'prompt' && typeof value.messageId === 'string' && value.messageId.length > 0) {
      return { kind: 'prompt', messageId: value.messageId }
    }
    if (value.kind === 'command') {
      return { kind: 'command', execution: commandExecution(value.execution) }
    }
  }
  throw new SdkProtocolError(`session/query returned an invalid routing result: ${JSON.stringify(value)}`)
}

/**
 * Normalize routed input: a string becomes one text block; blocks pass verbatim.
 * @param input - prompt or command text, or content blocks.
 * @returns the content blocks to send.
 */
export function normalizeInput(input: string | SdkPromptContentBlock[]): SdkPromptContentBlock[] {
  return typeof input === 'string' ? [{ type: 'text', text: input }] : input
}

/**
 * Whether `value` is a plain JSON object (the wire-boundary shape probe).
 * @param value - the wire value to probe.
 * @returns `true` iff `value` is a non-null, non-array object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Decode the native handler result returned by session/query. */
function commandExecution(value: unknown): CommandExecution {
  if (isRecord(value) && typeof value.commandId === 'string' && value.commandId.length > 0 && isRecord(value.result)) {
    const commandId = value.commandId as CommandExecution['commandId']
    const { kind, text, sourceEventSeq } = value.result
    if (kind === 'success' && (text === undefined || typeof text === 'string')
      && (sourceEventSeq === undefined || (typeof sourceEventSeq === 'number'
        && Number.isSafeInteger(sourceEventSeq) && sourceEventSeq >= 0))) {
      return { commandId, result: {
        kind,
        ...text === undefined ? {} : { text },
        ...sourceEventSeq === undefined ? {} : { sourceEventSeq: SessionSeq(sourceEventSeq) },
      } }
    }
    if (kind === 'error' && typeof text === 'string' && text.trim().length > 0) {
      return { commandId, result: { kind, text } }
    }
  }
  throw new SdkProtocolError(`session/query returned an invalid command result: ${JSON.stringify(value)}`)
}

/** Check the question envelope before handing runtime input to application code. */
function isUserQuestionRequest(value: unknown): value is SdkUserQuestionRequest {
  return isRecord(value) && typeof value.requestId === 'string' && value.requestId.length > 0
    && typeof value.sessionId === 'string' && Array.isArray(value.questions)
    && value.questions.length > 0 && value.questions.every((question: unknown) => isRecord(question)
      && typeof question.id === 'string' && typeof question.question === 'string')
}

/** The message of a thrown value (the transport only throws `Error`s; `String` covers the rest). */
function errorMessage(error: unknown): string {
  /* v8 ignore next -- the transport and dispose ladder reject only with Errors */
  return error instanceof Error ? error.message : String(error)
}

/**
 * Construct the transport against a generic process for package-local fake-runtime tests.
 * @param options - resolved process, timers and transport limits.
 * @returns a client retaining the production protocol and cleanup implementation.
 */
export function createProcessHarnessClient(options: RuntimeProcessOptions): HarnessClient {
  const Constructor = HarnessClient as unknown as new (
    publicOptions: HarnessClientOptions,
    runtime: RuntimeProcessOptions,
  ) => HarnessClient
  return new Constructor(options, options)
}
