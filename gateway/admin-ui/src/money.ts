import { decimalToMicros, microsToDecimal } from '../../src/money.ts'

/**
 * Format stored micro-units for an editable decimal input.
 * @param micros - non-negative safe integer micro-units.
 * @returns decimal amount without insignificant trailing zeros.
 */
export function formatCostInput(micros: number): string {
  return microsToDecimal(micros).replace(/0+$/, '').replace(/\.$/, '')
}

/**
 * Parse an editable decimal amount into integer micro-units.
 * @param text - non-negative decimal amount.
 * @returns rounded safe integer micro-units.
 */
export function parseCostInput(text: string): number {
  return decimalToMicros(text.trim())
}

/**
 * Model prices allow a missing leading zero. Quota inputs require the integer part.
 * @param text - price in yuan per million tokens.
 * @returns rounded micro-units or the reason the form must reject the input.
 */
export function parseModelPriceInput(text: string): number | 'invalid' | 'too-large' {
  const amount = text.trim()
  if (!/^(?:\d+|\d*\.\d+)$/u.test(amount)) return 'invalid'
  try {
    return decimalToMicros(amount.startsWith('.') ? '0' + amount : amount)
  } catch {
    // For a non-negative plain decimal the only conversion failure is unsafe rounded micro-units.
    return 'too-large'
  }
}
