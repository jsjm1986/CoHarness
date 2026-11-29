/** Short-lived observations of successful Session lists for this Client account. */
import type { SessionListReadTiming } from '../contract/sessions.ts'
import { createSnapshotStore } from '../contract/store.ts'

const SAMPLE_LIFETIME_MS = 30_000
const MAX_SAMPLES = 32
type Target = Pick<SessionListReadTiming, 'nodeId' | 'runtimeId'>

/** Latest observations for a verified account, expired in memory. */
export class SessionListReadTimings {
  /** Read-only interface publishes each new observation and its expiry. */
  readonly view = createSnapshotStore<readonly SessionListReadTiming[]>([])
  private samples: readonly { readonly value: SessionListReadTiming; readonly expiresAt: number }[] = []
  private expiry: ReturnType<typeof setTimeout> | undefined

  /**
   * Replace the current observation for this exact target and schedule expiry.
   * @param target - Runtime and computer confirmed by the current connection.
   * @param durationMs - elapsed time to receive and decode the successful Session-list reply.
   */
  record(target: Target, durationMs: number): void {
    this.samples = [
      { value: { ...target, durationMs }, expiresAt: performance.now() + SAMPLE_LIFETIME_MS },
      ...this.samples.filter(({ value }) => value.nodeId !== target.nodeId || value.runtimeId !== target.runtimeId),
    ].slice(0, MAX_SAMPLES)
    this.publish()
  }

  /**
   * Withdraw an observation when the connection no longer owns its generation.
   * @param target - the disconnected or retired exact target.
   */
  remove(target: Target): void {
    const next = this.samples.filter(({ value }) => value.nodeId !== target.nodeId || value.runtimeId !== target.runtimeId)
    if (next.length === this.samples.length) return
    this.samples = next
    this.publish()
  }

  /** Clear the observations and release their timer on account or Client teardown. */
  clear(): void {
    if (this.samples.length === 0) return
    this.samples = []
    this.publish()
  }

  private publish(): void {
    clearTimeout(this.expiry)
    const now = performance.now()
    this.samples = this.samples.filter(sample => sample.expiresAt > now)
    const oldest = this.samples.at(-1)
    this.expiry = oldest === undefined ? undefined
      : setTimeout(() => { this.publish() }, Math.ceil(oldest.expiresAt - now))
    this.view.set(this.samples.map(sample => sample.value))
  }
}
