import type { TurnBoundaryProjection } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm/types'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { HistoryContext, SessionProjectionsBlock } from './api/sessions.ts'
import { threadMessageKind } from './api/thread-message.ts'
import { truncateUnicodeCodePoints } from './api/session-search.ts'
import { HISTORY_EXCERPT_CODE_POINTS } from './api/sessions.schema.ts'

/** Read a bounded prefix before normalizing whitespace, even for megabyte messages. */
function excerpt(seq: number, content: readonly ContentBlock[], assistant: boolean): HistoryContext['prompt'] {
  const block = content.find(part => part.type === 'text')
  if (block === undefined) return undefined
  const prefix = truncateUnicodeCodePoints(block.text, HISTORY_EXCERPT_CODE_POINTS)
  const text = prefix.replace(/\s+/gu, ' ').trim()
  // Legacy assistant text may start with a complete or partial thinking tag.
  // Never try to infer an answer from the rest of an unparsed tagged prefix.
  if (text === '' || (assistant && text.startsWith('<'))) return undefined
  return { seq, text }
}

/**
 * Look up at most three transcript messages in the authorized, immutable event
 * snapshot. Only the sequence positions live in the Host projection checkpoint.
 * @param block - projection snapshot taken at the same cursor as the events.
 * @param events - complete, sequence-indexed events of the attached session.
 * @param boundary - Host turn positions if the agent projection is installed.
 * @returns the original snapshot when unavailable, otherwise its display-only context.
 */
export function withHistoryContext(
  block: SessionProjectionsBlock,
  events: readonly SessionEvent[],
  boundary: TurnBoundaryProjection | undefined,
): SessionProjectionsBlock {
  if (boundary === undefined || boundary.openTurnStartSeq === null) return block
  const prompt = (seq: number | null): HistoryContext['prompt'] => {
    if (seq === null) return undefined
    const event = events[seq]
    if (event?.type !== 'user/message' || event.data.source.kind !== 'user') return undefined
    const { source, content } = event.data
    const result = excerpt(seq, threadMessageKind(source, content) === undefined ? content : content.slice(1), false)
    if (result !== undefined && seq === boundary.promptSeq && 'rpcId' in source
      && source.rpcId.length > 0 && source.rpcId.length <= 256) result.rpcId = source.rpcId
    return result
  }
  const context: HistoryContext = { turn: boundary.lastTurn, startSeq: boundary.openTurnStartSeq }
  const opening = prompt(boundary.promptSeq)
  if (opening !== undefined) context.prompt = opening
  const closed = boundary.closedTurn
  if (closed !== null) {
    const { turn, startSeq, endSeq, promptSeq, responseSeq } = closed
    const previous: NonNullable<HistoryContext['previous']> = { turn, startSeq, endSeq }
    const question = prompt(promptSeq)
    if (question !== undefined) previous.prompt = question
    const final = responseSeq === null ? undefined : events[responseSeq]
    if (final?.type === 'assistant/message' && !final.data.interrupted
      && !final.data.message.content.some(part => part.type === 'tool-call')) {
      const response = excerpt(final.seq, final.data.message.content, true)
      if (response !== undefined) previous.response = response
    }
    context.previous = previous
  }
  return { ...block, historyContext: context }
}
