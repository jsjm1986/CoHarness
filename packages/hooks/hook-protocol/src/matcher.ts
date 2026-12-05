/**
 * Matching and command-group selection shared by both hook dialects. Claude treats alphanumeric/underscore/
 * pipe patterns as literal alternatives and other patterns as regex; Codex
 * treats every non-empty pattern as an unanchored regex. Missing, empty, and
 * `*` match all. Runtime matching contains invalid regexes as non-matches;
 * config parsers use {@link matcherDiagnostic} to reject them with a diagnostic.
 * @module @deepseek-ai/dsh-hook-protocol/matcher
 */

import { createContext, Script } from 'node:vm'
import type { CommandHook, MatcherGroup, MatcherMode } from './types.ts'

/** True for an absent / empty / `'*'` pattern — the match-all sentinels. */
function isMatchAll(matcher: string | undefined): boolean {
  return matcher === undefined || matcher === '' || matcher === '*'
}

/** A Claude-literal pattern is purely word chars + `|` (the regex-vs-literal discriminator). */
const CLAUDE_LITERAL = /^[A-Za-z0-9_|]+$/

/** Compile an unanchored matcher regex; invalid patterns return `undefined`. */
function compileRegex(pattern: string): RegExp | undefined {
  try {
    return new RegExp(pattern)
  } catch (_syntaxError) {
    // RegExp construction is the try's only operation, so malformed pattern
    // syntax is the only expected failure.
    return undefined
  }
}

/**
 * Validate one matcher before a bridge accepts its config group.
 * @param matcher - configured pattern; match-all sentinels are valid.
 * @param mode - dialect deciding whether a word-and-pipe pattern is literal.
 * @returns `undefined` for a valid matcher, otherwise a stable diagnostic.
 */
export function matcherDiagnostic(matcher: string | undefined, mode: MatcherMode): string | undefined {
  if (isMatchAll(matcher)) return undefined
  const pattern = matcher as string
  if (mode === 'claude-code' && CLAUDE_LITERAL.test(pattern)) return undefined
  return compileRegex(pattern) === undefined
    ? `invalid ${mode} regex matcher ${JSON.stringify(pattern)}`
    : undefined
}

/**
 * Whether `matcher` selects `query` under the given dialect. Claude literal
 * patterns exact-match pipe-separated alternatives; all other patterns are
 * unanchored regexes. Invalid regexes return `false` rather than throwing;
 * bridge config parsers surface them through {@link matcherDiagnostic} before use.
 * @param matcher - the configured pattern; absent/empty/`'*'` are the match-all sentinels.
 * @param query - the candidate value (a tool name, a session source, …).
 * @param mode - the dialect deciding literal-vs-regex interpretation of the pattern.
 * @returns `true` when the pattern selects the query; `false` on a non-match or an invalid
 *   regex.
 */
export function matchesMatcher(matcher: string | undefined, query: string, mode: MatcherMode): boolean {
  if (isMatchAll(matcher)) return true
  // matcher is a non-empty string past the match-all guard.
  const pattern = matcher as string
  if (mode === 'claude-code' && CLAUDE_LITERAL.test(pattern)) {
    return pattern.split('|').includes(query)
  }
  return compileRegex(pattern)?.test(query) ?? false
}

/**
 * Select configured groups that have command hooks and match the event subject.
 * @param groups - groups for one hook point; absent points select no groups.
 * @param query - the event's matcher subject.
 * @param mode - dialect controlling literal or regex matching.
 * @returns Selected groups in config order, retaining their original references.
 */
export function selectHookGroups(
  groups: readonly MatcherGroup[] | undefined,
  query: string,
  mode: MatcherMode,
): MatcherGroup[] {
  return (groups ?? []).filter(group => group.hooks.length > 0 && matchesMatcher(group.matcher, query, mode))
}

/** Time allowed for regex matching at one configured hook point. */
export const DEFAULT_MAX_MATCHER_TIME_MS = 50

/** Regex selection at a hook point exhausted its shared budget. */
export class HookMatcherTimeoutError extends Error {
  /**
   * @param mode - the bridge's matching dialect.
   * @param matcher - the regex being evaluated when the budget elapsed.
   * @param budgetMs - the configured limit for the full hook point.
   * @param durationMs - time spent evaluating regexes at the hook point.
   */
  constructor(mode: MatcherMode, readonly matcher: string, budgetMs: number, readonly durationMs: number) {
    super(`${mode} hook matching exceeded ${budgetMs} ms`)
    this.name = 'HookMatcherTimeoutError'
  }
}

/**
 * Keep compiled matchers with one bridge and bound regex work on each event.
 * @param mode - the bridge's matching dialect.
 * @param maxTimeMs - the wall-clock budget shared by regex evaluations at a hook point.
 * @returns a selector that applies the hook permission before running its matcher.
 * @throws {HookMatcherTimeoutError} when regex evaluation consumes the matching budget.
 */
export function createHookGroupSelector(mode: MatcherMode, maxTimeMs: number): (
  groups: readonly MatcherGroup[] | undefined, query: string, permits: (hook: CommandHook) => boolean,
) => MatcherGroup[] {
  const patterns = new Map<string, RegExp | undefined>()
  const state: { pattern?: RegExp; query?: string } = {}
  const context = createContext(state)
  const evaluate = new Script('pattern.test(query)')
  return (groups, query, permits) => {
    const selected: MatcherGroup[] = []
    let timeLeft = maxTimeMs
    for (const group of groups ?? []) {
      const hooks = group.hooks.filter(permits)
      if (hooks.length === 0) continue
      const matcher = group.matcher
      let matches = isMatchAll(matcher)
      if (!matches && matcher !== undefined) {
        if (mode === 'claude-code' && CLAUDE_LITERAL.test(matcher)) {
          matches = matcher.split('|').includes(query)
        } else {
          if (!patterns.has(matcher)) patterns.set(matcher, compileRegex(matcher))
          const pattern = patterns.get(matcher)
          if (pattern === undefined) continue
          const before = performance.now()
          let interrupted = false
          try {
            state.query = query
            state.pattern = pattern
            matches = evaluate.runInContext(context, { timeout: Math.max(1, Math.ceil(timeLeft)) }) === true
          } catch (error) {
            if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw error
            interrupted = true
          } finally {
            delete state.query
            delete state.pattern
            timeLeft -= performance.now() - before
          }
          if (interrupted || timeLeft <= 0) throw new HookMatcherTimeoutError(mode, matcher, maxTimeMs, maxTimeMs - timeLeft)
        }
      }
      if (matches) selected.push(hooks.length === group.hooks.length ? group : { ...group, hooks })
    }
    return selected
  }
}
