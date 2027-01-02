/** Independent rescue uses the authenticated Web connection, including its ordinary Session checks. */
import type { IApiClient } from '@deepseek-ai/dsh-api-remotes/client'
import type { PreparedSessionApi } from './prepare-runtime.ts'

interface RescueAdmission {
  readonly rescueScope: string
  readonly receiptNode: null
  readonly receiptHandoffTimeoutMs: number
  readonly sessions: Pick<IApiClient['sessions'], 'prompt'>
  readonly status: IApiClient['sessions']['promptStatus']
  recoveryKey(session: string): string
}

/** A verified managed Session or the authenticated rescue connection that owns a prompt receipt. */
export type PromptAdmission = PreparedSessionApi | RescueAdmission

/**
 * Select durable receipts only for a document served by the independent rescue profile.
 * @param api - the same authorized transport used for the conversation.
 * @param timeoutMs - the connection deadline for handing off a tab's receipt.
 * @param scope - document's non-authorizing rescue generation, absent on ordinary Web.
 * @returns a direct Session transport, or undefined for a document without rescue.
 */
export function rescueAdmission(api: IApiClient, timeoutMs: number, scope: unknown): RescueAdmission | undefined {
  if (scope === undefined) return undefined
  if (typeof scope !== 'string' || !/^[a-f0-9]{64}$/u.test(scope)) throw new Error('Invalid rescue receipt scope')
  return {
    rescueScope: scope,
    receiptNode: null,
    receiptHandoffTimeoutMs: timeoutMs,
    // Keep an old operator's pending slot visible to the scope check after a sign-in change.
    recoveryKey: session => 'dsh.rescue-prompt.v1.' + JSON.stringify(session),
    sessions: { prompt: (payload, signal) => api.sessions.prompt({ ...payload, durable: true }, signal) },
    status: (query, signal) => api.sessions.promptStatus(query, signal),
  }
}
