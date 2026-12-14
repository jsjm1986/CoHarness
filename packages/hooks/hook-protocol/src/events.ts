/**
 * Append helpers for durable, log-only hook events. They carry no surface
 * intent and must remain turn-enclosed and invoked/result paired. Mid-turn hook
 * points satisfy that boundary; SessionStart records injected context instead
 * and does not append `hook/*` outside a turn.
 * @module @deepseek-ai/dsh-hook-protocol/events
 */

import type { Session } from '@deepseek-ai/dsh-session'
import { HookMatcherTimeoutError } from './matcher.ts'
import { mergeHookOutputs, type MergedHookOutcome } from './merge.ts'
import type { HookDialect, HookOutput, MatcherGroup } from './types.ts'

/** What identifies a hook invocation across its invoked/result pair. */
export interface HookInvocation {
  /** The open turn the invocation lives inside. */
  turn: number
  /** The hook point (`PreToolUse`, `Stop`, …). */
  point: string
  /** The bridge dialect that ran it. */
  dialect: HookDialect
  /** A stable id correlating the invoked event with its result. */
  handlerId: string
  /** The matcher-group pattern; absent or `undefined` is omitted from the event. */
  matcher?: string | undefined
}

/** The decided outcome half of the pair. */
export interface HookResultRecord {
  turn: number
  point: string
  handlerId: string
  /**
   * The decoded outcome the run produced. {@link appendHookResult} derives the
   * durable `decision`/`exitCode`/`stderrSummary` fields from it, so the shared
   * event's semantics live here, in the lib that declares it, not per-bridge.
   */
  output: HookOutput
  /**
   * Character cap for the derived `stderrSummary`. The bound is the bridge's
   * to own (its `stderrSummaryMaxChars` config) and is passed in explicitly —
   * {@link DEFAULT_STDERR_SUMMARY_MAX_CHARS} is the reference default.
   */
  stderrSummaryMaxChars: number
  /** Wall-clock duration of the run (from `runHook`) — durable audit timing. */
  durationMs: number
}

/**
 * The reference default for {@link HookResultRecord.stderrSummaryMaxChars}
 * (both bridges' config default). It lives here, once, next to the truncation
 * rule it bounds, so the bridges cannot drift apart on the shared event's
 * default cap.
 */
export const DEFAULT_STDERR_SUMMARY_MAX_CHARS = 500

/** Preserve complete code points within the prefix budget shared by both summaries. */
function capText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const last = text.codePointAt(maxChars - 1)
  const end = last !== undefined && last > 0xffff ? maxChars - 1 : maxChars
  return text.slice(0, end) + '…'
}

/**
 * Truncate a hook's stderr for {@link HookResultRecord.stderrSummary}: trimmed,
 * `undefined` when empty, cut at `maxChars` with an ellipsis when over. The
 * bound is a parameter — like `runHook`'s `defaultTimeoutMs`, each bridge owns
 * the config default and passes it in.
 * @param stderr - the hook's raw captured stderr.
 * @param maxChars - UTF-16 code units available before the ellipsis.
 * @returns the trimmed, capped summary, or `undefined` when stderr is blank.
 */
export function summarizeStderr(stderr: string, maxChars: number): string | undefined {
  const t = stderr.trim()
  if (t.length === 0) return undefined
  return capText(t, maxChars)
}

/**
 * Reference default for a bridge's `modelFeedbackMaxChars` — the bound on one
 * piece of hook-authored text (a merged reason, one `additionalContext` entry,
 * a `stopReason`) before it reaches model context.
 */
export const DEFAULT_MODEL_FEEDBACK_MAX_CHARS = 2_000

/**
 * Bound one hook-authored text destined for model context at `maxChars` with
 * an ellipsis, like {@link summarizeStderr} but without trimming — reasons and
 * contexts are already decoded text, not raw streams.
 * @param text - the hook-authored text.
 * @param maxChars - UTF-16 code units available before the ellipsis.
 * @returns the text, capped.
 */
export function capModelFeedback(text: string, maxChars: number): string {
  return capText(text, maxChars)
}

/**
 * Append a `hook/invoked` event naming the handler and hook point to `session`.
 * @param session - the session whose open turn records the event.
 * @param invocation - the invocation identity; absent or `undefined` matchers are omitted from the payload.
 */
export function appendHookInvoked(session: Session, invocation: HookInvocation): void {
  session.append('hook/invoked', {
    turn: invocation.turn,
    point: invocation.point,
    dialect: invocation.dialect,
    handlerId: invocation.handlerId,
    ...invocation.matcher !== undefined ? { matcher: invocation.matcher } : {},
  })
}

/**
 * Append the durable result paired with `hook/invoked`. The recorded decision
 * is the execution failure, the parsed decision, `stop` for `continue:false`, or `pass`; stderr
 * is trimmed and capped, and an absent process exit stays omitted.
 * @param session - the session whose open turn records the event.
 * @param record - the outcome to record: the decoded output plus the summary cap and duration.
 */
export function appendHookResult(session: Session, record: HookResultRecord): void {
  const { output } = record
  const stderrSummary = summarizeStderr(output.stderr, record.stderrSummaryMaxChars)
  session.append('hook/result', {
    turn: record.turn,
    point: record.point,
    handlerId: record.handlerId,
    decision: output.failure ?? output.decision ?? (output.continue === false ? 'stop' : 'pass'),
    ...output.exitCode !== undefined ? { exitCode: output.exitCode } : {},
    ...stderrSummary !== undefined ? { stderrSummary } : {},
    durationMs: record.durationMs,
  })
}

/**
 * Record a matcher deadline before any command is dispatched.
 * @param session - the Session that owns the open turn.
 * @param invocation - the hook point and attempt identity.
 * @param error - the shared regex timeout.
 * @param stderrSummaryMaxChars - the bridge's cap for the failure diagnostic.
 */
function appendHookMatcherTimeout(
  session: Session, invocation: HookInvocation, error: HookMatcherTimeoutError, stderrSummaryMaxChars: number,
): void {
  appendHookInvoked(session, { ...invocation, matcher: error.matcher })
  appendHookResult(session, {
    ...invocation, durationMs: error.durationMs, stderrSummaryMaxChars,
    output: { exitCode: undefined, stdout: '', stderr: error.message, failure: 'matcher-timed-out' },
  })
}

/** The open-turn owner and dialect of one matcher selection. */
export interface HookPointSelection {
  point: string
  dialect: HookDialect
  session: Session | undefined
  turn: number | undefined
  signal: AbortSignal
  nextHandlerId: (point: string) => string
  stderrSummaryMaxChars: number
}

/**
 * Select commands or attribute matcher timeouts to the responsible hook point.
 * @param select - selection with the dialect's matcher and permission rules.
 * @param attempt - owner, cancellation and durable invocation identity.
 * @returns selected groups or a pre-tool denial when matching times out.
 * @throws when selection fails outside pre-tool admission.
 */
export function selectHookPoint(
  select: () => MatcherGroup[], attempt: HookPointSelection,
): { groups: MatcherGroup[] } | { denied: MergedHookOutcome } {
  try { return { groups: select() } } catch (error) {
    if (!(error instanceof HookMatcherTimeoutError)) throw error
    attempt.signal.throwIfAborted()
    const { session, turn, point } = attempt
    if (session !== undefined && turn !== undefined) {
      appendHookMatcherTimeout(session, { turn, point, dialect: attempt.dialect, handlerId: attempt.nextHandlerId(point) },
        error, attempt.stderrSummaryMaxChars)
    }
    if (point !== 'PreToolUse') throw error
    return { denied: { ...mergeHookOutputs([]), decision: 'deny', reason: error.message } }
  }
}
