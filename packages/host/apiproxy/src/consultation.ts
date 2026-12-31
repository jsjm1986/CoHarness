/** Host protection follows the branch on creation and resume, independently of the optional sidebar UI. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { resetSideBranch } from '@deepseek-ai/dsh-api-remotes/session-controller'

import { isConsultation } from './api/thread-message.ts'

/**
 * Reset inherited working state before the branch can answer its first question.
 * @param agent - Private child of an already authorized chat, before publication.
 */
export function initializeConsultation(agent: Agent): void {
  const history = agent.session.readonlyView()
  const todo = history.snapshotEvents(undefined, history.inheritedEventCount).findLast(event => event.type === 'todo/write')
  resetSideBranch(agent, todo?.data.todos.some(item => item.status !== 'completed') ?? false)
}

/**
 * Permit only the bound response. Snapshot answers cannot observe half-written files or start external work.
 * @param ctx - Host lifetime, including sessions restored from durable storage.
 */
export function protectConsultations(ctx: Context): void {
  ctx.on('agent/created', ({ agent }) => {
    if (!isConsultation(agent.session.id)) return
    const tools = agent.ctx.tools
    tools.restrict({ allow: ['send_thread_message'] })
    tools.guard(exec => exec.name === 'send_thread_message' ? undefined
      : { reason: 'Read-only consultation. Answer from the conversation history without using other tools.' })
  }, { global: true })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle' || !isConsultation(agent.session.id) || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) return
    void ctx.get('workspaceRegistry')?.archiveSession(agent.session.id).catch((error: unknown) => {
      ctx.logger.warn('Could not archive an idle consultation.', error)
    })
  }, { global: true })
}

/**
 * Read the last completed turn from the branch's fixed history.
 * @param agent - The isolated conversation, including its original immutable seed.
 * @returns Timestamp of the latest closed source turn, excluding the questions on the branch.
 */
export function consultationCutoff(agent: Agent): string {
  const history = agent.session.readonlyView()
  const event = history.eventAt(SessionSeq(history.inheritedEventCount - 1))
  if (event?.type !== 'turn/end') throw new Error('No closed source turn for this consultation.')
  return new Date(event.time).toISOString()
}
