/**
 * Projection of the logged automatic-compaction selection.
 * @module @deepseek-ai/dsh-compaction-threshold/projection
 */

import { z } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
// Import for the `compactionThreshold` SessionProjectionMap key and `compaction/threshold` event merges.
import type {} from './types.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    compactionThreshold: CompactionThresholdState
  }
}

const percentSchema = z.number().int().min(1).max(100).nullable()
const selectionSchema = z.object({ percent: percentSchema }).strict()

const stateSchema = z.object({
  /** Active selection. */
  percent: percentSchema,
  /** Selection that replaces `percent` at the next turn boundary. */
  next: selectionSchema.nullable(),
  /** Whether this session has ever recorded a selection. */
  recorded: z.boolean(),
  /** Whether a turn is open. */
  turnOpen: z.boolean(),
}).strict()

/** Folded selection state of one session. */
export type CompactionThresholdState = z.infer<typeof stateSchema>

/** Promote a waiting selection while crossing one turn boundary. */
function crossTurn(state: CompactionThresholdState, turnOpen: boolean): CompactionThresholdState {
  return { ...state, turnOpen, ...state.next === null ? {} : { percent: state.next.percent, next: null } }
}

/**
 * Selected position with the selection waiting behind an open turn. A turn that
 * never closed counts as ended when the next one starts.
 */
export const compactionThresholdProjectionDefinition = {
  key: 'compactionThreshold',
  stateVersion: 1,
  stateSchema,
  init: (): CompactionThresholdState => ({ percent: null, next: null, recorded: false, turnOpen: false }),
  apply: (state, event) => {
    switch (event.type) {
      case 'turn/start':
        return crossTurn(state, true)
      case 'turn/end':
        return crossTurn(state, false)
      case 'compaction/threshold': {
        const { percent, applies } = event.data
        return applies === 'now'
          ? { ...state, percent, next: null, recorded: true }
          : { ...state, next: { percent }, recorded: true }
      }
      default:
        return state
    }
  },
  wire: {
    viewSchema: z.object({ percent: percentSchema, next: selectionSchema.nullable() }).strict(),
    view: ({ percent, next }) => ({ percent, next }),
  },
} satisfies ProjectionDefinition<'compactionThreshold', CompactionThresholdState>
