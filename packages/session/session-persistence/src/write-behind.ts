/**
 * Bounded per-session write batching for the shared persistence coordinator.
 * @module @deepseek-ai/dsh-session-persistence/write-behind
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** Dependencies and scheduling policy for one live session's write controller. */
export interface SessionWriteBehindOptions {
  /** Maximum intentional batching wait after an idle queue receives work. */
  readonly maxDelayMs: number
  /** Maximum events retained across the pending queue and active write. */
  readonly maxPendingEvents?: number
  /** Maximum UTF-8 JSON bytes retained across the pending queue and active write. */
  readonly maxPendingBytes?: number
  /** Persist one ordered prefix of immutable events. Resolve after backend durability. */
  readonly write: (events: readonly SessionEvent[]) => Promise<void>
  /** Observe a detached background write failure without rejecting the producer. */
  readonly reportBackgroundFailure: (error: unknown) => void
}

/** Default pending-event bound for one live session controller. */
export const DEFAULT_MAX_PENDING_EVENTS = 100_000
/** Default UTF-8 byte bound for one live session's pending write queue. */
export const DEFAULT_MAX_PENDING_BYTES = 64 * 1024 * 1024

function serializedBytes(event: SessionEvent): number {
  const encoded = JSON.stringify(event)
  return Buffer.byteLength(encoded, 'utf8')
}

/**
 * Owns one live session's pending events, fixed batching deadline, active write,
 * failure retention, and explicit quiescence barrier.
 */
export class SessionWriteBehind {
  private readonly pending: SessionEvent[] = []
  private pendingBytes = 0
  private retry: { readonly events: readonly SessionEvent[]; readonly bytes: number } | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private active: Promise<void> | undefined
  private activeBatchSize = 0
  private activeBatchBytes = 0
  private barrier: Promise<void> | undefined
  private deadlineExpired = false
  private automaticPaused = false
  /** A refused live event leaves a sequence gap that this controller cannot repair. */
  private admissionFailure: Error | undefined

  /**
   * @param options - fixed scheduling policy and durable batch sink.
   */
  private readonly maxPendingEvents: number
  private readonly maxPendingBytes: number

  constructor(private readonly options: SessionWriteBehindOptions) {
    const maxPendingEvents = options.maxPendingEvents ?? DEFAULT_MAX_PENDING_EVENTS
    if (!Number.isSafeInteger(maxPendingEvents) || maxPendingEvents < 1) {
      throw new TypeError('maxPendingEvents must be a positive safe integer')
    }
    this.maxPendingEvents = maxPendingEvents
    const maxPendingBytes = options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES
    if (!Number.isSafeInteger(maxPendingBytes) || maxPendingBytes < 1) {
      throw new TypeError('maxPendingBytes must be a positive safe integer')
    }
    this.maxPendingBytes = maxPendingBytes
  }

  /** Whether queued writes or an unrecoverable admission failure still own this lifecycle. */
  get hasWork(): boolean {
    return this.admissionFailure !== undefined || this.hasQueuedWork() || this.active !== undefined
  }

  private hasQueuedWork(): boolean {
    return this.retry !== undefined || this.pending.length > 0
  }

  /**
   * Queue one committed event and start a fixed deadline when idle.
   * @param event - deeply frozen event published by the live Session.
   * @throws the first retention failure on this and every later admission; flush retains that failure.
   */
  enqueue(event: SessionEvent): void {
    if (this.admissionFailure !== undefined) throw this.admissionFailure
    if (this.pending.length + this.activeBatchSize + (this.retry?.events.length ?? 0) >= this.maxPendingEvents) {
      const error = new Error(`session write-behind pending-event limit exceeded (${String(this.maxPendingEvents)})`)
      this.admissionFailure = error
      this.options.reportBackgroundFailure(error)
      throw error
    }
    const eventBytes = serializedBytes(event)
    const available = this.maxPendingBytes - this.pendingBytes - this.activeBatchBytes - (this.retry?.bytes ?? 0)
    if (eventBytes > available) {
      const error = new Error(`session write-behind pending-byte limit exceeded (${String(this.maxPendingBytes)})`)
      this.admissionFailure = error
      this.options.reportBackgroundFailure(error)
      throw error
    }
    const wasEmpty = this.pending.length === 0
    this.pending.push(event)
    this.pendingBytes += eventBytes
    if (this.barrier !== undefined) return
    if (this.automaticPaused) {
      this.automaticPaused = false
      this.deadlineExpired = false
      this.armTimer()
    } else if (wasEmpty) {
      this.armTimer()
    }
  }

  /**
   * Cancel the batching wait and durably drain through a quiescent point.
   * Concurrent callers join the same barrier.
   * @returns a promise that rejects if durability fails or any event admission left a sequence gap.
   */
  flush(): Promise<void> {
    if (this.barrier !== undefined) return this.barrier
    this.cancelTimer()
    this.deadlineExpired = false
    this.automaticPaused = false
    if (!this.hasWork) return Promise.resolve()
    const barrier = Promise.withResolvers<undefined>()
    this.barrier = barrier.promise
    void this.drainBarrier(() => { barrier.resolve(undefined) }, barrier.reject)
    return barrier.promise
  }

  /** Cancel the current automatic deadline without draining retained work. */
  cancelAutomaticWait(): void {
    this.cancelTimer()
    this.deadlineExpired = false
  }

  /** Start the one fixed window for the current pending prefix. */
  private armTimer(): void {
    this.timer = setTimeout(() => { this.onDeadline() }, this.options.maxDelayMs)
  }

  /** Cancel any pending automatic deadline. */
  private cancelTimer(): void {
    if (this.timer === undefined) return
    clearTimeout(this.timer)
    this.timer = undefined
  }

  /** Start a background write now, or remember that an active write used the budget. */
  private onDeadline(): void {
    this.timer = undefined
    if (this.active !== undefined) {
      this.deadlineExpired = true
      return
    }
    this.startBackground()
  }

  /** Start one detached write whose failure is reported and retained. */
  private startBackground(): void {
    const active = this.startWrite(true)
    void active.then(() => { this.continueAutomatic() }, () => {})
  }

  /** Continue immediately after an over-budget active write, otherwise keep its timer. */
  private continueAutomatic(): void {
    if (this.barrier !== undefined || this.pending.length === 0) return
    if (this.deadlineExpired) {
      this.deadlineExpired = false
      this.startBackground()
    }
  }

  /** Await overlapping work, drain to quiescence, and settle the shared barrier. */
  private async drainBarrier(resolve: () => void, reject: (reason?: unknown) => void): Promise<void> {
    try {
      const overlapping = this.active
      if (overlapping !== undefined) {
        await Promise.allSettled([overlapping])
        this.automaticPaused = false
      }
      while (this.hasQueuedWork()) await this.startWrite(false)
      if (this.admissionFailure !== undefined) throw this.admissionFailure
    } catch (error: unknown) {
      this.barrier = undefined
      reject(error)
      return
    }
    // Close admission to this barrier in the same job that observes the empty
    // queue, before resolving callers. A later enqueue therefore starts its own
    // automatic window instead of being stranded behind a settled barrier.
    this.barrier = undefined
    resolve()
  }

  /** Start one stable pending prefix, retaining it in order if durability fails. */
  private startWrite(background: boolean): Promise<void> {
    const retry = this.retry
    const batch = retry ?? { events: this.pending.splice(0), bytes: this.pendingBytes }
    this.retry = undefined
    if (retry === undefined) this.pendingBytes = 0
    this.activeBatchSize = batch.events.length
    this.activeBatchBytes = batch.bytes
    this.cancelTimer()
    this.deadlineExpired = background && retry !== undefined && this.pending.length > 0
    const operation = Promise.resolve().then(() => this.options.write(batch.events))
    const active = operation
      .catch((error: unknown) => {
        this.retry = batch
        this.cancelTimer()
        this.deadlineExpired = false
        this.automaticPaused = true
        this.activeBatchSize = 0
        this.activeBatchBytes = 0
        if (background) this.options.reportBackgroundFailure(error)
        throw error
      })
      .finally(() => {
        this.activeBatchSize = 0
        this.activeBatchBytes = 0
        this.active = undefined
      })
    this.active = active
    return active
  }
}
