/**
 * Connection diagnostics retain cause chains. Configurations that resolve
 * secrets replace every known secret value before text leaves the instance.
 */

/** Local failure whose message contains no expanded configuration or upstream text. */
export class McpLocalError extends Error {}

/** Placeholder written in place of a known secret value. */
const REDACTED = '[redacted]'

/** Decode complete UTF-8 URL escapes while preserving the original text positions. */
function percentDecoded(text: string): { text: string; offsets: number[] } {
  const escapes = /%(?:[0-7][0-9a-f]|[cd][0-9a-f]%[89ab][0-9a-f]|e[0-9a-f](?:%[89ab][0-9a-f]){2}|f[0-4](?:%[89ab][0-9a-f]){3})/giu
  const parts: string[] = []
  const offsets = [0]
  let cursor = 0
  for (const match of text.matchAll(escapes)) {
    let value: string
    try { value = decodeURIComponent(match[0]) }
    catch (_malformedUtf8) { continue }
    const start = match.index
    const end = start + match[0].length
    parts.push(text.slice(cursor, start), value)
    for (; cursor < start; cursor += 1) offsets.push(cursor + 1)
    for (let i = 0; i < value.length; i += 1) offsets.push(end)
    cursor = end
  }
  parts.push(text.slice(cursor))
  for (; cursor < text.length; cursor += 1) offsets.push(cursor + 1)
  return { text: parts.join(''), offsets }
}

/**
 * Replace known secrets in literal or percent-encoded text. Preserve the
 * original spelling of surrounding diagnostics.
 * @param text - diagnostic or upstream text.
 * @param secrets - non-empty secret values known to the instance.
 * @returns the text with each occurrence replaced by `[redacted]`.
 */
export function redactSecrets(text: string, secrets: Iterable<string>): string {
  const values = [...secrets]
  if (values.length === 0) return text
  const matches: { start: number; end: number }[] = []
  const collect = (source: string, offsets?: readonly number[]): void => {
    for (const value of values) {
      let start = source.indexOf(value)
      while (start !== -1) {
        const end = start + value.length
        matches.push({ start: offsets?.[start] ?? start, end: offsets?.[end] ?? end })
        start = source.indexOf(value, end)
      }
    }
  }
  collect(text)
  if (/%[0-9a-f]{2}/iu.test(text)) {
    const decoded = percentDecoded(text)
    if (decoded.text !== text) collect(decoded.text, decoded.offsets)
  }
  if (matches.length === 0) return text
  const parts: string[] = []
  let end = 0
  for (const match of matches.sort((left, right) => left.start - right.start)) {
    if (match.start >= end) {
      parts.push(text.slice(end, match.start), REDACTED)
    }
    end = Math.max(end, match.end)
  }
  parts.push(text.slice(end))
  return parts.join('')
}

/** One readable segment of the chain; generic `Error` names are noise and dropped. */
function segmentOf(value: unknown): string {
  if (!(value instanceof Error)) return String(value)
  const base = value.name === 'Error' || value.message === ''
    ? (value.message === '' ? value.name : value.message)
    : `${value.name}: ${value.message}`
  if (base !== '' && base !== 'Error') return base
  // Some aggregate connect failures carry an empty message but a syscall code.
  const code = (value as { code?: unknown }).code
  return typeof code === 'string' ? code : value.name
}

/**
 * Flatten an error and its `cause` chain into `outer, cause: inner, …`.
 * @param error - the caught value; non-Errors stringify as-is.
 * @returns the joined diagnostic line.
 */
export function describeError(error: unknown): string {
  const seen = new Set<unknown>()
  const segments: string[] = []
  let current: unknown = error
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current)
    // The outer segment keeps its error name (`TypeError: fetch failed`).
    segments.push(segments.length === 0 && current instanceof Error ? String(current) : segmentOf(current))
    current = current instanceof Error ? current.cause : undefined
  }
  const head = segments[0]
  if (head === undefined) return String(error)
  return head + segments.slice(1).map(segment => `, cause: ${segment}`).join('')
}
