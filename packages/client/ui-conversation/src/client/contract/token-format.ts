/** Localized token counts and prompt-cache percentages shared by conversation readers. */
import { formatCompactTokens } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TokenUsageProjection } from '@deepseek-ai/dsh-token-meter/client'
import type { ComposerBarProps } from './slots.ts'

/**
 * Format a token count using compact locale-owned units.
 * @param value - non-negative token count to display.
 * @param t - translation function for unit labels.
 * @returns a compact localized token string.
 */
export function formatTokens(value: number, t: ComposerBarProps['t']): string {
  return formatCompactTokens(value, (unit, amount) =>
    t(unit === 'thousand' ? 'number.thousand' : 'number.million', { value: amount }))
}

/**
 * Format an exact integer token count with locale-owned digit grouping.
 * @param value - integer token count to display.
 * @param t - translation function for the grouping separator.
 * @returns the grouped localized integer string.
 */
export function formatExactTokens(value: number, t: ComposerBarProps['t']): string {
  const digits = String(value)
  const groups: string[] = []
  for (let end = digits.length; end > 0; end -= 3) {
    groups.unshift(digits.slice(Math.max(0, end - 3), end))
  }
  return groups.join(t('number.groupSeparator'))
}

function roundedPercentUnits(cacheReadTokens: number, denominator: number, decimalPlaces: 0 | 1): number {
  const unitsPerPercent = decimalPlaces === 0 ? 1 : 10
  const scale = unitsPerPercent * 100
  const doubledScale = scale * 2
  const quotient = Math.floor(denominator / doubledScale)
  const remainder = denominator % doubledScale
  let lower = 0
  let upper = scale
  while (lower < upper) {
    const candidate = Math.floor((lower + upper + 1) / 2)
    const factor = candidate * 2 - 1
    const threshold = factor * quotient + Math.ceil(factor * remainder / doubledScale)
    if (cacheReadTokens >= threshold) lower = candidate
    else upper = candidate - 1
  }
  return lower
}

function displayPercentUnits(units: number, decimalPlaces: 0 | 1): string {
  if (decimalPlaces === 0) return String(units)
  const whole = Math.floor(units / 10)
  const tenths = units % 10
  return tenths === 0 ? String(whole) : `${whole}.${tenths}`
}

/**
 * Display a cache-hit percentage without rounding a partial hit to 100%.
 * @param cacheReadTokens - number of prompt tokens served from cache.
 * @param promptTokens - total prompt tokens used as the denominator.
 * @param decimalPlaces - requested precision, either zero or one decimal place.
 * @param missedInputTokens - independently recorded misses when rounding a cumulative total can hide a missed token.
 * @returns the formatted percentage, or `null` when the denominator is zero.
 */
export function formatCacheHitPercent(
  cacheReadTokens: number,
  promptTokens: number,
  decimalPlaces: 0 | 1 = 0,
  missedInputTokens = promptTokens - cacheReadTokens,
): string | null {
  if (promptTokens === 0) return null
  if (missedInputTokens === 0) return '100'
  const rounded = roundedPercentUnits(cacheReadTokens, promptTokens, decimalPlaces)
  const full = decimalPlaces === 0 ? 100 : 1_000
  if (rounded < full) return displayPercentUnits(rounded, decimalPlaces)
  let places = 1
  let scaledGap = missedInputTokens * 200
  const denominatorTens = Math.floor(promptTokens / 10)
  while (scaledGap <= denominatorTens) {
    scaledGap *= 10
    places += 1
  }
  const denominatorOnes = promptTokens % 10
  let loss = 5
  for (let candidate = 1; candidate < 5; candidate += 1) {
    const factor = candidate * 2 + 1
    const threshold = factor * denominatorTens + Math.floor(factor * denominatorOnes / 10)
    if (scaledGap <= threshold) {
      loss = candidate
      break
    }
  }
  return `99.${'9'.repeat(places - 1)}${10 - loss}`
}

/**
 * Display-ready cache-hit share of prompt-side input over the whole durable log.
 * @param usage - the session's token-usage projection value.
 * @returns integer text when integer rounding stays below 100, otherwise the
 * minimum decimal precision that still rounds below 100; a full hit returns
 * 100, and no billed input returns null.
 */
export function cacheHitPercent(usage: TokenUsageProjection): string | null {
  const missed = usage.uncachedInputTokens + usage.cacheWriteTokens
  return formatCacheHitPercent(usage.cacheReadTokens, billedInputTokens(usage), 0, missed)
}

/**
 * Sum the three disjoint prompt-side billing buckets.
 * @param usage - the session's token-usage projection value.
 * @returns billed input tokens.
 */
export function billedInputTokens(usage: TokenUsageProjection): number {
  return usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
}
