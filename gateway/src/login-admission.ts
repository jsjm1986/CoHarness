/** Process-local admission for login database and password verification work. */

/** At capacity, leave account failure counters untouched and allow the caller to retry. */
export class LoginAdmission {
  private active = 0
  private readonly queued: Array<() => void> = []

  /** @param limits - configured bounds on running and pending login operations. */
  constructor(private readonly limits: { maxActive: number; maxQueued: number }) {}

  /**
   * @param operation - a login operation including its database reads and password verification.
   * @returns the login outcome, or `busy` when the queue has reached its configured bound.
   */
  async run<T>(operation: () => Promise<T>): Promise<T | 'busy'> {
    if (this.active < this.limits.maxActive) {
      this.active++
    } else {
      if (this.queued.length >= this.limits.maxQueued) return 'busy'
      await new Promise<void>(resolve => { this.queued.push(resolve) })
    }

    try {
      return await operation()
    } finally {
      const next = this.queued.shift()
      if (next === undefined) this.active--
      else next()
    }
  }
}
