import type { Agent } from '@deepseek-ai/dsh-agent'
import { resetSideBranch } from '@deepseek-ai/dsh-api-remotes/session-controller'
import { recordSide } from './projection.ts'

/**
 * Isolate the follow-up from the original plan. The Host has already checked
 * project membership, SSH rights and the original execution scope.
 * @param agent - fully composed, unpublished child.
 */
export function initializeSide(agent: Agent): void {
  const { session } = agent
  const parent = session.header.parentSession
  const inherited = agent.ctx.sessionProjections.stateOf(session, 'sideConversation')
  if (!parent || !session.header.isSeeded || !inherited || inherited.parentIsSide) {
    throw new Error('A side conversation requires an ordinary source Session.')
  }
  resetSideBranch(agent, inherited.hasTasks)
  recordSide(session, parent)
}
