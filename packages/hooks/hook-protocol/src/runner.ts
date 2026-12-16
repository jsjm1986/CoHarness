/**
 * Execute command hooks through `ctx.shell`, using its credential scrub,
 * process-group cancellation, and timeout machinery. The bridge supplies the
 * trusted stdin payload and dialect environment, then this module decodes the
 * captured outcome.
 * @module @deepseek-ai/dsh-hook-protocol/runner
 */

import type { ShellExecutor, ShellExecRequest, ShellRunResult } from '@deepseek-ai/dsh-shell'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import { parseHookOutput } from './codec.ts'
import type { CommandHook, HookOutput } from './types.ts'

/**
 * The reference default per-hook timeout, in ms (10 minutes) — the value both
 * Claude Code and Codex apply to a hook whose config sets no `timeout`. It
 * lives here, once, as the protocol's default; the bridges' `defaultTimeoutMs`
 * config defaults to it, and a per-hook {@link CommandHook.timeoutSec} is the
 * override API.
 */
export const DEFAULT_HOOK_TIMEOUT_MS = 600_000

/** Parse a numeric hook-specific timeout; other values leave the bridge default in effect.
 * @param value - configured timeout in seconds.
 * @returns a positive finite timeout in seconds, or undefined.
 * @throws {SyntaxError} when a numeric timeout cannot represent at least one millisecond.
 */
export function parseHookTimeoutSeconds(value: unknown): number | undefined {
  if (typeof value !== 'number') return undefined
  const milliseconds = value * 1000
  if (!Number.isFinite(milliseconds) || milliseconds < 1) throw new SyntaxError('Hook timeout must be at least one millisecond')
  return value
}

/** Everything a single hook invocation needs beyond its command line. */
export interface RunHookOptions {
  /** The JSON payload object written to the hook's stdin (the bridge builds it). */
  payload: unknown
  /** Extra env vars for the hook process (`CLAUDE_PROJECT_DIR`, …); the bridge builds these. */
  env?: Record<string, string>
  /** Working directory for the hook (defaults to the executor's own default when omitted). */
  cwd?: string
  /** Owning context and Session for resolving the hook's shell sandbox policy. */
  scope?: { readonly ctx: Context; readonly session: Session }
  /** Explicit owning-operation signal; firing it cancels the hook run. */
  readonly signal: AbortSignal
  /** Whether to append a trailing newline to the stdin payload (CC yes, Codex no). */
  trailingNewline: boolean
  /**
   * Timeout applied when the hook's config sets no `timeout` of its own. The
   * bridge owns the default (its `defaultTimeoutMs` config, reference default
   * {@link DEFAULT_HOOK_TIMEOUT_MS}) and passes it in explicitly.
   */
  defaultTimeoutMs: number
  /**
   * The event this hook is firing for (e.g. `'PreToolUse'`). When set, a
   * structured `hookSpecificOutput` block whose `hookEventName` names a DIFFERENT
   * event is treated as malformed and its event-scoped fields are discarded (see
   * {@link parseHookOutput}). Omit it to apply any block as-is.
   */
  expectedEventName?: string
}

/** The {@link HookOutput} plus the wall-clock duration of the run (for `hook/result`). */
export interface RunHookResult {
  output: HookOutput
  /** Wall-clock duration of the run, from `now` — durable on the `hook/result` event. */
  durationMs: number
}

function hookFailure(result: ShellRunResult): HookOutput['failure'] {
  if (result.timedOut) return 'timed-out'
  if (result.aborted) return 'cancelled'
  if (result.stdout.truncated || result.stderr.truncated) return 'truncated'
  if (result.exitCode !== 0 && result.exitCode !== 2) return 'execution-error'
  return undefined
}

/**
 * Run `hook` with serialized stdin and decode its outcome. A hook-specific
 * timeout in seconds overrides the default; trusted environment entries merge
 * after the executor scrub. The payload must be JSON-serializable. Encoding
 * can reject before execution. Executor rejection yields an outcome without an exit code.
 * @param bash - The executor service the command runs through.
 * @param hook - the configured command; its `timeoutSec` (wire unit: seconds) overrides the default timeout.
 * @param options - the invocation's payload, env, cwd, signal, stdin framing, and default timeout.
 * @param now - millisecond clock used for the reported duration.
 * @returns the decoded output plus the run's wall-clock duration.
 */
export async function runHook(
  bash: Pick<ShellExecutor, 'resolve' | 'execute'> & Partial<Pick<ShellExecutor, 'sandboxMode'>>,
  hook: CommandHook,
  options: RunHookOptions,
  now: () => number,
): Promise<RunHookResult> {
  const started = now()
  const timeoutMs = hook.timeoutSec !== undefined ? hook.timeoutSec * 1000 : options.defaultTimeoutMs
  const stdin = JSON.stringify(options.payload) + (options.trailingNewline ? '\n' : '')

  const request = {
    command: hook.command,
    timeoutMs,
    stdin,
    signal: options.signal,
    ...options.cwd !== undefined ? { workdir: options.cwd } : {},
    ...options.env !== undefined ? { env: options.env } : {},
  }

  try {
    const scope = options.scope
    let sandboxPolicy: ShellExecRequest['sandboxPolicy']
    if (scope !== undefined && bash.sandboxMode !== undefined) {
      const policy: SandboxPolicyService | undefined = scope.ctx.get('sandboxPolicy')
      if (policy === undefined) throw new Error('Hook shell has no sandbox policy service')
      sandboxPolicy = policy.resolve({ session: scope.session })
    }
    const result = await (await bash.execute(bash.resolve({
      ...request,
      ...sandboxPolicy === undefined ? {} : { sandboxPolicy },
    }))).result()
    // ShellRunResult.exitCode is `number | null` (null = died by signal); the
    // protocol's exit-code contract is numeric, so a signal death maps to
    // `undefined` (a non-blocking error — no clean exit code to act on).
    const exitCode = result.exitCode ?? undefined
    const failure = hookFailure(result)
    return {
      output: failure === undefined
        ? parseHookOutput(exitCode, result.stdout.text, result.stderr.text, options.expectedEventName)
        : { exitCode, stdout: '', stderr: result.stderr.text.trim(), failure },
      durationMs: now() - started,
    }
  } catch (error: unknown) {
    // The executor rejects only on infrastructure faults (unusable workdir,
    // missing shell). A hook that cannot run is a non-blocking error: no exit
    // code, the failure on stderr for the record. The turn proceeds.
    const message = error instanceof Error ? error.message : String(error)
    return {
      output: { ...parseHookOutput(undefined, '', message), failure: options.signal.aborted ? 'cancelled' : 'execution-error' },
      durationMs: now() - started,
    }
  }
}
