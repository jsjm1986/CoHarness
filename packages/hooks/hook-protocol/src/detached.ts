/**
 * Quiescence tracking for hook runs and bridge-owned continuations. Bridges
 * retain work, pass the tracker signal into execution,
 * and drain on disposal so no process or late callback outlives the fiber.
 * @module @deepseek-ai/dsh-hook-protocol/detached
 */

import { mergeHookOutputs, type MergedHookOutcome } from './merge.ts'

/** In-flight registry for one hook bridge. */
export interface DetachedRuns {
  /**
   * The abort signal every tracked run must hand to {@link runHook} (via its
   * `signal` option). {@link drain} fires it so a still-running hook process is
   * killed rather than awaited out to its timeout (default 10 minutes).
   */
  readonly signal: AbortSignal
  /**
   * Register one detached run until it settles. Pass the FULL chain — the hook
   * run and its continuation/error handler — so {@link drain} waits for the
   * side effects (an inject, a warn), not just the process exit. A rejected
   * chain is absorbed here (settlement bookkeeping only), but rejection
   * handling is still the caller's job: an untracked `.catch` is what turns a
   * failure into a logged warning instead of silence.
   * @param run - the detached run chain to hold until settled.
   */
  track(run: Promise<unknown>): void
  /**
   * Run a hook point with both the caller's cancellation and the bridge lifetime.
   * @param signal - lifetime of the calling turn, tool, or event.
   * @param withdrawn - result for a bridge disposed before it publishes a decision.
   * @param operation - hook processing, including any Session records it owns.
   * @returns the tracked result, or the withdrawn result when the bridge is disposed.
   */
  run<T>(signal: AbortSignal, withdrawn: () => T, operation: (signal: AbortSignal) => Promise<T>): Promise<T>
  /**
   * Abort {@link signal}, then resolve once every tracked chain has settled —
   * including chains tracked while the drain is in progress. The bridge
   * registers this as its effect disposer; cordis awaits it, so
   * `fiber.dispose()` resolving means the bridge's work is quiescent.
   * A run tracked AFTER drain resolves is not awaited by anyone — by then the
   * bridge's listeners are disposed, so nothing can start one.
   * @returns resolves when all tracked runs have settled.
   */
  drain(): Promise<void>
}

type HookPointOperation<Options> = (
  point: string,
  matchQuery: string,
  payload: Record<string, unknown>,
  options: Options,
) => Promise<MergedHookOutcome>

/** Bind hook decisions to the bridge lifetime and the caller's cancellation.
 * @param runs - tracker owned by the bridge.
 * @param operation - dialect's hook execution and Session recording.
 * @returns the hook point runner, which yields a neutral outcome after bridge disposal.
 */
export function trackHookPoints<Options extends { readonly signal: AbortSignal }>(
  runs: DetachedRuns,
  operation: HookPointOperation<Options>,
): HookPointOperation<Options> {
  return (point, matchQuery, payload, options) => runs.run(options.signal, () => mergeHookOutputs([]), signal =>
    operation(point, matchQuery, payload, { ...options, signal }))
}

/**
 * Create a {@link DetachedRuns} tracker (one per bridge `apply()`); settled
 * runs are pruned so a long-lived session does not accumulate them.
 * @returns the tracker.
 */
export function createDetachedRuns(): DetachedRuns {
  const inflight = new Set<Promise<unknown>>()
  const controller = new AbortController()
  const isDraining = (): boolean => controller.signal.aborted
  function track(run: Promise<unknown>): void {
    inflight.add(run)
    const settled = (): void => { inflight.delete(run) }
    void run.then(settled, settled)
  }
  return {
    signal: controller.signal,
    track,
    run<T>(signal: AbortSignal, withdrawn: () => T, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
      const run = (async () => {
        if (isDraining()) return withdrawn()
        try {
          const result = await operation(AbortSignal.any([signal, controller.signal]))
          return isDraining() ? withdrawn() : result
        } catch (error: unknown) {
          if (isDraining()) return withdrawn()
          throw error
        }
      })()
      track(run)
      return run
    },
    async drain(): Promise<void> {
      controller.abort(new Error('hook bridge disposed'))
      // Re-check after each wave: a chain can be tracked while a prior wave is
      // settling; loop until the registry is observed empty.
      while (inflight.size > 0) {
        await Promise.allSettled([...inflight])
      }
    },
  }
}
