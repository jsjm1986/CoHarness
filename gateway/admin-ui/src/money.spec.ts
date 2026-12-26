import { describe, expect, it } from 'vitest'
import { formatCostInput, parseCostInput, parseModelPriceInput } from './money.ts'

const pairs: readonly { micros: number; text: string }[] = [
  { micros: 0, text: '0' },
  { micros: 1, text: '0.000001' },
  { micros: 7, text: '0.000007' },
  { micros: 8_500_000, text: '8.5' },
  { micros: 9_250_001, text: '9.250001' },
  { micros: 9_007_199_254_740_991, text: '9007199254.740991' },
]

describe('cost input helpers', () => {
  it.each(pairs)('formats $micros micros as $text', ({ micros, text }) => {
    expect(formatCostInput(micros)).toBe(text)
  })

  it.each(pairs)('parses $text back to $micros micros', ({ micros, text }) => {
    expect(parseCostInput(text)).toBe(micros)
    expect(formatCostInput(parseCostInput(text))).toBe(text)
  })

  it.each([
    { text: '0.0000004', micros: 0 },
    { text: '0.0000005', micros: 1 },
    { text: '0.9999995', micros: 1_000_000 },
  ])('rounds $text to $micros micros', ({ text, micros }) => {
    expect(parseCostInput(text)).toBe(micros)
  })

  it.each(['', '   ', '.5', '-1', 'NaN', '1e3', '9007199254.740992', '9007199254.7409915'])(
    'rejects %j',
    text => {
      expect(() => parseCostInput(text)).toThrow()
    },
  )
})

describe('model price input', () => {
  it.each([
    ['0', 0], ['  .5  ', 500_000], ['01.250', 1_250_000],
    ['.0000004999', 0], ['.0000005', 1], ['.0001245', 125], ['0.0001245', 125],
    ['.9999995', 1_000_000], ['9007199254.7409914', Number.MAX_SAFE_INTEGER],
  ] as const)('converts %j to %i micro-units', (text, expected) => {
    expect(parseModelPriceInput(text)).toBe(expected)
  })

  it.each(['', ' ', '.', '1.', '1.2.3', '1 2', '-0', '-.5', '+1', '1e3', '.1e2', '0x10', '0b11', 'NaN', 'Infinity'])(
    'rejects %j as invalid syntax',
    text => expect(parseModelPriceInput(text)).toBe('invalid'),
  )

  it.each(['9007199254.7409915', '9007199254.740992', '9'.repeat(320)])('rejects %j after rounding', text => {
    expect(parseModelPriceInput(text)).toBe('too-large')
  })
})
