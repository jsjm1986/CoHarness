/**
 * GoalBar's injected face. The target 'conversation.input.dock' slot is
 * declared (children table) and typed by ui-conversation; this package only
 * contributes the entry. Durable goal state arrives through the framework's
 * `useProjection('goal')`; the injected face supplies mutation callbacks and
 * the activation source observed by the framework-bound hook.
 */

import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import type { GoalActivation, GoalId, GoalRef } from '@deepseek-ai/dsh-goal/client'

/**
 * The one failure the strip reports without a wire call: the session projects
 * no goal, so no CAS ref exists to address a mutation to.
 */
export interface GoalLocalFailure {
  readonly ok: false
  readonly error: { readonly code: 'no-current-goal'; readonly message: string }
}

/**
 * Settled outcome of one goal mutation, rendered inline by the strip. The
 * strip renders the failure only — the mutated goal arrives through the
 * projection — so the success value stays unread here.
 */
export type GoalActionResult = RemoteResult<unknown> | GoalLocalFailure

/** Process-local activation matched to one exact goal revision. */
export interface GoalActivationSnapshot {
  /** Exact current goal id, absent before create or after clear. */
  readonly id?: GoalId
  /** Exact current revision for the activation edge. */
  readonly revision?: number
  /** Process-local continuation state; absent while no matching edge is known. */
  readonly activation?: GoalActivation
}

/** Registrant-private observable source bound by the slot renderer. */
export interface GoalActivationInjected {
  readonly hooks: {
    readonly goalActivation: HostObservable<GoalActivationSnapshot>
  }
}

/** Injected business face of the GoalBar dock entry: the mutation verbs (function properties: the strip destructures them freely). */
export interface GoalBarActions {
  /**
   * Replace the objective only if the goal still matches the draft.
   * @param objective - replacement objective text.
   * @param base - goal id and revision captured when editing began.
   */
  onEdit: (objective: string, base: GoalRef) => Promise<GoalActionResult>
  /** Pause an active goal. */
  onPause: () => Promise<GoalActionResult>
  /** Resume a paused, blocked or disarmed active goal with remaining rounds. */
  onResume: () => Promise<GoalActionResult>
  /** Clear the current goal (tombstone). */
  onClear: () => Promise<GoalActionResult>
}

/** Injected business face of the GoalBar dock entry. */
export type GoalBarInjected = GoalBarActions & GoalActivationInjected
