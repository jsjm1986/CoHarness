/** Session-scoped view state shared by the slider and its tick on the usage bar. */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-runtime/client'
import type { CompactionBudget, CompactionPosition } from '@deepseek-ai/dsh-compaction-threshold/client'

/** A selection the user is making. */
export interface PositionDraft {
  /** Chosen window share; null is the automatic position. */
  readonly percent: number | null
  /** `confirming` waits for the user to accept the compaction it causes; `saving` waits for the Host. */
  readonly stage: 'dragging' | 'confirming' | 'saving'
}

/** Last Host answer and the selection in progress. */
export interface PositionState {
  /** Latest budget; null before the first answer and when this session has none. */
  budget: CompactionBudget | null
  /** Selection shown instead of the budget's own position. */
  draft: PositionDraft | null
  /** Latest failure to show. */
  failure: { readonly kind: 'read' } | { readonly kind: 'write'; readonly message: string } | null
}

type PositionActions = {
  loaded: (state: PositionState, budget: CompactionBudget | null) => void
  readFailed: (state: PositionState) => void
  choose: (state: PositionState, draft: PositionDraft | null) => void
  writeFailed: (state: PositionState, message: string) => void
}

/** Store handle shared by both context-panel entries. */
export type PositionStore = EngineStoreHandle<PositionState, PositionActions>

/**
 * Create the per-session position state.
 * @returns a transient store handle whose instances belong to Session scopes.
 */
export function createPositionStore(): PositionStore {
  return defineStore({
    init: (): PositionState => ({ budget: null, draft: null, failure: null }),
    actions: {
      loaded: (state, budget) => {
        state.budget = budget
        // The answer includes a saved draft, while one still being made stays under the pointer.
        if (state.draft?.stage === 'saving') state.draft = null
        if (state.failure?.kind === 'read') state.failure = null
      },
      readFailed: (state) => {
        state.budget = null
        state.draft = null
        state.failure = { kind: 'read' }
      },
      choose: (state, draft) => {
        state.draft = draft
        state.failure = null
      },
      writeFailed: (state, message) => {
        state.draft = null
        state.failure = { kind: 'write', message }
      },
    },
  })
}

/**
 * Resolve the position one selection produces.
 * @param budget - current Host answer.
 * @param percent - selected window share, or null for the automatic position.
 * @returns the matching selectable position, the automatic one, or the position in effect
 * for a share this route does not offer.
 */
export function positionOf(budget: CompactionBudget, percent: number | null): CompactionPosition | null {
  return percent === null
    ? budget.automatic
    : budget.positions.find(position => position.percent === percent) ?? budget.current
}
