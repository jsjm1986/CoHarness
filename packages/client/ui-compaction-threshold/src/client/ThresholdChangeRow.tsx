/** Shared-conversation row naming the member who moved the compaction position. */
import { memo } from 'react'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-runtime/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { CompactionThresholdApplies } from '@deepseek-ai/dsh-compaction-threshold/client'
// Type-only: pulls the conversation.chat.node slot declaration.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import css from './PositionControl.module.css'

/** One position change made in a shared conversation. */
export interface ThresholdChangeData {
  readonly name: string
  /** New window share; null is the automatic position. */
  readonly percent: number | null
  readonly applies: CompactionThresholdApplies
}

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ChatNodeDataMap {
    /** Compaction position changed by a project member. */
    'compaction-threshold': ThresholdChangeData
  }
}

/** Chat row Definition; a personal change carries no actor and shows none. */
export const thresholdChangeDefinition: ConversationNodeDefinition<ThresholdChangeData> = {
  kind: 'compaction-threshold',
  target: 'chat',
  match: event => event.type === 'compaction/threshold' && event.data.actor !== undefined
    ? { id: String(event.seq), role: 'start' }
    : null,
  start: (_context, { event }) => {
    if (event.type !== 'compaction/threshold' || event.data.actor === undefined) {
      throw new Error('compaction-threshold start requires an attributed compaction/threshold event')
    }
    return { name: event.data.actor.displayName, percent: event.data.percent, applies: event.data.applies }
  },
  update: context => context.state,
  buildViewNode: (context) => {
    if (context.state === undefined || context.start === undefined) return null
    return {
      key: context.key,
      kind: 'compaction-threshold',
      id: context.id,
      target: 'chat',
      anchorSeq: context.start.event.seq,
      location: context.start.location,
      visibility: 'visible',
      data: context.state,
    }
  },
}

/** The composed slot props this row reads. */
export type ThresholdChangeRowProps = Pick<
  PropsRuntime<'conversation.chat.node', 'compaction-threshold'> & PropsLocale<'compactionThreshold'>, 'node' | 't'
>

/** One dim notice line. */
export const ThresholdChangeRow = memo(function ThresholdChangeRow({ node, t }: ThresholdChangeRowProps) {
  const { name, percent, applies } = node.data
  return (
    <div className={css.changeRow} role="note">
      {percent === null ? t('change.automatic', { name }) : t('change.percent', { name, percent })}
      {applies === 'after-turn' && ` · ${t('change.afterTurn')}`}
    </div>
  )
})
