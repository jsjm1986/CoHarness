/**
 * Host Session-resolution contract published as the `sessionController`
 * cordis service. Non-session capabilities (Schedule, …) resolve a Session
 * identity to its live Agent through it — resuming a cold identity when the
 * composition allows — instead of duplicating the resolver's live/ownership/
 * admission rules. The controller and branch reset are available without
 * mounting the other remotes. `agent-lookup.ts` owns the resolver.
 *
 * @module @deepseek-ai/dsh-api-remotes/session-controller
 */

import type {} from '@deepseek-ai/dsh-goal'
import type {} from '@deepseek-ai/dsh-plan-mode'
import type {} from '@deepseek-ai/dsh-tool-todo'
import type {} from '@deepseek-ai/dsh-session-projection'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** Caller-facing failures preserved by the Gateway's RPC adapter. */
export type ApiRemoteLookupError =
  | { readonly code: 'recovery-read-only'; readonly message: string; readonly details: { readonly sessionId: SessionId } }
  | { readonly code: 'agent-busy'; readonly message: string; readonly details: { readonly reason: string } }
  | { readonly code: 'session-not-found'; readonly message: string; readonly details: { readonly sessionId: SessionId } }
  | { readonly code: 'session-writer-held'; readonly message: string; readonly details: { readonly sessionId: SessionId } }
  /**
   * The session's durable execution binding (a managed SSH target) could not
   * be re-qualified for the joining caller — same wire code the managed
   * authorization service raises for a refused resolve.
   */
  | { readonly code: 'ssh/forbidden'; readonly message: string; readonly details: Record<never, never> }
  | { readonly code: 'internal'; readonly message: string; readonly details: Record<never, never> }

/** Result of resolving one session identity to its live Agent. */
export type ApiRemoteAgentResult =
  | { readonly agent: Agent }
  | { readonly error: ApiRemoteLookupError }

/**
 * The Host Session-resolution surface published as the `sessionController`
 * cordis service.
 */
export interface ApiSessionController {
  /**
   * Resolve one Session identity to its live Agent.
   * @param sessionId - the Session identity to resolve.
   * @returns the live Agent, or a typed refusal preserving the resolver's code.
   */
  resolveAgent(sessionId: SessionId): Promise<ApiRemoteAgentResult>
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Resolve the optional initializer for a permitted Session fork. It runs after
     * the original preset and execution scope are installed, before publication.
     * @mode bail
     * @param purpose - wire-validated fork purpose.
     * @returns initializer for a mounted extension, or undefined when unavailable.
     */
    'session/fork-setup'(purpose: 'sidechat'): ((agent: Agent) => void) | undefined
  }
  interface Context {
    /** Host Session resolution shared with non-session capabilities. */
    sessionController: ApiSessionController
  }
}

/**
 * Clear the new branch's inbox and any inherited work. A reminder can survive
 * the turn boundary that resets the visible checklist.
 * @param agent - The unpublished branch, after its preset is installed.
 * @param hasUnfinishedTodo - Whether the seed left any reminder active.
 */
export function resetSideBranch(agent: Agent, hasUnfinishedTodo: boolean): void {
  const ctx = agent.ctx
  agent.inbox.clear()
  const { session } = agent
  const { todos, plan, goal } = ctx.sessionProjections.getProjections(session, ['todos', 'plan', 'goal']).values
  if ((todos?.length ?? 0) > 0 || hasUnfinishedTodo) {
    session.append('todo/write', { todos: [] })
  }
  if (plan?.active === true || plan?.pending === true) {
    session.append('plan/mode', { active: false })
  }
  if (goal != null) {
    session.append('goal/change', {
      kind: 'goal/change',
      version: 1,
      operation: 'clear',
      cleared: { id: goal.goal.id, revision: goal.goal.revision + 1 },
      clearedAt: Math.max(Date.now(), goal.updatedAt),
    })
  }
}
