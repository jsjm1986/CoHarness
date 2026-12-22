/**
 * Client-safe collaboration contracts: participant, access, authority, and the
 * Remote refusal vocabulary shared by Gateway-backed Consumers.
 * @module @deepseek-ai/dsh-collaboration/types
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Authorization verbs applied to a root conversation ACL. */
export type CollaborationAction = 'read' | 'write' | 'manage' | 'approve'

/** Human interaction classes that accept exactly one committed response. */
export type CollaborationInteractionKind = 'approval' | 'question'

/** Visibility of one root conversation inside a project runtime. */
export type CollaborationVisibility = 'project' | 'private'

/** Single-session time-bounded external share grant attached to one participant. */
export interface CollaborationShareGrant {
  readonly shareId: string
  readonly sessionId: SessionId
  readonly mode: 'ro' | 'rw'
  readonly expiresAt: number
  readonly audience: 'guest' | 'user'
  readonly actorDisplayName: string
  readonly actorUserId?: number
}

/** Authenticated human participant attached to one request. */
export interface CollaborationParticipant {
  readonly userId: number
  readonly username: string
  readonly displayName: string
  readonly role: 'admin' | 'user'
  readonly scope:
    | { readonly kind: 'personal' }
    | {
      readonly kind: 'project'
      readonly projectId: number
      readonly projectName: string
      readonly mode: 'ro' | 'rw'
      readonly canManage?: boolean
    }
  /** Present only for external time-bounded shared-session traffic. */
  readonly share?: CollaborationShareGrant
}

/**
 * Action classes a participant's scope permits before any per-session rule.
 * `manage` reflects the scope's project-management grant only; a concrete
 * Session ACL may still refuse it (for example a non-creator member), so
 * `authorize()` remains the per-operation authority.
 */
export interface CollaborationCapabilities {
  /** Scope-permitted verbs in declaration order. */
  readonly actions: readonly CollaborationAction[]
}

/** Root-inherited access facts returned after authorization succeeds. */
export interface CollaborationAccess {
  readonly sessionId: SessionId
  readonly rootSessionId: SessionId
  readonly mode: 'ro' | 'rw'
  readonly canRead: true
  readonly canWrite: boolean
  readonly canManage: boolean
  readonly projectId?: number
  readonly visibility?: CollaborationVisibility
  readonly creatorUserId?: number
}

/** Per-session listing metadata returned alongside a batch readable filter. */
export interface CollaborationSessionMetadata {
  readonly visibility?: CollaborationVisibility
  readonly projectId?: number
}

/** Request-scoped metadata for a new root conversation. */
export interface CollaborationSessionCreation {
  readonly visibility: CollaborationVisibility
}

/** Principal-bound collaboration operations safe to retain for one request or stream lifetime. */
export interface CollaborationAuthority {
  readonly participant: CollaborationParticipant
  /** Current signed expiry; only a verified socket-bound renewal may advance it. */
  readonly expiresAt: number
  /** Aborts on provider disposal or when retained socket authority expires or closes. */
  readonly signal: AbortSignal

  /**
   * Authorize one operation against the session's root ACL.
   * @param sessionId - requested root or descendant session.
   * @param action - operation class to authorize.
   * @returns root-inherited access facts.
   */
  authorize(sessionId: SessionId, action: CollaborationAction): Promise<CollaborationAccess>

  /**
   * The participant's scope-level capabilities without contacting the
   * authorization backend — the per-principal access snapshot Consumers may
   * render or gate on. Session-level rules (creator status, visibility locks)
   * still apply through {@link authorize}.
   * @returns the action classes this scope permits.
   */
  capabilities(): CollaborationCapabilities

  /**
   * Filter a batch to sessions this participant may read.
   * @param sessionIds - candidate root or descendant session ids.
   * @returns the readable subset.
   */
  readableSessionIds(sessionIds: readonly SessionId[]): Promise<ReadonlySet<SessionId>>

  /**
   * Filter a batch to readable sessions and return their project listing metadata
   * in the same backend round-trip, avoiding N per-session `authorize()` calls.
   * @param sessionIds - candidate root or descendant session ids.
   * @returns map from readable session id to its visibility and project metadata.
   */
  readableSessions?(sessionIds: readonly SessionId[]): Promise<ReadonlyMap<SessionId, CollaborationSessionMetadata>>

  /**
   * Atomically claim one pending human response for a shared conversation.
   * @param sessionId - session that emitted the approval request.
   * @param kind - interaction class whose ids occupy an independent namespace.
   * @param interactionId - stable approval or question request id.
   * @param outcome - exact response payload being committed.
   * @param callId - tool call id when the pending interaction carries one.
   * @returns true for the first response or the same responder's identical approval retry after a lost receipt.
   */
  claimInteraction(
    sessionId: SessionId,
    kind: CollaborationInteractionKind,
    interactionId: string,
    outcome: unknown,
    callId?: string,
  ): Promise<boolean>
}

/** Stable failure codes shared by Gateway-backed Consumers. */
export type CollaborationErrorCode =
  | 'not-member'
  | 'conversation-not-found'
  | 'forbidden'
  | 'visibility-locked'
  | 'gateway-unavailable'

/** Wire refusal for a project-membership or conversation-ACL failure: code, message, and details. */
export interface CollaborationRefusal {
  readonly code: 'collaboration-forbidden'
  readonly message: string
  readonly details: {
    readonly action: CollaborationAction
    readonly reason: CollaborationErrorCode
    readonly sessionId?: SessionId
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** Project collaboration refused the Remote action on the addressed Session. */
    'collaboration-forbidden': CollaborationRefusal['details']
  }
}
