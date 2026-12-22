/** Refusal data read by the Runtime; unused response data cannot delay denial or revocation. */
import { z } from 'zod'
import { readGatewayResponseJson } from '@deepseek-ai/dsh-gateway-runtime'

const applicationRequired = z.object({ error: z.literal('desktop-application-required') })

/**
 * Distinguish a refusal that a participant can resolve by applying for the desktop.
 * @param response - unread failed response from the desktop authorization endpoint.
 * @param signal - cancellation of the refused operation.
 * @returns whether an application is missing; unreadable data keeps the ordinary refusal.
 */
export async function desktopApplicationRequired(response: Response, signal: AbortSignal): Promise<boolean> {
  if (response.status !== 403 || response.body === null) return false
  try {
    return applicationRequired.safeParse(await readGatewayResponseJson(response, undefined, signal)).success
  } catch {
    signal.throwIfAborted()
    // Malformed or oversized refusal data carries no recovery action.
    return false
  }
}

/**
 * Request stream cancellation without awaiting its acknowledgement or replacing the permission outcome.
 * @param source - unused response body or its acquired reader; null means no body.
 */
export function discardGatewayRead(source: { cancel(): Promise<void> } | null): void {
  if (source === null) return
  try {
    void source.cancel().catch(() => { /* cancellation rejection cannot replace the authorization outcome */ })
  } catch {
    // A cancellation throw cannot postpone denial or revocation.
  }
}
