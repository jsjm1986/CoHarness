/** Display token counts on space-constrained client surfaces. */

/**
 * Format thousands and millions with one decimal below 100 units and whole units thereafter.
 * @param count - token count to display.
 * @param formatUnit - optional localized unit formatter. The default suffixes are K and M.
 * @returns the compact token count.
 */
export function formatCompactTokens(count: number, formatUnit?: (unit: 'thousand' | 'million', value: string) => string): string {
  if (count < 1_000) return String(count)
  const thousands = count < 1_000_000
  const scaled = count / (thousands ? 1_000 : 1_000_000)
  const value = String(scaled >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10)
  return formatUnit === undefined
    ? value + (thousands ? 'K' : 'M')
    : formatUnit(thousands ? 'thousand' : 'million', value)
}
