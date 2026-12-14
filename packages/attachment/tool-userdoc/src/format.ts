/** Model-facing formatting and validation for personal-document tools. */

import { createHash } from 'node:crypto'
import { TextRetainer } from '@deepseek-ai/dsh-output-retention'
import type { UserDocRef } from '@deepseek-ai/dsh-userdoc'

/** Maximum root-relative identifier length accepted by the tool layer. */
export const MAX_DOCUMENT_ID_LENGTH = 4096
/** Maximum root-relative directory length accepted by the tool layer. */
export const MAX_DIRECTORY_LENGTH = 4096
/** Maximum query length accepted by the tool layer. */
export const MAX_QUERY_LENGTH = 255
/** Maximum page offset accepted by the tool layer. */
export const MAX_PAGE_OFFSET = 1_000_000

const LIST_CAP_MARKER = 'Listing output was capped. Narrow the query or use a later offset.'

/** A list row rendered for the model without exposing the host path. */
export interface PersonalDocumentRow {
  readonly docId: string
  readonly name: string
  readonly folder: string
  readonly bytes: number
  readonly mediaType: string
  readonly modifiedAt: number
}

/**
 * Validate and normalize an optional document-name query.
 * @param value - model-supplied query text.
 * @returns trimmed query text, or an empty string when omitted.
 */
export function normalizeQuery(value: string | undefined): string {
  if (value === undefined) return ''
  const query = value.trim()
  if (query.length > MAX_QUERY_LENGTH || /[\u0000-\u001f\u007f]/u.test(query)) {
    throw new Error('query must be printable text no longer than 255 characters')
  }
  return query
}

/**
 * Validate and normalize an optional root-relative directory.
 * @param value - model-supplied directory text.
 * @returns normalized root-relative directory, or an empty string for the root.
 */
export function normalizeDirectory(value: string | undefined): string {
  if (value === undefined || value.trim() === '') return ''
  const directory = value.trim()
  if (directory.length > MAX_DIRECTORY_LENGTH || directory.startsWith('/') || directory.includes('\\')) {
    throw new Error('directory must be a root-relative path')
  }
  const parts = directory.split('/')
  if (parts.some(part => part.length === 0 || part === '.' || part === '..' || /[\u0000-\u001f\u007f]/u.test(part))) {
    throw new Error('directory must contain only normal path segments')
  }
  return parts.join('/')
}

/**
 * Validate a model-supplied root-relative document id.
 * @param value - model-supplied document id.
 * @returns normalized document id.
 */
export function normalizeDocumentId(value: string): string {
  const docId = value.trim()
  if (docId.length === 0 || docId.length > MAX_DOCUMENT_ID_LENGTH || docId.startsWith('/') || docId.includes('\\')) {
    throw new Error('doc_id must be a root-relative document id')
  }
  const parts = docId.split('/')
  if (parts.some(part => part.length === 0 || part === '.' || part === '..' || /[\u0000-\u001f\u007f]/u.test(part))) {
    throw new Error('doc_id must contain only normal path segments')
  }
  return parts.join('/')
}

/**
 * Validate a positive model-supplied integer with an optional upper bound.
 * @param value - value supplied by the model.
 * @param name - field name used in the failure message.
 * @param maximum - optional inclusive upper bound.
 * @returns the value, or `undefined` when omitted.
 */
export function positiveInteger(value: number | undefined, name: string, maximum?: number): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value < 1 || maximum !== undefined && value > maximum) {
    throw new Error(maximum === undefined
      ? `${name} must be a positive integer`
      : `${name} must be a positive integer no greater than ${maximum}`)
  }
  return value
}

/**
 * Validate a non-negative model-supplied integer with an optional upper bound.
 * @param value - value supplied by the model.
 * @param name - field name used in the failure message.
 * @param maximum - inclusive upper bound.
 * @returns the value, or zero when omitted.
 */
export function nonNegativeInteger(value: number | undefined, name: string, maximum = MAX_PAGE_OFFSET): number {
  if (value === undefined) return 0
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new Error(`${name} must be a non-negative integer no greater than ${maximum}`)
  }
  return value
}

/**
 * Convert a stored reference to the path-free row exposed to the model.
 * @param ref - stored document reference.
 * @returns metadata safe to include in a model result.
 */
export function rowFor(ref: UserDocRef): PersonalDocumentRow {
  const docId = String(ref.docId)
  const slash = docId.lastIndexOf('/')
  return {
    docId,
    name: ref.name,
    folder: slash < 0 ? '' : docId.slice(0, slash),
    bytes: ref.bytes,
    mediaType: ref.mediaType,
    modifiedAt: ref.modifiedAt,
  }
}

function byteLength(value: string): number {
  return Buffer.byteLength(value)
}

/**
 * Bound a complete model result while preserving UTF-8 boundaries.
 * @param value - complete model-facing text.
 * @param maxBytes - maximum UTF-8 bytes in the returned text.
 * @param marker - recovery marker appended when content is omitted.
 * @returns bounded text with a marker when truncation occurs.
 */
export function boundOutput(value: string, maxBytes: number, marker: string): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('maxBytes must be a positive safe integer')
  if (byteLength(value) <= maxBytes) return value
  const suffix = `\n${marker}`
  const suffixBytes = byteLength(suffix)
  if (suffixBytes >= maxBytes) {
    const retainer = new TextRetainer({ kind: 'tail', maxBytes })
    retainer.push(suffix)
    return retainer.finish().text
  }
  const retainer = new TextRetainer({ kind: 'head', maxBytes: maxBytes - suffixBytes })
  retainer.push(value)
  return `${retainer.finish().text}${suffix}`
}

function formatTime(value: number): string {
  if (!Number.isFinite(value) || Math.abs(value) > 8.64e15) return 'unknown'
  return new Date(value).toISOString()
}

/** Quote model-supplied filter text without allowing punctuation to alter the result layout. */
function quoted(value: string): string {
  return JSON.stringify(value)
}

/**
 * Render one bounded personal-document listing.
 * @param rows - page rows to render.
 * @param total - total rows matching the query.
 * @param offset - zero-based offset of the page.
 * @param query - normalized query text.
 * @param directory - normalized directory text.
 * @param maxBytes - complete output byte cap.
 * @returns model-facing listing text.
 */
export function formatList(
  rows: readonly PersonalDocumentRow[],
  total: number,
  offset: number,
  query: string,
  directory: string,
  maxBytes: number,
): string {
  if (total === 0) {
    const message = query === ''
      ? directory === '' ? 'No personal documents found.' : `No personal documents found under ${quoted(directory)}.`
      : `No personal documents matched ${quoted(query)}.`
    return boundOutput(message, maxBytes, LIST_CAP_MARKER)
  }
  if (offset >= total || rows.length === 0) {
    return boundOutput(
      `No personal documents are available at offset ${String(offset)}; total matching documents: ${String(total)}.`,
      maxBytes,
      LIST_CAP_MARKER,
    )
  }
  const first = offset + 1
  const last = offset + rows.length
  const lines = [`Personal documents (${first}-${last} of ${total}):`]
  for (const [index, row] of rows.entries()) {
    lines.push(
      '',
      `${offset + index + 1}. ${row.name}`,
      `   id: ${row.docId}`,
      `   folder: ${row.folder === '' ? '(root)' : row.folder}`,
      `   size: ${String(row.bytes)} bytes`,
      `   type: ${row.mediaType}`,
      `   modified: ${formatTime(row.modifiedAt)}`,
    )
  }
  if (last < total) {
    lines.push('', `More documents are available. Call userdoc_list with offset=${last}.`)
  }
  return boundOutput(lines.join('\n'), maxBytes, LIST_CAP_MARKER)
}

/** One decoded text window returned by the bounded document reader. */
export interface TextWindow {
  readonly text: string
  readonly truncatedBytes: boolean
}

/** Byte and line of the next unread text, including split lines and split CRLF delimiters. */
export interface ReadPosition {
  readonly byte: number
  readonly line: number
  readonly mode: 'line' | 'partial' | 'cr'
}

function readCursor(ref: UserDocRef, position: ReadPosition): string {
  const prefix = `${position.byte}:${position.line}:${position.mode}`
  const fingerprint = createHash('sha256').update(JSON.stringify([
    ref.docId, ref.bytes, ref.modifiedAt, ref.identity?.incarnationId, ref.identity?.revision, prefix,
  ])).digest('hex').slice(0, 16)
  return `${prefix}:${fingerprint}`
}

/**
 * Resolve a continuation against the selected document and its current metadata.
 * @param ref - complete document reference.
 * @param cursor - continuation copied from a previous read.
 * @returns the exact next byte and one-based line.
 */
export function readPosition(ref: UserDocRef, cursor?: string): ReadPosition {
  if (cursor === undefined) return { byte: 0, line: 1, mode: 'line' }
  const parts = /^([1-9]\d{0,15}):([1-9]\d{0,15}):(line|partial|cr):[0-9a-f]{16}$/u.exec(cursor)
  if (parts !== null) {
    const position = { byte: Number(parts[1]), line: Number(parts[2]), mode: parts[3] as ReadPosition['mode'] }
    if (position.byte < ref.bytes && Number.isSafeInteger(position.line) && cursor === readCursor(ref, position)) return position
  }
  throw new Error('cursor does not match this document version. Start a new read without cursor.')
}

function continuation(ref: UserDocRef, position: ReadPosition, offset: number): string {
  const line = Math.max(position.line, offset)
  const first = line <= MAX_PAGE_OFFSET ? `offset=${line}, ` : ''
  return `\n\nMore content is available. Call userdoc_read with ${first}cursor="${readCursor(ref, position)}".`
}

/**
 * Render one bounded, line-numbered personal-document read.
 * @param ref - document metadata.
 * @param window - decoded bounded text and byte-truncation state.
 * @param offset - one-based first line requested.
 * @param limit - maximum lines requested.
 * @param maxBytes - complete output byte cap.
 * @param start - starting byte and line, including any incomplete preceding delimiter.
 * @returns model-facing read text and the position after the last displayed character.
 */
export function formatRead(
  ref: UserDocRef,
  window: TextWindow,
  offset: number,
  limit: number,
  maxBytes: number,
  start: ReadPosition = readPosition(ref),
): string {
  const header = [
    `Personal document: ${ref.name}`,
    `Document id: ${String(ref.docId)}`,
    `Media type: ${ref.mediaType}`,
    `Bytes: ${String(ref.bytes)}`,
    'Content:',
  ].join('\n')
  const capped = 'Document output was capped. Increase maxOutputBytes to continue.'
  let { byte, line, mode } = start
  let text = window.text
  if (byte === 0 && text.startsWith('\uFEFF')) {
    byte += 3
    text = text.slice(1)
  }
  if (mode === 'cr' && text.startsWith('\n')) {
    byte++
    text = text.slice(1)
  }
  const rows: { start: ReadPosition; label: string; content: string; size: number }[] = []
  let remaining = maxBytes - byteLength(header)
  let more = window.truncatedBytes
  for (const match of text.matchAll(/([^\r\n]*)(\r\n?|\n|$)/gu)) {
    const segment = match[0]
    const [, content = '', end = ''] = match
    if (segment === '') break
    const last = match.index + segment.length === text.length
    const partial = end === '' && window.truncatedBytes
    if (line >= offset && !(mode === 'partial' && content === '')) {
      if (rows.length === limit || (partial && rows.length > 0)) {
        more = true
        break
      }
      const label = `\n${line}${mode === 'partial' ? ' (continued)' : ''}: `
      const size = byteLength(label) + byteLength(content)
      rows.push({ start: { byte, line, mode }, label, content, size })
      remaining -= size
      if (remaining < 0) {
        more = true
        break
      }
    }
    byte += byteLength(segment)
    if (!partial) line++
    mode = partial ? 'partial' : last && window.truncatedBytes && end === '\r' ? 'cr' : 'line'
  }
  const render = () => header + rows.map(row => row.label + row.content).join('')
  if (!more) {
    return rows.length === 0 ? boundOutput(`${header}\n(No lines available at offset ${offset}.)`, maxBytes, capped) : render()
  }
  if (rows.length === 0 && byte === start.byte) {
    return boundOutput('The next UTF-8 character exceeds the byte limit. Increase maxReadBytes to continue.', maxBytes, capped)
  }
  // Rewind complete rows until the output can include the continuation for the first omitted byte.
  let hint = continuation(ref, { byte, line, mode }, offset)
  while (remaining < byteLength(hint)) {
    const row = rows.pop()
    if (row === undefined) break
    remaining += row.size
    if (rows.length > 0) {
      hint = continuation(ref, row.start, offset)
      continue
    }
    // A single long line can exceed the entire rendered page.
    const after = { ...row.start, mode: 'partial' as const, byte: row.start.byte + byteLength(row.content) }
    const room = remaining - byteLength(row.label) - byteLength(continuation(ref, after, offset))
    if (room < 1) return boundOutput(capped, maxBytes, capped)
    const head = new TextRetainer({ kind: 'head', maxBytes: room })
    head.push(row.content)
    const prefix = head.finish().text
    if (prefix === '') return boundOutput(capped, maxBytes, capped)
    const next = { ...after, byte: row.start.byte + byteLength(prefix) }
    return header + row.label + prefix + continuation(ref, next, offset)
  }
  return boundOutput(render() + hint, maxBytes, capped)
}
