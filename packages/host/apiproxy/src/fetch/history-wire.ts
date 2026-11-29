/**
 * Fetch-carrier physical codec for `session.history` / `subagent.history`
 * success values. Logical `{ events, hasMore, projections? }` pages cross as
 * `{ records, hasMore, projections? }` of ordinary `{ event, view? }`
 * entries; the client schema validates records back to `events`. Page
 * reduction measures the complete `server-response` UTF-8 JSON and cuts only
 * at append-origin `user/message` / `assistant/message` group starts.
 * Persistence is unchanged.
 *
 * @module @deepseek-ai/dsh-host-apiproxy/fetch/history-wire
 */

import { z } from 'zod'
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session/surface'
import type { RpcId, ServerResponse } from '../api/rpc.ts'
import type { ResponseValue } from '../api/rpc-map.ts'
import type { Wire } from '../api/rpc.schema.ts'
import type { HistoryEntry, HistoryOmittedSpan, SessionProjectionsBlock } from '../api/sessions.ts'
import { historyEntrySchema, historyOmittedSpanSchema, sessionProjectionsBlockSchema, sessionSummarySchema } from '../api/sessions.schema.ts'
import { appendOriginGroupStart, clipOmittedSpans } from './history-detail.ts'

type HistoryValue = ResponseValue<'session.history'>

interface HistoryWireValue {
  executionRestriction?: 'recovery-read-only'
  restoredSelection?: HistoryValue['restoredSelection']
  records: HistoryEntry[]
  hasMore: boolean
  projections?: SessionProjectionsBlock
  omittedSpans?: readonly HistoryOmittedSpan[]
}

const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

/**
 * Default uncompressed UTF-8 JSON size for one complete history
 * `server-response`, including the RPC envelope, records, views, and
 * projections. A latency target, not a truncation limit: an indivisible
 * suffix is returned even when it exceeds this value.
 */
export const DEFAULT_HISTORY_PAGE_TARGET_BYTES = 128 * 1024

function utf8JsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function appendGroupStarts(entries: readonly HistoryEntry[]): number[] {
  const starts: number[] = []
  for (const [index, { event }] of entries.entries()) {
    if (!MESSAGE_TYPES.has(event.type) || !isAppendSurfaceEvent(event)) continue
    starts.push(appendOriginGroupStart(entries, index))
  }
  return starts
}

function toWireValue(
  entries: readonly HistoryEntry[],
  hasMore: boolean,
  projections: SessionProjectionsBlock | undefined,
  omittedSpans: readonly HistoryOmittedSpan[] | undefined,
  executionRestriction: HistoryValue['executionRestriction'],
  restoredSelection: HistoryValue['restoredSelection'],
): HistoryWireValue {
  return {
    records: [...entries],
    ...executionRestriction === undefined ? {} : { executionRestriction },
    ...restoredSelection === undefined ? {} : { restoredSelection },
    hasMore,
    ...projections === undefined ? {} : { projections },
    ...omittedSpans === undefined || omittedSpans.length === 0 ? {} : { omittedSpans },
  }
}

function envelope(rpcId: RpcId, wireValue: HistoryWireValue): ServerResponse {
  return {
    type: 'server-response',
    rpcId,
    result: { ok: true, value: wireValue },
  }
}

function suffixEntries(entries: readonly HistoryEntry[], cutSeq: number): HistoryEntry[] {
  return entries.filter(entry => entry.event.seq >= cutSeq)
}

function omittedPrefix(entries: readonly HistoryEntry[], cutSeq: number): boolean {
  return entries.some(entry => entry.event.seq < cutSeq)
}

/** Maximum suffix candidates inspected for one physical history response. */
const MAX_SUFFIX_CANDIDATES = 512

function candidate(
  rpcId: RpcId,
  value: HistoryValue,
  entries: readonly HistoryEntry[],
  cutOmitsPrefix: boolean,
  cutSeq?: number,
): ServerResponse {
  return envelope(rpcId, toWireValue(
    entries,
    value.hasMore || cutOmitsPrefix,
    value.projections,
    cutSeq === undefined ? value.omittedSpans : clipOmittedSpans(value.omittedSpans, cutSeq),
    value.executionRestriction,
    value.restoredSelection,
  ))
}

/**
 * Pack a logical history page into a complete `server-response` and, when the
 * UTF-8 JSON exceeds `targetBytes`, replace it with the largest append-origin
 * message-group suffix that fits. The newest group (plus any in-flight tail
 * sharing its seq range) is always returned; a page with no append-origin
 * message stays whole. Starts are accumulated as a running minimum so
 * non-monotonic `sourceEventSeqs` cannot drop a newer message's cited prefix.
 *
 * @param rpcId - echoed request id on the envelope.
 * @param value - logical history page (`events`, `hasMore`, optional
 *   `projections` and `omittedSpans`). Byte-target suffix cuts clip
 *   `omittedSpans` to seqs inside the returned suffix.
 * @param targetBytes - complete-envelope UTF-8 JSON latency target.
 * @returns the packed success envelope; `hasMore` is true when this encoder
 *   dropped a logical prefix or the input page already had `hasMore`.
 */
export function encodeHistoryServerResponse(
  rpcId: RpcId,
  value: HistoryValue,
  targetBytes: number,
): ServerResponse {
  if (!Number.isSafeInteger(targetBytes) || targetBytes < 1) {
    throw new RangeError('history response target must be a positive safe integer')
  }
  const fullBody = candidate(rpcId, value, value.events, false)
  if (utf8JsonBytes(fullBody) <= targetBytes) return fullBody

  const starts = appendGroupStarts(value.events)
  if (starts.length === 0) return fullBody

  // Collect up to MAX_SUFFIX_CANDIDATES strictly decreasing cut seqs backwards.
  // Because each suffix is a strict superset of the prior one, serialized UTF-8
  // byte length is monotonically non-decreasing across `cutSeqs`, allowing
  // O(log K) binary search instead of O(K^2) linear serialization.
  const cutSeqs: number[] = []
  let runningCut = Number.POSITIVE_INFINITY
  for (let index = starts.length - 1; index >= 0 && cutSeqs.length < MAX_SUFFIX_CANDIDATES; index -= 1) {
    const nextCut = Math.min(runningCut, starts[index] as number)
    if (nextCut === runningCut) continue
    runningCut = nextCut
    cutSeqs.push(nextCut)
  }

  const buildAt = (cutSeq: number): ServerResponse => candidate(
    rpcId,
    value,
    suffixEntries(value.events, cutSeq),
    omittedPrefix(value.events, cutSeq),
    cutSeq,
  )

  // The newest group is indivisible and always returned even when over target.
  const indivisible = buildAt(cutSeqs[0] as number)
  if (utf8JsonBytes(indivisible) > targetBytes) return indivisible

  let bestBody = indivisible
  let low = 1
  let high = cutSeqs.length - 1
  while (low <= high) {
    const mid = (low + high) >>> 1
    const body = buildAt(cutSeqs[mid] as number)
    if (utf8JsonBytes(body) <= targetBytes) {
      bestBody = body
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return bestBody
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Expand one physical record: exactly `{ event }` or `{ event, view }`. Any
 * other key set fails before parsing so unknown fields cannot drop silently.
 */
function expandWireRecord(record: unknown): Wire<HistoryEntry> {
  if (!isRecordObject(record)) throw new Error('history wire record must be an object')
  const keys = Object.keys(record)
  const ordinary = Object.hasOwn(record, 'event')
    && keys.every(key => key === 'event' || key === 'view')
  if (!ordinary) throw new Error('history wire record must be exactly { event, view? }')
  return historyEntrySchema.parse(record)
}

/**
 * Client-side history success schema: physical `records` expand to logical
 * `events`. Each record is exactly `{ event, view? }`; extra keys fail parse
 * before any events are produced.
 */
export const historyWireValueSchema: z.ZodType<Wire<HistoryValue>> = z.object({
  executionRestriction: z.literal('recovery-read-only').optional(),
  restoredSelection: sessionSummarySchema.optional(),
  records: z.array(z.unknown()),
  hasMore: z.boolean(),
  projections: sessionProjectionsBlockSchema.optional(),
  omittedSpans: z.array(historyOmittedSpanSchema).optional(),
}).transform(value => ({
  ...value.executionRestriction === undefined ? {} : { executionRestriction: value.executionRestriction },
  ...value.restoredSelection === undefined ? {} : { restoredSelection: value.restoredSelection },
  events: value.records.map(expandWireRecord),
  hasMore: value.hasMore,
  ...value.projections === undefined ? {} : { projections: value.projections },
  ...value.omittedSpans === undefined || value.omittedSpans.length === 0
    ? {}
    : { omittedSpans: value.omittedSpans },
}))
