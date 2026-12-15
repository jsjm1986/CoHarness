/** Type-specific horizontal previews without changing raw inspector data. */

/** Maximum text length of a horizontal row preview. */
export const INSPECTOR_PREVIEW_LIMIT = 240

const DELTA_PREVIEW_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['tool-call-delta', ['argumentsDelta']],
  ['reasoning-delta', ['text']],
])

/**
 * Clip display text without leaving the first half of a surrogate pair.
 * @param value - Unmodified text to preview.
 * @param limit - Maximum UTF-16 code units.
 * @returns A prefix ending at a code point boundary.
 */
export function previewPrefix(value: string, limit = INSPECTOR_PREVIEW_LIMIT): string {
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '')
}

function preview(value: unknown, depth: number, hiddenRootFields: readonly string[]): string {
  if (typeof value === 'string') return previewPrefix(value, 180)
  if (value === null || typeof value !== 'object') return String(value)
  if (depth > 1) return Array.isArray(value) ? `[${value.length}]` : '{…}'
  const fields = 'type' in value && typeof value.type === 'string' ? DELTA_PREVIEW_FIELDS.get(value.type) : undefined
  const entries: [string, unknown][] = []
  const record = value as Record<string, unknown>
  if (fields === undefined) {
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue
      const lower = key.length <= 8 ? key.toLowerCase() : key
      if (['type', 'seq', 'sequence'].includes(lower) || depth === 0 && (lower === 'time' || hiddenRootFields.includes(key))) continue
      entries.push([previewPrefix(key), record[key]])
      if (entries.length === 5) break
    }
  } else {
    for (const key of fields) {
      if (Object.hasOwn(record, key) && (depth !== 0 || !hiddenRootFields.includes(key))) entries.push([key, record[key]])
    }
  }
  const [first, second] = entries
  if (first !== undefined && second === undefined) return preview(first[1], depth + 1, hiddenRootFields)
  return previewPrefix(entries.map(([key, item]) => `${key}: ${preview(item, depth + 1, hiddenRootFields)}`).join(' · '))
}

/**
 * Format horizontal data with type-specific delta fields and bounded nesting.
 * @param value - Original row data, which remains unchanged for JSON inspection.
 * @param hiddenRootFields - Additional top-level metadata already displayed in the owning table's columns.
 * @returns A bounded preview omitting type, sequence, top-level time, and singleton field names.
 */
export function inspectorPreview(value: unknown, hiddenRootFields: readonly string[] = []): string {
  return preview(value, 0, hiddenRootFields)
}
