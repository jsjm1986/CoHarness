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

// A UTF-16 code unit needs at least one UTF-8 byte in a JSON string.
// Skip full-page serialization when message text alone exhausts the target.
function messageTextLength({ event }: HistoryEntry): number {
  const content = event.type === 'user/message' ? event.data.content
    : event.type === 'assistant/message' || event.type === 'tool/result' ? event.data.message.content : undefined
  if (content === undefined) return 0
  let length = 0
  for (const part of content) if (part.type === 'text') length += part.text.length
  return length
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

function candidate(
  rpcId: RpcId,
  value: HistoryValue,
  entries: readonly HistoryEntry[],
  cutOmitsPrefix: boolean,
  cutSeq?: number,
  oldest = entries[0]?.event.seq,
): ServerResponse {
  // Test each physical cut. The logical page can include a message that the
  // byte target subsequently excludes. Normal tails pay no preview bytes.
  let projections = value.projections
  if (projections?.historyContext !== undefined) {
    const { historyContext, ...baseline } = projections
    if (oldest !== undefined && oldest <= (historyContext.previous?.startSeq ?? historyContext.startSeq)) {
      projections = baseline
    }
  }
  return envelope(rpcId, toWireValue(
    entries,
    value.hasMore || cutOmitsPrefix,
    projections,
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
  let textBudget = targetBytes
  for (let i = 0; i < value.events.length; i++) {
    textBudget -= messageTextLength(value.events[i] as HistoryEntry)
    if (textBudget <= 0) break
  }
  if (textBudget > 0 && utf8JsonBytes(fullBody) <= targetBytes) return fullBody

  const starts = appendGroupStarts(value.events)
  if (starts.length === 0) return fullBody

  // A response cannot fit when the records alone exceed the target. Count
  // each record at most once while moving the cut backward. Commas cost one
  // byte each. The envelope measurement below includes the array brackets.
  const cuts: { seq: number; first: number; bytes: number }[] = []
  let first = value.events.length
  let bytes = 0
  groups: for (let i = starts.length - 1; i >= 0; i--) {
    const seq = starts[i] as number
    if (seq >= (cuts.at(-1)?.seq ?? Infinity)) continue
    while (first > 0) {
      const entry = value.events[first - 1] as HistoryEntry
      if (entry.event.seq < seq) break
      if (messageTextLength(entry) >= targetBytes - bytes) break groups
      bytes += utf8JsonBytes(entry) + (first === value.events.length ? 0 : 1)
      if (bytes > targetBytes) break groups
      first--
    }
    cuts.push({ seq, first, bytes })
  }

  // Removing the previews can shrink a larger suffix. Probe the transition
  // first so both branches of the binary search have a fixed projection size.
  const context = value.projections?.historyContext
  const start = context?.previous?.startSeq ?? context?.startSeq
  let low = 0
  let high = cuts.length - 1
  let probe = start === undefined ? 0 : Math.max(0, cuts.findIndex(cut => cut.seq <= start))
  let best = starts.at(-1) as number
  while (low <= high) {
    const cut = cuts[probe] as (typeof cuts)[number]
    const header = candidate(rpcId, value, [], cut.first > 0, cut.seq, value.events[cut.first]?.event.seq)
    if (cut.bytes + utf8JsonBytes(header) <= targetBytes) {
      best = cut.seq
      low = probe + 1
    } else {
      high = probe - 1
    }
    probe = (low + high) >>> 1
  }
  return candidate(rpcId, value, suffixEntries(value.events, best), omittedPrefix(value.events, best), best)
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
