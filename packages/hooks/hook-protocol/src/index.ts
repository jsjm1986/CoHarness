/**
 * Shared, non-plugin hook protocol library: matching, command execution and
 * decoding, restrictive outcome merging, durable event helpers, and detached
 * run quiescence. Claude Code and Codex bridges own their distinct payloads,
 * environment rules, matcher mode, and typed extension-point mappings.
 * @module @deepseek-ai/dsh-hook-protocol
 */

export type {
  CommandHook,
  HookDialect,
  HookOutput,
  MatcherGroup,
  MatcherMode,
} from './types.ts'
export { createHookGroupSelector, DEFAULT_MAX_MATCHER_TIME_MS, HookMatcherTimeoutError, matcherDiagnostic, matchesMatcher, selectHookGroups } from './matcher.ts'
export { parseHookOutput } from './codec.ts'
export { DEFAULT_HOOK_TIMEOUT_MS, parseHookTimeoutSeconds, runHook } from './runner.ts'
export type { RunHookOptions, RunHookResult } from './runner.ts'
export { mergeHookOutputs } from './merge.ts'
export type { MergedDecision, MergedHookOutcome } from './merge.ts'
export {
  appendHookInvoked, appendHookResult, capModelFeedback, DEFAULT_MODEL_FEEDBACK_MAX_CHARS, DEFAULT_STDERR_SUMMARY_MAX_CHARS,
  selectHookPoint, summarizeStderr,
} from './events.ts'
export type { HookInvocation, HookPointSelection, HookResultRecord } from './events.ts'
export { createDetachedRuns, trackHookPoints } from './detached.ts'
export type { DetachedRuns } from './detached.ts'
