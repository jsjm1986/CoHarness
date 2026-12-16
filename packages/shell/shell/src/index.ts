/**
 * Service Definition for the `ctx.shell` capability seam, covering foreground commands and background process
 * handles. Job ids, ownership, polling, and notices belong to
 * `@deepseek-ai/dsh-jobs`, keeping executors independent of sessions.
 * @module @deepseek-ai/dsh-shell
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { ShellExecRequest, ShellExecSpec, ShellExecution } from './types.ts'

/**
 * Settings namespace of this capability, owned here rather than by either
 * executor family because it names the capability, not an implementation: a
 * host composes exactly one provider of `ctx.shell` (the win32 layer swaps the
 * POSIX rows for the pwsh ones, and mounting both fails loud on a duplicate
 * service registration), so the providers share one namespace without ever
 * registering it twice, and a settings document carried between platforms
 * keeps resolving on both.
 */
import { settingsNamespace } from '@deepseek-ai/dsh-settings'

/** Settings namespace under which shell providers declare their user-facing fields. */
export const SHELL_SETTINGS_NAMESPACE = settingsNamespace('shell')

export { DSH_ENV_PREFIX } from './types.ts'
export type {
  ShellExecRequest,
  ShellExecSpec,
  ShellExecution,
  ShellExpiryPolicy,
  ShellProcess,
  ShellProcessRead,
  ShellProcessStatus,
  ShellRunResult,
  ShellSandboxInfo,
  CollectedOutput,
  DshEnvironment,
  DshEnvironmentKey,
} from './types.ts'
export { parseExitStatus } from './render.ts'
export type { ParsedExitStatus } from './render.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    shell: ShellExecutor
  }
}

/**
 * Abstract Shell execution service. Subclass, implement the abstract methods,
 * and load the subclass as a plugin — it registers as `ctx.shell` (one
 * implementation per context; loading a second throws, which is cordis'
 * standard duplicate-service behavior).
 *
 * {@link execute} resolves with the process handle after preparation. "Foreground" is a property of what the caller awaits, not
 * of the spawn — a caller that awaits {@link ShellExecution.result} ran the
 * command in the foreground; one that keeps the handle ran it in the
 * background. A caller that waits only for a while runs the command under
 * `onExpiry: 'none'` and bounds its own wait; the handle stays valid after
 * the caller stops waiting.
 *
 * Implementations must honor these semantics:
 * - {@link ShellExecution.result} rejects only for infrastructure failures.
 *   Nonzero exits, timeout kills, and abort kills resolve with a descriptive
 *   result: first-cause `timedOut`/`aborted`, the spec's `timeoutMs` echoed.
 * - The handle is published after preparation. `done` settles at process close
 *   and never rejects; spawn failures settle as `killed` with the error on the read
 *   path, while `result()` carries the same failure as its rejection.
 * - `onExpiry: 'none'` arms no deadline; `'kill'` kills at expiry. Expiry
 *   during preparation returns a settled timed-out handle without output.
 * - {@link ShellProcess.readOutput} is incremental: consecutive reads never
 *   repeat output. Lossy reads report truncation and available spill files.
 * - A still-running process is stopped and awaited when its owning
 *   composition tears down. With the subprocess seam that boundary is
 *   `ctx.subprocess` disposal, so a process survives an executor-only reload.
 */
export abstract class ShellExecutor extends Service {
  private readonly preparations = new Map<Promise<readonly string[]>, AbortController>()
  private readonly preparationLifetime = new AbortController()

  constructor(ctx: Context) {
    super(ctx, 'shell')
    ctx.effect(() => async () => {
      this.preparationLifetime.abort(new Error('Shell preparation provider disposed'))
      const pending = [...this.preparations.entries()]
      for (const [, controller] of pending) controller.abort(this.preparationLifetime.signal.reason)
      await Promise.allSettled(pending.map(([work]) => work))
    })
  }

  /**
   * Begin argv preparation owned by this executor. Deadline and caller cancellation can settle
   * the returned result before a provider finishes. Disposal still joins the provider's work.
   * @param upstream - the execution deadline and caller signal, when present.
   * @param prepare - sandbox-aware preparation for the resolved execution policy.
   * @returns the preparation result, the signal to pass onward, and its listener disposer.
   */
  protected prepareArgv(upstream: AbortSignal | undefined, prepare: (signal: AbortSignal) => Promise<readonly string[]>): {
    signal: AbortSignal
    result: Promise<readonly string[]>
    detach(): void
  } {
    this.assertPreparationActive()
    upstream?.throwIfAborted()
    const owner = new AbortController()
    // Forward the resolved deadline cause before preparation observers can abort its caller.
    const forward = (): void => { owner.abort(upstream?.reason) }
    upstream?.addEventListener('abort', forward, { once: true })
    const signal = owner.signal
    const work = Promise.resolve().then(() => { signal.throwIfAborted(); return prepare(signal) })
    this.preparations.set(work, owner)
    const untrack = (): void => { this.preparations.delete(work) }
    void work.then(untrack, untrack)

    const cancelled = Promise.withResolvers<never>()
    const abort = (): void => { cancelled.reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    const result = Promise.race([work, cancelled.promise]).finally(() => { signal.removeEventListener('abort', abort) })
    return { signal, result, detach: () => { upstream?.removeEventListener('abort', forward) } }
  }

  /** Reject a prepared allocation that lost its executor before reaching subprocess admission. */
  protected assertPreparationActive(): void {
    this.preparationLifetime.signal.throwIfAborted()
  }

  /**
   * The sandbox mode this executor applies by default, or `undefined` when it
   * does not sandbox commands.
   * @returns the configured default sandbox mode, when supported.
   */
  get sandboxMode(): SandboxMode | undefined {
    return undefined
  }

  /**
   * Apply implementation-owned defaults and caps to a request before execution.
   * @param request - the caller's request; omitted fields get this
   *   implementation's defaults, capped fields are clamped.
   * @returns the fully-specified spec to hand to {@link execute}.
   */
  abstract resolve(request: ShellExecRequest): ShellExecSpec

  /**
   * Prepare and spawn the command under its resolved deadline.
   * @param spec - a resolved spec from {@link resolve}, never a raw request.
   * @returns the prepared handle, including its result projection;
   *   preparation timeout yields an already-settled handle with no output.
   * @throws on preparation failure or caller cancellation before process publication.
   */
  abstract execute(spec: ShellExecSpec): Promise<ShellExecution>
}

export default ShellExecutor
