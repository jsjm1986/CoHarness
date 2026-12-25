import type { Context } from '@deepseek-ai/cordis'
import type {
  CompactionSummaryNode, ConversationMatch, ConversationNodeContext, ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-compaction/types'
import type { SessionEventMap } from '@deepseek-ai/dsh-session/types'
import type { CompactionActivityChatData } from '../contract/chat-nodes.ts'
import { chatNode, contextLocation } from './common.ts'
import { compactSource, compactSummary, updateCompactionState } from './command.ts'

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ChatNodeDataMap {
    /** Automatic compaction checkpoint marker. */
    compaction: CompactionSummaryNode
    /** Automatic compaction that is running or landed no checkpoint. */
    'compaction-activity': CompactionActivityChatData
    /** Failure that paused automatic compaction; it stays visible once the turn folds its process. */
    'compaction-paused': CompactionActivityChatData
  }
}

interface CompactionState {
  readonly summary?: ConversationMatch
  readonly checkpoint?: ConversationMatch
  readonly end?: SessionEventMap['compaction/end']
}

function fallbackState(context: ConversationNodeContext<CompactionState>): CompactionState {
  const summary = context.matches.find(match => match.event.type === 'compaction/summary')
  const checkpoint = context.matches.find(match => compactSource(match.event) !== undefined)
  return {
    ...summary === undefined ? {} : { summary },
    ...checkpoint === undefined ? {} : { checkpoint },
  }
}

/** Read a transaction that has no checkpoint; undefined once its turn closed around it or it was cancelled. */
function activityOf(
  context: ConversationNodeContext<CompactionState>,
  { end }: CompactionState,
): CompactionActivityChatData | undefined {
  if (end !== undefined) {
    return end.error === undefined || end.outcome === 'cancelled'
      ? undefined
      : { status: end.outcome === 'paused' ? 'paused' : 'failed', error: end.error }
  }
  const location = contextLocation(context)
  // A closed turn holds no live transaction, so its unmatched start is left over from a stopped process.
  return location.kind === 'turn' && location.turn.status !== 'closed' ? { status: 'running' } : undefined
}

/** Automatic compaction lifecycle and landed checkpoint Definition. */
export const compactionDefinition: ConversationNodeDefinition<CompactionState> = {
  kind: 'compaction',
  target: 'chat',
  match: (event) => {
    const checkpoint = compactSource(event)
    if (checkpoint !== undefined && checkpoint.sourceCommandId === undefined) {
      return { id: checkpoint.compactionId, role: 'update' }
    }
    if (event.type === 'compaction/start'
      || event.type === 'compaction/summary'
      || event.type === 'compaction/end') {
      if (event.data.sourceCommandId !== undefined) return null
      const compactionId: unknown = event.data.compactionId
      if (typeof compactionId !== 'string' || compactionId === '') return null
      return { id: compactionId, role: event.type === 'compaction/start' ? 'start' : 'update' }
    }
    return null
  },
  start: () => ({}),
  update: (context, match) => match.event.type === 'compaction/end'
    ? { ...context.state, end: match.event.data }
    : updateCompactionState(context.state, match),
  buildViewNode: (context) => {
    const state = context.state ?? fallbackState(context)
    if (state.checkpoint === undefined) {
      // A window that starts inside the transaction cannot tell whether it is live.
      const activity = context.state === undefined ? undefined : activityOf(context, state)
      const seq = context.start?.event.seq
      return activity === undefined || seq === undefined
        ? null
        : chatNode(context, activity.status === 'paused' ? 'compaction-paused' : 'compaction-activity', seq, activity)
    }
    const marker = compactSummary(state.summary, state.checkpoint)
    return chatNode(context, 'compaction', marker.seq, marker)
  },
}

/**
 * Register the automatic-compaction business contribution.
 * @param ctx - owning UI Conversation context.
 */
export function registerCompactionConversationNode(ctx: Context): void {
  ctx.conversationEvents.register(compactionDefinition)
}
