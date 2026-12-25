import type { ContentBlock } from '@deepseek-ai/dsh-llm/types'
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session/surface'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { threadMessageKind } from './api/thread-message.ts'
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
    // Keep an ordinary sentence intact. Replacing every single space creates
    // a separate match and substring for every word across the entire index.
    const part = prefix.replace(/\s{2,}|[^\S ]/gu, ' ').trim()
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
  const prompt = first === undefined ? undefined : preview(
    threadMessageKind(first.data.source, first.data.content) === undefined ? first.data.content : first.data.content.slice(1), false,
  )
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

/**
 * Build a bounded navigation index from an already resident session view.
 * The result contains turn ranges and short previews only; stream chunks and
 * other event payloads never cross this helper's output boundary.
 * @param events - ordered session events.
 * @param revision - source revision represented by the events.
 * @param maxItems - maximum markers to return.
 * @param previous - optional earlier index for the same append-only Session.
 * When omitted, compute all selected previews from the supplied events.
 * @returns bounded navigation metadata. Treat shared markers as immutable.
 */
export function historyIndexFromEvents(
  events: readonly SessionEvent[],
  revision: string,
  maxItems = HISTORY_INDEX_MAX_ITEMS,
  previous?: SessionHistoryIndex,
): SessionHistoryIndex & { revision: string } {
  if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > HISTORY_INDEX_MAX_ITEMS) {
    throw new RangeError('history index maxItems is outside the supported range')
  }
  const starts: TurnStart[] = []
  for (let index = 0; index < events.length; index++) {
    const event = events[index] as SessionEvent
    if (event.type === 'turn/start') starts.push({ turn: event.data.turn, startSeq: event.seq, index })
  }
  const count = Math.min(maxItems, starts.length)
  const items: SessionHistoryIndexItem[] = []
  let cursor = 0
  for (let i = 0; i < count; i++) {
    // Sampled ordinals are strictly increasing. A one-marker request selects the first.
    const ordinal = count === starts.length || count === 1 ? i : Math.round(i * (starts.length - 1) / (count - 1))
    const start = starts[ordinal] as TurnStart
    if (previous !== undefined) {
      let prior = previous.items[cursor]
      while (prior !== undefined && prior.startSeq < start.startSeq) prior = previous.items[++cursor]
      // Only a subsequent turn/start seals a range, even when turn/end is already present.
      if (prior?.startSeq === start.startSeq && prior.endSeq < previous.asOfSeq) {
        items.push(prior)
        continue
      }
    }
    items.push(turnMarker(events, start, starts[ordinal + 1]))
  }
  return {
    revision,
    asOfSeq: events.at(-1)?.seq ?? -1,
    totalTurns: starts.length,
    items,
    truncated: items.length < starts.length,
  }
}
