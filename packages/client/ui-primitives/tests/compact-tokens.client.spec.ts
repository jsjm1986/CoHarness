import { describe, expect, it } from 'vitest'
import { formatCompactTokens } from '../src/format-compact-tokens.ts'

describe('compact token counts', () => {
  it.each([
    [999, '999'], [1_000, '1K'], [12_240, '12.2K'], [100_500, '101K'],
    [999_999, '1000K'], [1_000_000, '1M'], [99_950_000, '100M'], [101_500_000, '102M'],
  ] as const)('formats %s as %s', (count, expected) => {
    expect(formatCompactTokens(count)).toBe(expected)
  })

  it('shares the precision and delegates scaled unit labels to the active locale', () => {
    const unit = (label: 'thousand' | 'million', value: string) => value + (label === 'thousand' ? ' 千' : ' 百万')
    expect(formatCompactTokens(9, unit)).toBe('9')
    expect(formatCompactTokens(1_200, unit)).toBe('1.2 千')
    expect(formatCompactTokens(1_200_000, unit)).toBe('1.2 百万')
  })
})
