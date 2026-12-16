import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-goal'
import type {} from '@deepseek-ai/dsh-plan-mode'
import type {} from '@deepseek-ai/dsh-tool-todo'
import { recordSide } from './projection.ts'

/**
 * Clear the standing todo list and goal and leave plan mode when the inherited history left any of them in effect,
 * after the child's preset has mounted its projection units. Reading `sessionProjections` avoids writing records
 * for states the seed never activated or already left; checking the last `todo/write` in the inherited seed also
 * clears an unfinished list an earlier turn left for `todoReminder`, because `todos` resets on `turn/start` while
 * `todoReminder` folds raw `todo/write` events.
 */
function dropInheritedState(ctx: Context, agent: Agent, hasUnfinishedTodo: boolean): void {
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
  agent.inbox.clear()
  dropInheritedState(agent.ctx, agent, inherited.hasTasks)
  recordSide(session, parent)
}
