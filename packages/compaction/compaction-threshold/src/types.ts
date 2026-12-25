/**
 * Automatic-compaction position vocabulary shared with clients.
 * @module @deepseek-ai/dsh-compaction-threshold/types
 */

/** Project member recorded with a position change in a shared conversation. */
export interface CompactionThresholdActor {
  /** Stable account identity. */
  readonly userId: number
  /** Name shown beside the change. */
  readonly displayName: string
}

/**
 * When a selection takes effect: `now` for the next request, or `after-turn`
 * once the open turn has ended.
 */
export type CompactionThresholdApplies = 'now' | 'after-turn'

/** One selectable or effective compaction position. */
export interface CompactionPosition {
  /** Rounded share of the context window, from 1 to 100. */
  readonly percent: number
  /** Context size at which compaction runs. */
  readonly tokens: number
  /** Estimated largest reply once the context reaches `tokens`; null when the route declares no output cap. */
  readonly replyTokens: number | null
}

/** Compaction position and limits of one live session, estimated for its latest request route. */
export interface CompactionBudget {
  /** Route context capacity. */
  readonly contextWindow: number
  /** Position in effect; null when this route never compacts before its window is full. */
  readonly current: CompactionPosition | null
  /** Position without a user selection; null when this route never compacts before its window is full. */
  readonly automatic: CompactionPosition | null
  /** Selectable positions in ascending percent order; empty when the window leaves no useful range. */
  readonly positions: readonly CompactionPosition[]
  /** Estimated context size right after a compaction. */
  readonly afterTokens: number
  /** Whether repeated failures have paused automatic compaction. */
  readonly paused: boolean
  /** Whether the requesting participant may change this session's position. */
  readonly writable: boolean
  /** The requesting user's position for new sessions; null in projects and without a settings provider. */
  readonly personalDefault: { readonly percent: number | null } | null
}

/** Client view of the logged selection. */
export interface CompactionThresholdProjection {
  /** Selected share of the context window; null follows the automatic position. */
  readonly percent: number | null
  /** Selection waiting for the open turn to end; null when nothing is waiting. */
  readonly next: { readonly percent: number | null } | null
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Records the automatic-compaction position selected for this session.
     * Log-only: it changes when later compactions run and never reaches the
     * model. `percent` is a share of whichever context window the session
     * uses; null returns to the automatic position. An `after-turn` selection
     * replaces the active one when the open turn ends. `actor` is present only
     * for a change made in a shared project conversation.
     */
    'compaction/threshold': {
      percent: number | null
      applies: CompactionThresholdApplies
      actor?: CompactionThresholdActor
    }
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Selected automatic-compaction position. */
    compactionThreshold: CompactionThresholdProjection
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The session has no route whose compaction position can be changed yet. */
    'compaction-threshold/unavailable': { readonly sessionId: string }
  }
}
