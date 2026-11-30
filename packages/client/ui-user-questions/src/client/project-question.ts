/** Original chat location and exact account address of a project-owned question. */
import { addressRuntimeUrl, parseClientSessionKey, type ConversationNodeDefinition, type SessionRuntimeTarget } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-user-questions/types'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'

interface ProjectQuestionData {
  readonly decisionId: string
  readonly callId: string
  readonly questions: readonly string[]
}

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ChatNodeDataMap {
    /** The original business question whose current state belongs to the account content service. */
    'project-question': ProjectQuestionData
  }
}

/** Opened events remain addressable even if the Host stopped before recording the tool result. */
export const projectQuestionDefinition: ConversationNodeDefinition<ProjectQuestionData> = {
  kind: 'project-question',
  target: 'chat',
  match: event => event.type === 'project-question/opened' ? { id: event.data.decisionId, role: 'start' } : null,
  start: (_context, { event }) => {
    if (event.type !== 'project-question/opened') throw new Error('A project question requires its opening event')
    return { decisionId: event.data.decisionId, callId: event.data.callId, questions: event.data.questions.map(item => item.question) }
  },
  update: context => context.state,
  buildViewNode: context => context.state === undefined || context.start === undefined ? null : {
    key: context.key, id: context.id, kind: 'project-question', target: 'chat', visibility: 'visible',
    location: context.start.location, anchorSeq: context.start.event.seq, data: context.state,
  },
}

/**
 * Locate the entry on the account that owns this Session, independently of other open tabs.
 * @param sessionId - browser-qualified Session key or original Host id.
 * @param target - current catalog identity of this Session, including its computer when known.
 * @returns an address builder for the exact chat question, or undefined when the assignment is unknown.
 */
export function projectQuestionAddress(sessionId: SessionId, target: SessionRuntimeTarget | undefined):
  ((decisionId: string, callId: string, principalId: number) => string) | undefined {
  const parsed = parseClientSessionKey(sessionId)
  if (target?.kind !== 'project' || target.runtimeId === undefined || target.nodeId === undefined) return undefined
  const url = new URL('/account/project-handoff', 'http://gateway.invalid')
  addressRuntimeUrl(url, target)
  url.searchParams.set('dshNode', target.nodeId)
  return (decisionId, callId, principalId) => {
    const selection = new URLSearchParams(url.search)
    selection.set('dshPrincipal', String(principalId))
    selection.set('sessionId', parsed?.sessionId ?? sessionId)
    selection.set('decisionId', decisionId)
    selection.set('callId', callId)
    return url.pathname + '?' + selection.toString()
  }
}
