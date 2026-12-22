/** Address one application save to the Runtime that owns the displayed root conversation. */
import { clientSessionKey, parseClientSessionKey } from '@deepseek-ai/dsh-client-runtime/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { DesktopConfirmation, SessionId } from '@deepseek-ai/dsh-api-remotes/client'

/**
 * Save or withdraw the viewer's application for exactly the target on screen.
 * @param connection - transport of the pane's Runtime.
 * @param sessionId - pane from which the person decided.
 * @param target - root, computer and desktop that the page displayed.
 * @param confirmed - apply, or withdraw and decline.
 * @param signal - lifetime of the displayed control.
 * @returns the refreshed state, or the refusal.
 */
export function saveDesktopApplication(connection: ConnectionHandle, sessionId: SessionId, target: DesktopConfirmation,
  confirmed: boolean, signal: AbortSignal): ReturnType<ConnectionHandle['api']['desktop']['confirm']> {
  const address = parseClientSessionKey(sessionId)
  return connection.api.desktop.confirm({ sessionId, nodeId: target.nodeId, desktop: target.desktop, confirmed,
    rootSessionId: address === undefined ? target.rootSessionId : clientSessionKey(address.runtime, target.rootSessionId) }, signal)
}
