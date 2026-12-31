/** The project API controls who may answer. The chat log supplies the original questions. */
import type { QuestionAnswer } from './contract/slots.ts'

interface Decision {
  sessionId: string
  decisionId: string
  callId: string
  version: number
  state: 'open' | 'received' | 'adopted'
  continuation: 'pending' | 'completed' | 'needs-review'
  canAnswer: boolean
  canWithdraw: boolean
  canVoid: boolean
  historical: boolean
  answer?: QuestionAnswer & { version: number; actorDisplayName?: string; actorUserId: number }
}

/** A submission or withdrawal identified by its request ID and the decision version it targets. */
export interface DecisionOperation {
  id: string
  version: number
  answer?: QuestionAnswer
}

interface Acknowledgement {
  decisionId: string
  submissionId: string
  actorUserId: number
  version: number
  state: 'received' | 'open'
}

type Result = { decision: Decision; earlier?: Acknowledgement } | 'denied' | 'conflict' | 'invalid' | 'failed' | 'uncertain'

/**
 * Read the selected question or submit a versioned operation for its verified account.
 * @param address - Original project URL including account, computer, Runtime, Session and call.
 * @param signal - Cancel a detached view's request.
 * @param operation - Omit for a read. Reuse the same id and body to check an uncertain write.
 * @returns The current record and any earlier acknowledgement for this write, or the action required before another write.
 */
export async function projectDecision(address: string, signal: AbortSignal, operation?: DecisionOperation): Promise<Result> {
  const params = new URL(address, location.origin).searchParams
  const decisionId = params.get('decisionId')
  const sessionId = params.get('sessionId')
  const callId = params.get('callId')
  const principal = params.get('dshPrincipal')
  if (!principal || !decisionId || !sessionId || !callId) return 'denied'
  const path = '/account/api/project-decisions'
  const headers = new Headers({ 'x-dsh-expected-principal-id': principal, accept: 'application/json' })
  params.delete('decisionId')
  params.delete('callId')
  let endpoint = path
  let body: string | undefined
  if (operation) {
    endpoint += '/' + encodeURIComponent(decisionId) + (operation.answer ? '/answer' : '/withdraw')
    params.delete('sessionId')
    headers.set('content-type', 'application/json')
    body = JSON.stringify({ sessionId, expectedVersion: operation.version, operationId: operation.id, ...operation.answer })
  }
  const failure = operation ? 'uncertain' : 'failed'
  try {
    const response = await fetch(endpoint + '?' + params.toString(), {
      headers, cache: 'no-store', mode: 'same-origin', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      ...(body === undefined ? {} : { method: 'POST', body }),
    })
    if (response.status === 401 || response.status === 403 || response.status === 404) return 'denied'
    if (response.status === 409) {
      const conflict = await response.json() as { error?: string }
      return conflict.error === 'account-changed' ? 'denied' : 'conflict'
    }
    if (!response.ok) return operation && response.status === 400 ? 'invalid' : failure
    const data = await response.json() as {
      decisions?: Decision[]
      decision?: Decision
      receipt?: Acknowledgement
    }
    const rows = operation ? [data.decision] : data.decisions
    const row = rows?.find(d => d?.sessionId === sessionId && d.callId === callId && d.decisionId === decisionId)
    if (!row) return operation ? 'uncertain' : 'denied'
    if (typeof row.historical !== 'boolean' || typeof row.canAnswer !== 'boolean' ||
      typeof row.canWithdraw !== 'boolean' || typeof row.canVoid !== 'boolean' || !Number.isSafeInteger(row.version) || row.version <= 0 ||
      !['open', 'received', 'adopted'].includes(row.state) || !['pending', 'completed', 'needs-review'].includes(row.continuation)) return failure
    const receipt = row.answer
    if (receipt !== undefined && (!Number.isSafeInteger(receipt.version) || !Number.isSafeInteger(receipt.actorUserId)
      || (receipt.actorDisplayName !== undefined && typeof receipt.actorDisplayName !== 'string')
      || !Array.isArray(receipt.answers) || !receipt.answers.every(item => typeof item.id === 'string'
        && Array.isArray(item.selected) && item.selected.every(label => typeof label === 'string')
        && (item.custom === undefined || typeof item.custom === 'string')))) return failure
    if (!operation) return { decision: row }
    const accepted = data.receipt
    if (!accepted || accepted.decisionId !== decisionId || accepted.submissionId !== operation.id ||
      !Number.isSafeInteger(accepted.actorUserId) || String(accepted.actorUserId) !== principal ||
      accepted.state !== (operation.answer ? 'received' : 'open') ||
      accepted.version !== operation.version + 1 || accepted.version > row.version) return 'uncertain'
    if (accepted.version < row.version) return { decision: row, earlier: accepted }
    // Adoption can change state without incrementing the answer version.
    if (operation.answer
      ? row.state === 'open' || receipt?.actorUserId !== accepted.actorUserId || receipt.version !== accepted.version
      : row.state !== 'open' || receipt !== undefined) return 'uncertain'
    return { decision: row }
  } catch {
    // An interrupted response cannot prove that a submitted operation was rejected.
    return failure
  }
}
