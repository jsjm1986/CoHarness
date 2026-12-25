/**
 * Physical history-record codec: ordinary `{ event, view? }` records,
 * complete-envelope UTF-8 byte targeting at append-origin message boundaries,
 * and lossless expansion.
 */

import { describe, expect, it } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { ToolCallId, MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { RpcId } from '../src/api/rpc.ts'
import type { Wire } from '../src/api/rpc.schema.ts'
import type { HistoryEntry, SessionProjectionsBlock } from '../src/api/sessions.ts'
import type { ToolEventView } from '../src/api/events.ts'
import type { ResponseValue } from '../src/api/rpc-map.ts'
import {
  DEFAULT_HISTORY_PAGE_TARGET_BYTES,
  encodeHistoryServerResponse,
  historyWireValueSchema,
} from '../src/fetch/history-wire.ts'

type HistoryValue = ResponseValue<'session.history'>

const RPC = RpcId('r1')

function utf8Bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

function messageId(seq: number): ReturnType<typeof MessageId> {
  return MessageId(`00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`)
}

function userEntry(seq: number, time: number, text: string): HistoryEntry {
  return {
    event: {
      type: 'user/message',
      seq: SessionSeq(seq),
      time,
      data: {
        id: messageId(seq),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      },
      surfaceOp: 'append',
    },
  }
}

function assistantEntry(
  seq: number,
  time: number,
  text: string,
  usage?: { inputTokens: number; outputTokens: number },
  turn = 1,
): HistoryEntry {
  return {
    event: {
      type: 'assistant/message',
      seq: SessionSeq(seq),
      time,
      data: {
        stream: [],
        turn,
        step: 1,
        message: {
          id: messageId(seq),
          role: 'assistant',
          content: [{ type: 'text', text }],
          source: { kind: 'model', provider: 'p', model: 'm' },
        },
        ...usage === undefined ? {} : { usage },
      },
      surfaceOp: 'append',
    },
  }
}

function retryEntry(seq: number, time: number): HistoryEntry {
  return {
    event: {
      type: 'llm/retry',
      seq: SessionSeq(seq),
      time,
      data: {
        retryId: 'retry-1',
        turn: 1,
        step: 1,
        provider: 'p',
        mode: 'normal',
        policyKey: 'default',
        retry: 1,
        maxRetries: 3,
        delayMs: 10,
        failure: { message: 'timeout', code: 'timeout' },
      },
    } as SessionEvent,
  }
}

function summaryEntry(seq: number, time: number, text: string, shadowedSeqs: number[]): HistoryEntry {
  return {
    event: {
      type: 'compaction/summary',
      seq: SessionSeq(seq),
      time,
      data: {
        compactionId: 'compact-1',
        summary: [{ type: 'text', text }],
        shadowedRange: { start: shadowedSeqs[0] ?? seq, end: shadowedSeqs.at(-1) ?? seq },
        shadowedSeqs,
        shadowedTokenCount: 4,
        provider: 'p',
        model: 'm',
      },
    } as SessionEvent,
  }
}

function requireEvents(decoded: Wire<HistoryValue>): HistoryEntry[] {
  if (decoded.events === undefined) throw new Error('decoded history omitted events')
  return decoded.events as HistoryEntry[]
}

function attemptEntries(seq0: number, time0: number, texts: readonly string[]): HistoryEntry[] {
  return texts.map((text, k) => ({
    event: {
      type: 'assistant/attempt',
      seq: SessionSeq(seq0 + k),
      time: time0 + 10 * k,
      data: {
        turn: 1,
        step: 1,
        stream: [{ type: 'chunk', time: time0 + 10 * k, chunk: { type: 'text-delta', index: 0, text } }],
      },
    } satisfies SessionEvent,
  }))
}

function roundTrip(value: HistoryValue, targetBytes: number) {
  const encoded = encodeHistoryServerResponse(RPC, value, targetBytes)
  expect(encoded.type).toBe('server-response')
  expect(encoded.rpcId).toBe(RPC)
  expect(encoded.result.ok).toBe(true)
  if (!encoded.result.ok) throw new Error('unreachable')
  const wire = JSON.parse(JSON.stringify(encoded.result.value)) as unknown
  expect(wire).not.toHaveProperty('events')
  expect(wire).toHaveProperty('records')
  const decoded = historyWireValueSchema.parse(encoded.result.ok ? encoded.result.value : undefined)
  const decodedFromJson = historyWireValueSchema.parse(wire)
  expect(decodedFromJson).toStrictEqual(decoded)
  return { encoded, decoded, wire }
}

function conversation(): HistoryValue {
  const unicodeTexts = ['你', '好', '🙂', '世界'] as const
  const toolView: ToolEventView = { for: 'call', view: { card: 'terminal', title: 'ls' } }
  const projections: SessionProjectionsBlock = {
    asOfSeq: 17,
    serverNow: 67_000,
    values: { sessionListMetadata: { blank: false, visibleContentSeq: 6, lastPromptAt: 1000 } },
  }
  const events: HistoryEntry[] = [
    { event: { type: 'turn/start', seq: SessionSeq(0), time: 1000, data: { turn: 1 } } },
    userEntry(1, 1010, 'first prompt'),
    ...attemptEntries(2, 1020, unicodeTexts),
    assistantEntry(6, 1060, '你好🙂世界', { inputTokens: 8, outputTokens: 4 }),
    {
      event: {
        type: 'tool/call',
        seq: SessionSeq(7),
        time: 1070,
        data: { turn: 1, step: 1, callId: ToolCallId('c-term'), name: 'term', arguments: '{"cmd":"ls"}' },
      },
      view: toolView,
    },
    retryEntry(8, 1080),
    summaryEntry(9, 1090, 'summary', [1, 6]),
    {
      event: {
        type: 'user/message',
        seq: SessionSeq(10),
        time: 1100,
        data: {
          id: messageId(10),
          role: 'user',
          content: [{ type: 'text', text: '<context_checkpoint>summary</context_checkpoint>' }],
          source: { kind: 'compact-checkpoint', compactionId: 'compact-1' as never },
        },
        surfaceOp: { op: 'replace', startSeq: SessionSeq(1), endSeq: SessionSeq(6) },
        sourceEventSeqs: [SessionSeq(1), SessionSeq(6), SessionSeq(9)],
      },
    },
    userEntry(11, 1110, 'second prompt'),
    assistantEntry(12, 1120, 'second reply'),
    userEntry(13, 1130, 'third prompt'),
    {
      event: {
        type: 'turn/end',
        seq: SessionSeq(14),
        time: 1140,
        data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
      },
    },
    ...attemptEntries(15, 1150, ['in', '-', 'flight']),
  ]
  return { events, hasMore: false, projections }
}

describe('history wire codec', () => {
  it('preserves recovery read-only state through JSON and rejects unknown restrictions', () => {
    const value = { ...conversation(), executionRestriction: 'recovery-read-only' as const }
    const { decoded, wire } = roundTrip(value, DEFAULT_HISTORY_PAGE_TARGET_BYTES)
    expect(decoded.executionRestriction).toBe('recovery-read-only')
    expect(historyWireValueSchema.safeParse({ ...wire as object, executionRestriction: 'allow' }).success).toBe(false)
    expect(roundTrip(conversation(), DEFAULT_HISTORY_PAGE_TARGET_BYTES).decoded).not.toHaveProperty('executionRestriction')
  })

  it('includes the context on physical cuts and rejects misplaced or oversized excerpts', () => {
    const historyContext = { turn: 2, startSeq: 0, prompt: { seq: 1, text: 'question' } }
    const value: HistoryValue = {
      events: [
        { event: { type: 'turn/start', seq: SessionSeq(0), time: 1000, data: { turn: 2 } } },
        userEntry(1, 1001, 'question'), userEntry(2, 1002, 'newest'),
      ],
      projections: { asOfSeq: 2, values: {}, historyContext },
      hasMore: false,
    }
    const complete = roundTrip(value, DEFAULT_HISTORY_PAGE_TARGET_BYTES)
    expect(complete.decoded.projections).not.toHaveProperty('historyContext')
    const clipped = roundTrip(value, 1)
    expect(clipped.decoded.projections?.historyContext).toEqual(historyContext)
    expect(requireEvents(clipped.decoded)).toEqual(value.events.slice(-1))
    for (const invalid of [
      { prompt: { seq: 0, text: 'stale' } },
      { prompt: { seq: 1, text: '🧰'.repeat(241) } },
      { previous: { turn: 1, startSeq: 0, endSeq: 1 } },
      { startSeq: 5, previous: { turn: 1, startSeq: 0, endSeq: 4, response: { seq: 5, text: 'misplaced' } } },
    ]) {
      const projections = { asOfSeq: 9, values: {}, historyContext: { ...historyContext, ...invalid } }
      expect(historyWireValueSchema.safeParse({ records: [], hasMore: true, projections }).success).toBe(false)
    }
  })

  it('skips JSON measurement of a discarded tool result when its text alone exceeds the budget', () => {
    let reads = 0
    const oversized: HistoryEntry = {
      event: {
        type: 'tool/result', seq: SessionSeq(0), time: 1000, surfaceOp: 'append',
        data: {
          turn: 1, step: 1,
          message: createToolResultMessage({
            callId: ToolCallId('large'), content: [{ type: 'text', text: 'z'.repeat(1024 * 1024) }], isError: false,
          }),
        },
      },
      get view(): ToolEventView {
        reads++
        return { for: 'result', view: { card: 'generic' } }
      },
    }
    const newest = userEntry(1, 1001, 'newest')
    const { decoded } = roundTrip({ events: [oversized, newest], hasMore: false }, DEFAULT_HISTORY_PAGE_TARGET_BYTES)
    expect(requireEvents(decoded)).toEqual([newest])
    expect(reads).toBe(0)
  })

  it('finds the largest complete suffix even when it is smaller without the previews', () => {
    const question = '问'.repeat(240)
    const answer = '答'.repeat(240)
    const current = '新'.repeat(240)
    const start = (seq: number, turn: number): HistoryEntry =>
      ({ event: { type: 'turn/start', seq: SessionSeq(seq), time: 1000 + seq, data: { turn } } })
    const end = (seq: number, turn: number): HistoryEntry => ({
      event: { type: 'turn/end', seq: SessionSeq(seq), time: 1000 + seq, data: { turn, reason: { kind: 'completed' } } },
    })
    const value: HistoryValue = {
      events: [
        start(0, 1), userEntry(1, 1001, 'earlier'.repeat(1_000)), assistantEntry(2, 1002, 'done'), end(3, 1),
        start(4, 2), userEntry(5, 1005, question), assistantEntry(6, 1006, answer, undefined, 2), end(7, 2),
        start(8, 3), userEntry(9, 1009, current), assistantEntry(10, 1010, 'tool'.repeat(30_000), undefined, 3),
      ],
      projections: { asOfSeq: 10, values: {}, historyContext: {
        turn: 3, startSeq: 8, prompt: { seq: 9, text: current },
        previous: { turn: 2, startSeq: 4, endSeq: 7, prompt: { seq: 5, text: question }, response: { seq: 6, text: answer } },
      } },
      hasMore: false,
    }
    const candidates = [0, 1, 2, 5, 6, 9, 10].map((from) => {
      const suffix = { ...value, events: value.events.slice(from), hasMore: from > 0 }
      return { from, bytes: utf8Bytes(encodeHistoryServerResponse(RPC, suffix, Number.MAX_SAFE_INTEGER)) }
    })
    for (const { bytes } of candidates) {
      for (const limit of [bytes - 1, bytes]) {
        const first = candidates.find(item => item.bytes <= limit)?.from ?? 10
        const { decoded } = roundTrip(value, limit)
        expect(decoded.events?.[0]?.event?.seq).toBe(first)
        expect(decoded.projections?.historyContext).toEqual(first > 4 ? value.projections?.historyContext : undefined)
      }
    }
  })

  it('exposes the 128 KiB default complete-response target', () => {
    expect(DEFAULT_HISTORY_PAGE_TARGET_BYTES).toBe(128 * 1024)
  })

  it('round-trips logical events, views, projections, usage, retry, compaction, and the in-flight tail', () => {
    const value = conversation()
    const { encoded, decoded, wire } = roundTrip(value, DEFAULT_HISTORY_PAGE_TARGET_BYTES)
    expect(decoded.events).toStrictEqual(value.events)
    expect(decoded.projections).toStrictEqual(value.projections)
    const lastSeq = decoded.events?.at(-1)?.event?.seq
    expect(lastSeq).toBe(17)
    expect(decoded.projections?.asOfSeq).toBe(lastSeq)
    expect(decoded.hasMore).toBe(false)
    expect(decoded.omittedSpans).toBeUndefined()
    const records = (wire as { records: Array<{ event?: SessionEvent }> }).records
    expect(records.length).toBe(value.events.length)
    expect(records.every(record => record.event !== undefined)).toBe(true)
    expect(utf8Bytes(encoded)).toBe(new TextEncoder().encode(JSON.stringify(encoded)).byteLength)
  })

  it('keeps the larger page at an exact UTF-8 byte fit and selects the next complete-message suffix one byte below', () => {
    const value: HistoryValue = {
      events: [
        userEntry(0, 1000, 'alpha'),
        assistantEntry(1, 1010, 'one'),
        userEntry(2, 1020, 'beta'),
        assistantEntry(3, 1030, 'two'),
        userEntry(4, 1040, 'gamma'),
        assistantEntry(5, 1050, 'three'),
      ],
      hasMore: false,
    }
    const full = encodeHistoryServerResponse(RPC, value, DEFAULT_HISTORY_PAGE_TARGET_BYTES)
    const fullBytes = utf8Bytes(full)
    const exact = encodeHistoryServerResponse(RPC, value, fullBytes)
    expect(utf8Bytes(exact)).toBe(fullBytes)
    const exactDecoded = requireEvents(historyWireValueSchema.parse(exact.result.ok ? exact.result.value : undefined))
    expect(exactDecoded).toStrictEqual(value.events)

    const reduced = encodeHistoryServerResponse(RPC, value, fullBytes - 1)
    const reducedDecoded = historyWireValueSchema.parse(reduced.result.ok ? reduced.result.value : undefined)
    const reducedEvents = requireEvents(reducedDecoded)
    expect(utf8Bytes(reduced)).toBeLessThanOrEqual(fullBytes - 1)
    expect(reducedEvents.length).toBeLessThan(value.events.length)
    expect(reducedEvents).toStrictEqual(
      value.events.filter(entry => entry.event.seq >= reducedEvents[0]!.event.seq),
    )
    expect(reducedDecoded.hasMore).toBe(true)
    expect(reducedDecoded.projections).toStrictEqual(value.projections)
    expect(reducedEvents.some(entry => entry.event.type === 'user/message' || entry.event.type === 'assistant/message')).toBe(true)
  })

  it('returns an oversized single append-origin group whole with hasMore true', () => {
    const texts = Array.from({ length: 8 }, (_, i) => `token-${i}-${'你'.repeat(20)}`)
    const value: HistoryValue = {
      events: [
        userEntry(0, 1000, 'older'),
        ...attemptEntries(1, 1010, texts),
        assistantEntry(9, 1100, texts.join('')),
      ],
      hasMore: false,
    }
    const { decoded } = roundTrip(value, 1)
    expect(decoded.events).toStrictEqual(value.events.filter(entry => entry.event.seq >= 1))
    expect(decoded.hasMore).toBe(true)
  })

  it('leaves an event-only page whole', () => {
    const value: HistoryValue = {
      events: [
        { event: { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } } },
        retryEntry(1, 2),
        {
          event: {
            type: 'turn/end',
            seq: SessionSeq(2),
            time: 3,
            data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
          },
        },
      ],
      hasMore: false,
    }
    const { decoded, encoded } = roundTrip(value, 1)
    expect(decoded.events).toStrictEqual(value.events)
    expect(decoded.hasMore).toBe(false)
    expect(utf8Bytes(encoded)).toBeGreaterThan(1)
  })

  it('rejects malformed records before expanding events', () => {
    expect(() => historyWireValueSchema.parse({
      records: [{ chunks: { type: 'text-chunks' } }],
      hasMore: false,
    })).toThrow(/history wire record must be exactly \{ event, view\? \}/)
    expect(() => historyWireValueSchema.parse({
      records: [null],
      hasMore: false,
    })).toThrow(/history wire record must be an object/)
  })

  it('prefers the larger complete-message suffix when several suffixes fit', () => {
    const value: HistoryValue = {
      events: [
        userEntry(0, 1000, 'alpha'),
        assistantEntry(1, 1010, 'one'),
        userEntry(2, 1020, 'beta'),
        assistantEntry(3, 1030, 'two'),
        userEntry(4, 1040, 'gamma'),
        assistantEntry(5, 1050, 'three'),
      ],
      hasMore: false,
    }
    const twoGroup = encodeHistoryServerResponse(RPC, {
      events: value.events.filter(entry => entry.event.seq >= 2),
      hasMore: true,
    }, DEFAULT_HISTORY_PAGE_TARGET_BYTES)
    const picked = encodeHistoryServerResponse(RPC, value, utf8Bytes(twoGroup))
    const events = requireEvents(historyWireValueSchema.parse(picked.result.ok ? picked.result.value : undefined))
    expect(events.map(entry => entry.event.seq)).toEqual([2, 3, 4, 5])
  })

  it('keeps a complete suffix when append group starts are non-monotonic', () => {
    const value: HistoryValue = {
      events: [
        { event: { type: 'turn/start', seq: SessionSeq(0), time: 1000, data: { turn: 1 } } },
        summaryEntry(1, 1010, '你'.repeat(400), [1]),
        userEntry(2, 1020, 'first'),
        userEntry(5, 1050, 'second'),
        {
          event: {
            type: 'assistant/message',
            seq: SessionSeq(6),
            time: 1060,
            data: {
              stream: [],
              turn: 1,
              step: 1,
              message: {
                id: messageId(6),
                role: 'assistant',
                content: [{ type: 'text', text: 'cites seq 1' }],
                source: { kind: 'model', provider: 'p', model: 'm' },
              },
            },
            surfaceOp: 'append',
            sourceEventSeqs: [SessionSeq(1)],
          } as unknown as SessionEvent,
        },
      ],
      hasMore: false,
    }
    expect(value.events.filter(entry => entry.event.type === 'user/message' || entry.event.type === 'assistant/message')
      .map((entry) => {
        const sources = entry.event.sourceEventSeqs
        return sources !== undefined && sources.length > 0 ? Math.min(entry.event.seq, ...sources) : entry.event.seq
      })).toStrictEqual([2, 5, 1])

    const severed = {
      events: value.events.filter(entry => entry.event.seq >= 5),
      hasMore: true,
    }
    const severedBytes = utf8Bytes(encodeHistoryServerResponse(RPC, severed, DEFAULT_HISTORY_PAGE_TARGET_BYTES))
    const { decoded } = roundTrip(value, severedBytes)
    const events = requireEvents(decoded)
    expect(events.some(entry => entry.event.seq === 1)).toBe(true)
    expect(events.some(entry => entry.event.seq === 6)).toBe(true)
    expect(events).toStrictEqual(value.events.filter(entry => entry.event.seq >= events[0]!.event.seq))
    expect(events[0]!.event.seq).toBe(1)
    expect(decoded.hasMore).toBe(true)
    const exact = utf8Bytes(encodeHistoryServerResponse(RPC, { events, hasMore: true }, DEFAULT_HISTORY_PAGE_TARGET_BYTES))
    expect(roundTrip(value, exact).decoded).toEqual(decoded)
  })

  it('rejects records that carry keys beside event or view', () => {
    const view = { for: 'call' as const, view: { card: 'generic', title: 'x' } }
    expect(() => historyWireValueSchema.parse({
      records: [{ event: userEntry(9, 1, 'extra').event, chunks: { type: 'text-chunks' } }],
      hasMore: false,
    })).toThrow()
    expect(() => historyWireValueSchema.parse({
      records: [{ event: userEntry(9, 1, 'extra').event, view, extra: true }],
      hasMore: false,
    })).toThrow()
  })

  it('passes unknown attempt stream fields through as ordinary events', () => {
    const extra: HistoryEntry = {
      event: {
        type: 'assistant/attempt',
        seq: 0,
        time: 1,
        data: { turn: 1, step: 1, stream: [{ type: 'novel-record', extra: true }] },
      } as unknown as SessionEvent,
    }
    const value: HistoryValue = { events: [userEntry(1, 2, 'hi'), extra], hasMore: false }
    const { decoded, wire } = roundTrip(value, DEFAULT_HISTORY_PAGE_TARGET_BYTES)
    expect(decoded.events).toStrictEqual(value.events)
    const records = (wire as { records: Array<{ event?: SessionEvent }> }).records
    expect(records.length).toBe(2)
    expect(records.some(record => record.event?.data !== undefined
      && (record.event.data as { stream?: Array<{ extra?: unknown }> }).stream?.[0]?.extra === true)).toBe(true)
  })

  it('round-trips omittedSpans and clips them to a byte-target suffix', () => {
    const value: HistoryValue = {
      events: [
        userEntry(0, 1000, 'older'),
        assistantEntry(1, 1010, 'kept'),
        userEntry(10, 1100, 'newer'),
        assistantEntry(11, 1110, 'tail'),
      ],
      hasMore: false,
      omittedSpans: [
        { startSeq: 2, endSeq: 9 },
        { startSeq: 12, endSeq: 20 },
      ],
    }
    const { decoded } = roundTrip(value, DEFAULT_HISTORY_PAGE_TARGET_BYTES)
    expect(decoded.omittedSpans).toEqual(value.omittedSpans)
    expect(decoded.events).toStrictEqual(value.events)

    const reduced = encodeHistoryServerResponse(RPC, value, 1)
    const reducedDecoded = historyWireValueSchema.parse(reduced.result.ok ? reduced.result.value : undefined)
    expect(reducedDecoded.hasMore).toBe(true)
    const firstSeq = requireEvents(reducedDecoded)[0]!.event.seq
    expect(firstSeq).toBeGreaterThan(0)
    expect(reducedDecoded.omittedSpans).toEqual([{ startSeq: 12, endSeq: 20 }])
    expect(12).toBeGreaterThanOrEqual(firstSeq)
  })

  it('binary-searches large multi-group pages to the exact largest fitting suffix', () => {
    const events: HistoryEntry[] = []
    for (let i = 0; i < 630; i++) {
      events.push(i % 2 === 0 ? userEntry(i, 1000 + i, `turn-${String(i)}-${'x'.repeat(80)}`) : assistantEntry(i, 1000 + i, `reply-${String(i)}-${'y'.repeat(80)}`))
    }
    const value: HistoryValue = { events, hasMore: false }
    const suffixFrom70 = encodeHistoryServerResponse(RPC, {
      events: events.filter(entry => entry.event.seq >= 70),
      hasMore: true,
    }, Number.MAX_SAFE_INTEGER)
    const exactBytes = utf8Bytes(suffixFrom70)

    const fit = encodeHistoryServerResponse(RPC, value, exactBytes)
    const fitEvents = requireEvents(historyWireValueSchema.parse(fit.result.ok ? fit.result.value : undefined))
    expect(fitEvents[0]!.event.seq).toBe(70)
    expect(utf8Bytes(fit)).toBe(exactBytes)

    const oneSmaller = encodeHistoryServerResponse(RPC, value, exactBytes - 1)
    const smallerEvents = requireEvents(historyWireValueSchema.parse(oneSmaller.result.ok ? oneSmaller.result.value : undefined))
    expect(smallerEvents[0]!.event.seq).toBe(71)
    expect(utf8Bytes(oneSmaller)).toBeLessThanOrEqual(exactBytes - 1)
  })
})
