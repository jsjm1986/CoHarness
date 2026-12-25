/**
 * Shared-session pinning for the external share view. The share context can
 * resolve before `session.list` lands, and a bare `ctx.sessions.open` throws
 * `sessions.select: unknown session` in that window — crashing the overlay
 * through the slot ErrorBoundary. This watcher resolves the runtime-qualified
 * key reactively instead and opens only once the row exists, then keeps the
 * viewer pinned for the watcher's lifetime.
 */

import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { bareShareSessionId } from './session-shares-client.ts'

/** The slice of the sessions service pinning reads and drives. */
export interface SharedOpenSessions {
  readonly list: {
    getSnapshot(): {
      readonly byId: Readonly<Record<string, unknown>>
      readonly current: SessionId | undefined
    }
    subscribe(listener: () => void): () => void
  }
  open(key: SessionId): void
}

/**
 * Pin the viewer to one shared session until the returned disposer runs:
 * open it as soon as its row exists (bare or runtime-qualified), re-select it
 * whenever the selection drifts, and never throw — a row vanishing mid-flight
 * retries on the next list publication.
 * @param sessions - the sessions service slice.
 * @param sessionId - the share context's session id, bare or qualified.
 * @returns the disposer retiring the watcher.
 */
export function pinSharedSessionOpen(sessions: SharedOpenSessions, sessionId: SessionId): () => void {
  const resolveKey = (): SessionId | undefined => {
    const byId = sessions.list.getSnapshot().byId
    if (byId[sessionId] !== undefined) return sessionId
    const bare = bareShareSessionId(sessionId)
    for (const key of Object.keys(byId)) {
      if (bareShareSessionId(key) === bare) return key as SessionId
    }
    return undefined
  }
  const pin = (): void => {
    const key = resolveKey()
    if (key === undefined) return
    if (sessions.list.getSnapshot().current === key) return
    try {
      sessions.open(key)
    } catch {
      // The row vanished between the snapshot read and selection (list
      // re-pull); the next publication retries.
    }
  }
  pin()
  const unsubscribe = sessions.list.subscribe(pin)
  return () => { unsubscribe() }
}
