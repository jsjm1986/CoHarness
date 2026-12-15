/** Text conversions shared by patch simulation and the local editor. */

/** Dominant line ending selected for the next write. */
export type LineEndings = 'LF' | 'CRLF'

/** A matching view and the source formatting to retain across edits. */
export interface EditText {
  /** LF-normalized text without the encoding marker. */
  content: string
  /** Dominant line ending to restore on write. */
  lineEndings: LineEndings
  /** Whether the source starts with a UTF-8 BOM. */
  bom: boolean
}

/**
 * Separate one leading BOM before sampling line endings or matching edits.
 * @param raw - stored UTF-8 text decoded with the BOM preserved.
 * @returns normalized text and its original formatting.
 */
export function splitEditText(raw: string): EditText {
  const bom = raw.startsWith('\uFEFF')
  const text = bom ? raw.slice(1) : raw
  return { content: normalizeLineEndings(text), lineEndings: detectLineEndings(text), bom }
}

/**
 * Format edited text for publication or a simulated reread.
 * @param content - LF-normalized text after editing.
 * @param source - original encoding marker and line-ending style.
 * @returns the text to encode as UTF-8.
 */
export function restoreEditText(content: string, source: EditText): string {
  const text = restoreLineEndings(content, source.lineEndings)
  return source.bom ? '\uFEFF' + text : text
}

/**
 * Infer the write style from the first 4096 characters, preferring LF on ties.
 * @param raw - decoded contents before normalization.
 * @returns the line ending style to restore after editing.
 */
export function detectLineEndings(raw: string): LineEndings {
  const sample = raw.slice(0, 4096)
  const crlfCount = sample.split('\r\n').length - 1
  const lfCount = sample.split('\n').length - 1 - crlfCount
  return crlfCount > lfCount ? 'CRLF' : 'LF'
}

/**
 * Collapse CRLF pairs for hunk matching while retaining lone carriage returns.
 * @param content - decoded text in its stored line-ending style.
 * @returns LF-normalized text.
 */
export function normalizeLineEndings(content: string): string {
  return content.replaceAll('\r\n', '\n')
}

/**
 * Restore the detected style without adding a second carriage return to CRLF.
 * @param content - LF-normalized edited text.
 * @param lineEndings - the original file's style.
 * @returns the text to store.
 */
export function restoreLineEndings(content: string, lineEndings: LineEndings): string {
  return lineEndings === 'LF' ? content : normalizeLineEndings(content).replaceAll('\n', '\r\n')
}
