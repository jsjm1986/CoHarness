/**
 * Fixed physical-record compression for SQLite. Schema-owned functions
 * encode logical events and decode physical rows before persistence consumers
 * observe them.
 * @module @deepseek-ai/dsh-session-persistence-sqlite/compression
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { TextDecoder } from 'node:util'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import type { SessionEvent, SessionSeq, SurfaceEventType, SurfaceOp } from '@deepseek-ai/dsh-session'
import { SessionPersistenceReadError } from '@deepseek-ai/dsh-session-persistence'
import type { EventRow } from './schema.ts'

/** One physical row ready for SQLite parameter binding. */
export interface BoundRecord {
  readonly seq: number
  readonly type: string
  readonly time: number
  readonly data: string | Uint8Array
  readonly sourceEventSeqs: Uint8Array | null
  readonly surfaceOp: string | null
  readonly isPacked: 0 | 1
  readonly ignorable: number | null
}

/** Minimum scalar payload size for attempting zstd compression. */
export const ZSTD_DATA_THRESHOLD_BYTES = 4_096

const MAX_SAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER)
const MAX_ZIGZAG_INTEGER = MAX_SAFE_INTEGER * 2n
const MAX_EVENT_DATA_BYTES = 256 * 1024 * 1024
const MAX_SOURCE_EVENT_REFS = 1_000_000

class SqliteRecordLimitError extends SessionPersistenceReadError {
  constructor(message: string, options?: ErrorOptions) { super('too-large', message, options) }
}
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })
const ZSTD_COMPRESSION_LEVEL = 3
const DELTA_TAG = 0
const RUN_TAG = 1

/** Stable dictionary bytes used by every compressed schema data cell. */
const ZSTD_DICTIONARY = readFileSync(fileURLToPath(new URL('../resources/zstd-dictionary.bin', import.meta.url)))

const DATA_ZSTD_OPTIONS = {
  dictionary: ZSTD_DICTIONARY,
  params: { [constants.ZSTD_c_compressionLevel]: ZSTD_COMPRESSION_LEVEL },
} as const

/**
 * Decode one physical SQLite row into its logical event.
 * @param row - detached SQLite event row.
 * @returns the logical event the row represents.
 */
export function decodeRow(row: EventRow): SessionEvent[] {
  if (row.is_packed !== 0) {
    throw new Error(`malformed ${row.type} storage row: packed rows retired at schema 21`)
  }
  return [decodeScalarRow(row)]
}

/**
 * Convert a session event to SQLite column values.
 * @param event - the logical event to bind.
 * @returns column values for one physical insert.
 */
export function bindRecord(event: SessionEvent): BoundRecord {
  const surface: { sourceEventSeqs?: SessionSeq[]; surfaceOp?: SurfaceOp } = event
  return {
    seq: event.seq,
    type: event.type,
    time: event.time,
    data: encodeData(JSON.stringify(event.data)),
    sourceEventSeqs: surface.sourceEventSeqs === undefined
      ? null
      : encodeSourceEventSeqs(surface.sourceEventSeqs),
    surfaceOp: surface.surfaceOp === undefined ? null : JSON.stringify(surface.surfaceOp),
    isPacked: 0,
    ignorable: event.ignorable === true ? 1 : null,
  }
}

function encodeData(serialized: string): string | Uint8Array {
  const size = Buffer.byteLength(serialized)
  assertDataSize(size)
  if (size < ZSTD_DATA_THRESHOLD_BYTES) return serialized
  const bytes = Buffer.from(serialized)
  const compressed = zstdCompressSync(bytes, DATA_ZSTD_OPTIONS)
  return compressed.length < bytes.length ? compressed : serialized
}

/**
 * Decode a size-limited SQLite event cell for live storage and offline conversion.
 * @param value - JSON text or dictionary-compressed bytes.
 * @returns the decoded JSON text.
 */
export function decodeData(value: string | Uint8Array): string {
  if (typeof value === 'string') {
    assertDataSize(Buffer.byteLength(value))
    return value
  }
  assertDataSize(value.byteLength)
  let decoded: Buffer
  try {
    decoded = zstdDecompressSync(value, {
      dictionary: ZSTD_DICTIONARY,
      maxOutputLength: MAX_EVENT_DATA_BYTES,
    })
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new SqliteRecordLimitError(`SQLite Session event data exceeds ${MAX_EVENT_DATA_BYTES} bytes`, { cause: error })
    }
    throw error
  }
  return UTF8_DECODER.decode(decoded)
}

function assertDataSize(bytes: number): void {
  if (bytes > MAX_EVENT_DATA_BYTES) throw new SqliteRecordLimitError(`SQLite Session event data exceeds ${MAX_EVENT_DATA_BYTES} bytes`)
}

function assertSourceCount(count: number): void {
  if (count > MAX_SOURCE_EVENT_REFS) throw new SqliteRecordLimitError(`SQLite Session event exceeds ${MAX_SOURCE_EVENT_REFS} source references`)
}

function encodeSourceEventSeqs(values: readonly number[]): Uint8Array {
  assertSourceCount(values.length)
  if (values.length === 0) return new Uint8Array()
  const deltas = [DELTA_TAG]
  let previous = 0n
  for (let index = 0; index < values.length; index += 1) {
    const sourceSeq = values[index] as number
    if (!Number.isSafeInteger(sourceSeq) || sourceSeq < 0) {
      throw new TypeError('sourceEventSeqs must contain non-negative safe integers')
    }
    const value = BigInt(sourceSeq)
    const encoded = index === 0
      ? value
      : value >= previous
        ? (value - previous) * 2n
        : ((previous - value) * 2n) - 1n
    appendVarint(deltas, encoded)
    previous = value
  }
  if (!isStrictlyIncreasing(values)) return Uint8Array.from(deltas)
  const runs = [RUN_TAG]
  let start = values[0] as number
  let end = start
  for (let index = 1; index < values.length; index += 1) {
    const value = values[index] as number
    if (value === end + 1) {
      end = value
      continue
    }
    appendVarint(runs, BigInt(start))
    appendVarint(runs, BigInt(end - start + 1))
    start = value
    end = value
  }
  appendVarint(runs, BigInt(start))
  appendVarint(runs, BigInt(end - start + 1))
  return Uint8Array.from(runs.length < deltas.length ? runs : deltas)
}

function isStrictlyIncreasing(values: readonly number[]): boolean {
  return values.every((value, index) => index === 0 || value > (values[index - 1] as number))
}

function appendVarint(bytes: number[], value: bigint): void {
  let remaining = value
  while (remaining >= 0x80n) {
    bytes.push(Number(remaining & 0x7fn) | 0x80)
    remaining >>= 7n
  }
  bytes.push(Number(remaining))
}

function decodeSourceEventSeqs(bytes: Uint8Array, maxEntries: number): number[] {
  if (bytes.length === 0) return []
  if (bytes.length === 1) return decodeDeltaVarints(bytes, 0)
  switch (bytes[0]) {
    case DELTA_TAG: return decodeDeltaVarints(bytes, 1)
    case RUN_TAG: return decodeRunVarints(bytes, 1, maxEntries)
    // A pre-schema-20 row used an untagged delta stream. Accept it for
    // forensic fixtures; newly written rows always carry a tag.
    default: return decodeDeltaVarints(bytes, 0)
  }
}

function decodeDeltaVarints(bytes: Uint8Array, startOffset: number): number[] {
  const values: number[] = []
  let previous = 0n
  let offset = startOffset
  while (offset < bytes.length) {
    assertSourceCount(values.length + 1)
    const first = values.length === 0
    const decoded = readVarint(bytes, offset, first ? MAX_SAFE_INTEGER : MAX_ZIGZAG_INTEGER)
    offset = decoded.offset
    const delta = first
      ? decoded.value
      : (decoded.value & 1n) === 0n
        ? decoded.value / 2n
        : -((decoded.value + 1n) / 2n)
    const value = first ? delta : previous + delta
    if (value < 0n || value > MAX_SAFE_INTEGER) {
      throw new Error('malformed source_event_seqs storage value: decoded seq is out of range')
    }
    values.push(Number(value))
    previous = value
  }
  return values
}

function decodeRunVarints(bytes: Uint8Array, startOffset: number, maxEntries: number): number[] {
  const values: number[] = []
  let offset = startOffset
  let previousEnd = -1
  while (offset < bytes.length) {
    const start = readVarint(bytes, offset, MAX_SAFE_INTEGER)
    const count = readVarint(bytes, start.offset, MAX_SAFE_INTEGER)
    offset = count.offset
    const first = Number(start.value)
    const length = Number(count.value)
    if (length < 1 || first <= previousEnd || !Number.isSafeInteger(first + length - 1)) {
      throw new Error('malformed source_event_seqs storage value: invalid ascending range')
    }
    assertSourceCount(values.length + length)
    if (length > maxEntries - values.length) {
      throw new Error('malformed source_event_seqs storage value: run exceeds its event sequence')
    }
    for (let index = 0; index < length; index += 1) values.push(first + index)
    previousEnd = first + length - 1
  }
  return values
}

function readVarint(
  bytes: Uint8Array,
  offset: number,
  limit: bigint,
): { readonly value: bigint; readonly offset: number } {
  let value = 0n
  let shift = 0n
  while (offset < bytes.length) {
    const byte = bytes[offset] as number
    offset += 1
    value |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) {
      if (shift > 0n && (byte & 0x7f) === 0) {
        throw new Error('malformed source_event_seqs storage value: non-canonical varint')
      }
      if (value > limit) {
        throw new Error('malformed source_event_seqs storage value: varint is out of range')
      }
      return { value, offset }
    }
    shift += 7n
    if (shift > 56n) {
      throw new Error('malformed source_event_seqs storage value: varint is out of range')
    }
  }
  throw new Error('malformed source_event_seqs storage value: truncated varint')
}

function decodeScalarRow(row: EventRow): SessionEvent {
  const sourceEventSeqs = row.source_event_seqs === null
    ? undefined
    : decodeSourceEventSeqs(row.source_event_seqs, row.seq)
  if (sourceEventSeqs !== undefined && sourceEventSeqs.some(seq => seq > row.seq)) {
    throw new Error('malformed source_event_seqs storage value: decoded seq is out of range')
  }
  const surfaceFields = {
    ...sourceEventSeqs === undefined
      ? {}
      : { sourceEventSeqs },
    ...row.surface_op === null
      ? {}
      : { surfaceOp: JSON.parse(row.surface_op) as SessionEvent<SurfaceEventType>['surfaceOp'] },
  }
  return {
    type: row.type as SessionEvent['type'],
    seq: row.seq,
    time: row.time,
    data: JSON.parse(decodeData(row.data)) as SessionEvent['data'],
    ...surfaceFields,
    ...row.ignorable === 1 ? { ignorable: true as const } : {},
  } as SessionEvent
}

/**
 * Validate and flatten physical rows into their logical prefix. A malformed
 * row or logical gap is committed corruption when a later valid turn end
 * exists; otherwise it starts a removable physical tail.
 * @param rows - physical rows ordered by their first logical sequence.
 * @param base - logical sequence expected from the first selected row.
 * @returns the contiguous logical prefix and optional physical deletion base.
 */
export function scanRows(
  rows: readonly EventRow[],
  base = 0,
): { preserved: SessionEvent[]; tornFrom?: number } {
  let lastTurnEndRow = -1
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const physical = rows[index] as EventRow
    if (physical.type !== 'turn/end') continue
    try {
      decodeRow(physical)
      lastTurnEndRow = index
      break
    } catch (error: unknown) {
      if (error instanceof SqliteRecordLimitError) throw error
      // A malformed row cannot prove that an earlier physical prefix committed.
    }
  }

  const preserved: SessionEvent[] = []
  let expected = base
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const physical = rows[rowIndex] as EventRow
    let logicalEvents: SessionEvent[] | undefined
    try {
      logicalEvents = decodeRow(physical)
    } catch (error: unknown) {
      if (error instanceof SqliteRecordLimitError) throw error
      // The committed-prefix rule below owns whether this invalid row is fatal or repairable.
    }
    if (logicalEvents === undefined) {
      if (rowIndex <= lastTurnEndRow) {
        throw new Error(`corrupt session log: invalid committed physical row at seq ${physical.seq}`)
      }
      return { preserved, tornFrom: physical.seq }
    }
    let contiguous = true
    for (const event of logicalEvents) {
      if (event.seq !== expected) {
        contiguous = false
        break
      }
      expected += 1
    }
    if (!contiguous) {
      if (rowIndex <= lastTurnEndRow) {
        throw new Error(`corrupt session log: invalid committed physical row at seq ${physical.seq}`)
      }
      return { preserved, tornFrom: physical.seq }
    }
    preserved.push(...logicalEvents)
  }
  return { preserved }
}
