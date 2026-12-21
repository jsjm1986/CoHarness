import type { ContentBlock } from '@deepseek-ai/dsh-llm/types'
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session/surface'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { SessionHistoryIndex, SessionHistoryIndexItem } from './api/sessions.ts'

/** Maximum marker count accepted by the browser navigation surface. */
export const HISTORY_INDEX_MAX_ITEMS = 2_000
/** Maximum code points retained for one navigation preview. */
export const HISTORY_INDEX_PREVIEW_MAX_CODE_POINTS = 160

// Each whitespace run counts as one point. One extra point distinguishes a
// separator at the limit from trailing whitespace that trim() must discard.
const PREVIEW_PREFIX = new RegExp(String.raw`\S(?:\s+|\S){0,${HISTORY_INDEX_PREVIEW_MAX_CODE_POINTS}}`, 'u')

interface TurnStart {
  turn: number
  startSeq: number
  index: number
}

/** Count normalized code points across text blocks without copying the rest of a long message. */
function preview(content: readonly ContentBlock[], assistant: boolean): string | undefined {
  const limit = HISTORY_INDEX_PREVIEW_MAX_CODE_POINTS
  let text = ''
  for (const block of content) {
    if (block.type !== 'text') continue
    const raw = block.text
    const prefix = raw.length <= limit ? raw : PREVIEW_PREFIX.exec(raw)?.[0] ?? ''
    const part = prefix.replace(/\s+/gu, ' ').trim()
    if (part === '') continue
    // Match history-context's treatment of legacy tagged thinking, including partial tags.
    if (assistant && part.startsWith('<')) return undefined
    text = text === '' ? part : `${text} ${part}`
    if (text.length < limit) continue
    if (!/[\u{10000}-\u{10FFFF}]/u.test(text)) return text.slice(0, limit)
    const points = Array.from(text)
    if (points.length >= limit) return points.slice(0, limit).join('')
  }
  return text === '' ? undefined : text
}

/** Select the same transcript positions as the open-turn projection before reading either message. */
function turnMarker(events: readonly SessionEvent[], start: TurnStart, next: TurnStart | undefined): SessionHistoryIndexItem {
  let first: SessionEvent<'user/message'> | undefined
  let last: SessionEvent<'assistant/message'> | undefined
  const end = next?.index ?? events.length
  for (let index = start.index + 1; index < end; index++) {
    const event = events[index] as SessionEvent
    if (event.type === 'turn/end' && event.data.turn === start.turn) break
    if (event.type === 'user/message' && first === undefined && isAppendSurfaceEvent(event)
      && event.data.source.kind === 'user') first = event
    if (event.type === 'assistant/message' && event.data.turn === start.turn && isAppendSurfaceEvent(event)) last = event
  }
  const prompt = first === undefined ? undefined : preview(first.data.content, false)
  const response = last === undefined || last.data.interrupted || last.data.message.content.some(part => part.type === 'tool-call')
    ? undefined : preview(last.data.message.content, true)
  return {
    turn: start.turn,
    startSeq: start.startSeq,
    endSeq: (next?.startSeq ?? (events.at(-1)?.seq ?? start.startSeq) + 1) - 1,
    ...(prompt === undefined ? {} : { prompt }),
    ...(response === undefined ? {} : { response }),
  }
}

function sampledOrdinals(total: number, maximum: number): number[] {
  if (total <= maximum) return Array.from({ length: total }, (_, index) => index)
  if (maximum === 1) return [0]
  const result = new Set<number>([0, total - 1])
  for (let index = 0; index < maximum; index++) {
    result.add(Math.round(index * (total - 1) / (maximum - 1)))
  }
  return [...result].sort((left, right) => left - right)
}

/**
 * Build a bounded navigation index from an already resident session view.
 * The result contains turn ranges and short previews only; stream chunks and
 * other event payloads never cross this helper's output boundary.
 * @param events - ordered session events.
 * @param revision - source revision represented by the events.
 * @param maxItems - maximum markers to return.
 * @returns bounded navigation metadata.
 */
export function historyIndexFromEvents(
  events: readonly SessionEvent[],
  revision: string,
  maxItems = HISTORY_INDEX_MAX_ITEMS,
): SessionHistoryIndex & { revision: string } {
  if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > HISTORY_INDEX_MAX_ITEMS) {
    throw new RangeError('history index maxItems is outside the supported range')
  }
  const starts: TurnStart[] = []
  for (let index = 0; index < events.length; index++) {
    const event = events[index] as SessionEvent
    if (event.type === 'turn/start') starts.push({ turn: event.data.turn, startSeq: event.seq, index })
  }
  const ordinals = sampledOrdinals(starts.length, maxItems)
  const items: SessionHistoryIndexItem[] = ordinals.map((ordinal) => {
    const start = starts[ordinal]
    if (start === undefined) throw new RangeError('history index ordinal is outside the turn list')
    return turnMarker(events, start, starts[ordinal + 1])
  })
  return {
    revision,
    asOfSeq: events.at(-1)?.seq ?? -1,
    totalTurns: starts.length,
    items,
    truncated: items.length < starts.length,
  }
}
