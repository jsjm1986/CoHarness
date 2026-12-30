import type { WriteGateVerdict } from './postgres/maintenance-service.ts'

const MAINTENANCE_GATE_CACHE_MS = 300

/** One process observes maintenance through both the control pool and the business pool. */
export class GatewayWriteGate {
  private latest: { startedAt: number; verdict: WriteGateVerdict } | undefined
  private maintenanceEpoch = 0n
  private reopenPending = false
  private recoveredEpoch: bigint | undefined
  private reportedOpenEpoch: bigint | undefined

  /** Highest maintenance epoch observed in this process's database generation. */
  get epoch(): bigint { return this.maintenanceEpoch }

  /** Current serving window confirmed by a completed open heartbeat, including the initial window zero. */
  get confirmedOpenEpoch(): bigint | undefined {
    return this.verdict === 'open' && this.epoch === this.reportedOpenEpoch ? this.epoch : undefined
  }

  /** Latest accepted decision, including the permanent fence on an obsolete process. */
  get verdict(): WriteGateVerdict | undefined { return this.latest?.verdict }

  /**
   * Reject old results even if they return after a newer database read.
   * @param verdict - Decision relative to the process's startup write epoch.
   * @param epoch - Maintenance epoch returned by that same read.
   * @param startedAt - Monotonic time in milliseconds before starting the database read.
   * @returns Decision for this caller. A delayed result cannot reopen the cache.
   */
  observe(verdict: WriteGateVerdict, epoch: bigint, startedAt: number): WriteGateVerdict {
    if (this.verdict === 'stale-epoch') return 'stale-epoch'
    if (verdict !== 'stale-epoch') {
      if (epoch < this.maintenanceEpoch) return 'maintenance'
      if (epoch === this.maintenanceEpoch) {
        // Entering maintenance from serving always advances the epoch.
        if (this.verdict === 'open' && verdict === 'maintenance') return 'maintenance'
        if (this.latest?.verdict === verdict && this.latest.startedAt >= startedAt) return verdict
      }
      // A complete maintenance cycle can fall between two serving reads.
      if (verdict === 'maintenance' || this.latest && epoch > this.maintenanceEpoch) this.reopenPending = true
      this.maintenanceEpoch = epoch
    }
    this.latest = { startedAt, verdict }
    return verdict
  }

  /**
   * Read from the caller's pool. A superseded response cannot authorize work.
   * A failed recheck propagates its error and leaves recovery to a successful open heartbeat.
   * @param read - Fetch the gate against the fixed startup write epoch.
   * @param stopping - Whether this process has stopped admitting new writers.
   * @returns The observed decision, with one fresh read if an open window superseded this response.
   */
  async refresh(
    read: () => Promise<{ verdict: WriteGateVerdict; maintenanceEpoch: bigint }>,
    stopping: () => boolean,
  ): Promise<WriteGateVerdict> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (stopping()) return 'maintenance'
      if (this.verdict === 'stale-epoch') return 'stale-epoch'
      const startedAt = performance.now()
      let gate: Awaited<ReturnType<typeof read>>
      try {
        gate = await read()
      } catch (error) {
        if (attempt > 0 && !stopping() && this.verdict === 'open') this.reopenPending = true
        throw error
      }
      if (stopping()) return 'maintenance'
      const result = this.observe(gate.verdict, gate.maintenanceEpoch, startedAt)
      if (result !== 'maintenance' || this.verdict !== 'open') return result
    }
    this.reopenPending = true
    return 'maintenance'
  }

  /**
   * @param now - Monotonic time in milliseconds.
   * @returns A recent decision or a permanent fence. An expired decision requires another read.
   */
  cached(now: number): WriteGateVerdict | undefined {
    if (this.latest && (this.latest.verdict === 'stale-epoch' || now - this.latest.startedAt < MAINTENANCE_GATE_CACHE_MS)) {
      return this.latest.verdict
    }
    return undefined
  }

  /**
   * Record a completed report, even before background tasks are ready to start.
   * @param verdict - Gate decision sent by the heartbeat.
   * @param epoch - Maintenance epoch captured before awaiting the report.
   */
  reportedHeartbeat(verdict: WriteGateVerdict, epoch: bigint): void {
    this.reportedOpenEpoch = verdict === 'open' ? epoch : undefined
  }

  /**
   * Schedule at most one checkout at a time for work requiring a confirmed open heartbeat.
   * @param admit - Count the writer until its work settles and refuse it during shutdown or maintenance.
   * @param task - Check for pending work and run it only in the same confirmed window.
   * @returns A trigger for startup and subsequent successful heartbeats. Errors reach the caller.
   */
  heartbeatTask(
    admit: (work: () => Promise<void>) => Promise<void>,
    task: { due: () => boolean; run: (epoch: bigint) => Promise<void> },
  ): () => Promise<void> {
    let running = false
    return async () => {
      const scheduled = this.confirmedOpenEpoch
      if (scheduled === undefined || running || !task.due()) return
      running = true
      try {
        await admit(async () => {
          if (scheduled === this.confirmedOpenEpoch && task.due()) await task.run(scheduled)
        })
      } finally { running = false }
    }
  }

  /**
   * After writer admission, pass the epoch captured when the confirmed heartbeat scheduled the task.
   * @param operation - Start work once in the current window. An operation error propagates without automatic replay.
   * @param ready - Additional startup prerequisites checked before and after the writer checkout.
   * @returns A due check and a writer that starts only in the window that scheduled it.
   */
  oncePerWindow(operation: () => Promise<void>, ready = () => true): {
    due: () => boolean
    run: (scheduled: bigint) => Promise<void>
  } {
    let started: bigint | undefined
    const due = (): boolean => this.verdict === 'open' && started !== this.epoch && ready()
    return {
      due,
      run: async scheduled => {
        if (scheduled !== this.epoch || !due()) return
        started = scheduled
        await operation()
      },
    }
  }

  /**
   * Consume the pending recovery only on a successful open heartbeat for the same window.
   * @param reportedEpoch - Maintenance epoch submitted before awaiting the heartbeat.
   * @returns Whether to resume background work once.
   */
  confirmReopen(reportedEpoch: bigint): boolean {
    if (!this.reopenPending || this.verdict !== 'open' || reportedEpoch !== this.maintenanceEpoch) return false
    this.reopenPending = false
    if (this.recoveredEpoch === reportedEpoch) return false
    this.recoveredEpoch = reportedEpoch
    return true
  }
}
