/**
 * Pure position arithmetic: which positions a route supports, and where
 * compaction runs for one selection.
 * @module @deepseek-ai/dsh-compaction-threshold/budget
 */

import type { CompactionPosition } from './types.ts'

/** Route and policy facts reported by the compaction backend that owns the session. */
export interface CompactionFacts {
  /** Route context capacity. */
  readonly contextWindow: number
  /** Output cap the route requests; 0 when none is declared. */
  readonly outputTokens: number
  /** Whether the route lowers its output cap to the room its input leaves. */
  readonly outputFitsContext: boolean
  /** Position from the backend's own rule; undefined when that rule has no answer for this route. */
  readonly ruleTokens: number | undefined
  /** Recent conversation the backend keeps verbatim. */
  readonly retainTokens: number
  /** Whether repeated failures have paused the backend. */
  readonly paused: boolean
}

/** What one session's requests carry besides the conversation, and how its estimates compare to real usage. */
export interface ContextEstimate {
  /** Estimated size of the system prompt and tool declarations, which compaction cannot shrink. */
  readonly fixedTokens: number
  /**
   * Provider-reported tokens per estimated token, at least 1. The estimator
   * underprices CJK text, so its figures alone would promise too much room.
   */
  readonly density: number
}

/** Validated limits applied to every route. */
export interface PositionLimits {
  /** Window share used when the backend rule leaves less than `minConversationTokens`. */
  readonly fallbackRatio: number
  /** Largest selectable window share. */
  readonly maxRatio: number
  /** Conversation growth that must fit between two compactions. */
  readonly minConversationTokens: number
  /** Reply size that must fit after the context reaches the position. */
  readonly minReplyTokens: number
  /** Assumed size of one compaction summary. */
  readonly summaryTokens: number
}

/** Resolved positions of one route for one session. */
export interface ResolvedPositions {
  /** Position in effect. */
  readonly current: CompactionPosition | null
  /** Position without a selection. */
  readonly automatic: CompactionPosition | null
  /** Selectable positions, ascending. */
  readonly positions: readonly CompactionPosition[]
  /** Estimated context size right after a compaction. */
  readonly afterTokens: number
}

/**
 * Input undercount allowance of routes that fit their output into the window:
 * the pi-ai request builder keeps the larger of a fixed margin and a share of
 * the input, and gives up the share once it would leave a short reply.
 */
const INPUT_MARGIN_TOKENS = 4_096
const INPUT_MARGIN_RATIO = 0.15
const SHORT_REPLY_TOKENS = 32_768

/** Estimate the largest reply a route can produce after `inputTokens`. */
function replyTokensAt(facts: CompactionFacts, inputTokens: number): number | null {
  const declared = facts.outputTokens === 0 ? null : facts.outputTokens
  if (!facts.outputFitsContext) return declared
  const left = facts.contextWindow - inputTokens
  let room = left - Math.max(INPUT_MARGIN_TOKENS, Math.ceil(inputTokens * INPUT_MARGIN_RATIO))
  if (room < SHORT_REPLY_TOKENS) room = Math.min(SHORT_REPLY_TOKENS, left - INPUT_MARGIN_TOKENS)
  room = Math.max(0, room)
  return declared === null ? room : Math.min(declared, room)
}

/**
 * Resolve every position of one route. A window too small to leave
 * `minConversationTokens` after a compaction and `minReplyTokens` after the
 * position offers no selection and keeps the backend rule unchanged. A window
 * that only real usage shows to be too small compacts at its largest position.
 * @param facts - route and policy facts from the compaction backend.
 * @param context - fixed request parts and the measured density of this session's estimates.
 * @param percent - selected window share, or null for the automatic position.
 * @param limits - validated deployment limits.
 * @returns effective, automatic, and selectable positions with the size expected after a compaction.
 */
export function resolvePositions(
  facts: CompactionFacts,
  context: ContextEstimate,
  percent: number | null,
  limits: PositionLimits,
): ResolvedPositions {
  const { contextWindow, ruleTokens } = facts
  const at = (tokens: number): CompactionPosition => ({
    percent: Math.round(tokens / contextWindow * 100),
    tokens,
    replyTokens: replyTokensAt(facts, tokens),
  })
  const share = (value: number): CompactionPosition => at(Math.floor(contextWindow * value / 100))

  const keptTokens = context.fixedTokens + facts.retainTokens
  const afterTokens = Math.ceil(keptTokens * context.density) + limits.summaryTokens
  const minTokens = afterTokens + limits.minConversationTokens
  const reservedReply = facts.outputFitsContext
    ? limits.minReplyTokens + INPUT_MARGIN_TOKENS
    : Math.max(limits.minReplyTokens, facts.outputTokens)
  const maxTokens = Math.min(contextWindow * limits.maxRatio, contextWindow - reservedReply)
  const max = Math.floor(maxTokens / contextWindow * 100)
  const lowest = (tokens: number): number => Math.ceil(tokens / contextWindow * 100)
  const rule = ruleTokens === undefined ? null : at(ruleTokens)
  if (lowest(keptTokens + limits.summaryTokens + limits.minConversationTokens) >= max) {
    return { current: rule, automatic: rule, positions: [], afterTokens }
  }
  const min = lowest(minTokens)
  if (min >= max) {
    const latest = share(max)
    return { current: latest, automatic: latest, positions: [], afterTokens }
  }

  const clamp = (value: number): number => Math.min(max, Math.max(min, value))
  const automatic = rule !== null && rule.tokens >= minTokens
    ? rule
    : share(clamp(Math.round(limits.fallbackRatio * 100)))
  return {
    current: percent === null ? automatic : share(clamp(percent)),
    automatic,
    positions: Array.from({ length: max - min + 1 }, (_, index) => share(min + index)),
    afterTokens,
  }
}
