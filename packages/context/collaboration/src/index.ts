/** Project collaboration capability Service Definition. @module @deepseek-ai/dsh-collaboration */

import { Context, Service } from '@deepseek-ai/cordis'
import type { SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type {
  CollaborationAction,
  CollaborationAuthority,
  CollaborationCapabilities,
  CollaborationErrorCode,
  CollaborationParticipant,
  CollaborationRefusal,
  CollaborationSessionCreation,
} from './types.ts'

export * from './types.ts'

/**
 * Build the stable RPC refusal shared by every collaboration enforcement point.
 * @param error - failure raised by the collaboration authority or transport.
 * @param action - operation the caller attempted.
 * @param sessionId - optional session associated with the operation.
 * @returns a wire-safe refusal with a stable code, message, and reason.
 */
export function collaborationRefusal(
  error: unknown,
  action: CollaborationAction,
  sessionId?: SessionId,
): CollaborationRefusal {
  const reason = error instanceof CollaborationError ? error.code : 'gateway-unavailable'
  const message = reason === 'conversation-not-found'
    ? 'Conversation is unavailable.'
    : reason === 'not-member'
      ? 'You are not a member of this project.'
      : reason === 'visibility-locked'
        ? 'Conversation visibility cannot be changed after another participant contributes.'
        : reason === 'gateway-unavailable'
          ? 'Collaboration authorization is temporarily unavailable.'
          : 'You do not have permission to perform this action.'
  return {
    code: 'collaboration-forbidden',
    message,
    details: { action, reason, ...(sessionId === undefined ? {} : { sessionId }) },
  }
}

/**
 * Build the shared refusal as a RemoteError for Typert Remote services.
 * The code deliberately matches the RPC refusal so client denial handling
 * does not fork by transport.
 * @param error - failure raised by the collaboration authority or transport.
 * @param action - operation the caller attempted.
 * @param sessionId - optional session associated with the operation.
 * @returns the refusal as a RemoteError preserving the RPC wire code.
 */
export function collaborationRemoteRefusal(
  error: unknown,
  action: CollaborationAction,
  sessionId?: SessionId,
): RemoteError<'collaboration-forbidden'> {
  const refusal = collaborationRefusal(error, action, sessionId)
  return new RemoteError('collaboration-forbidden', refusal.message, refusal.details, { cause: error })
}


/** Collaboration denial or provider failure with a stable machine-readable code. */
export class CollaborationError extends Error {
  /**
   * Create one collaboration failure.
   * @param code - stable denial or provider failure code.
   * @param message - optional diagnostic override.
   */
  constructor(readonly code: CollaborationErrorCode, message: string = code) {
    super(message)
    this.name = 'CollaborationError'
  }
}

/**
 * Derive a participant's scope-level action classes — the per-principal
 * access snapshot shared by every provider implementation.
 * @param participant - authenticated participant captured for the request.
 * @returns the verbs the scope permits; `manage` requires the scope's own grant.
 */
export function collaborationCapabilities(
  participant: CollaborationParticipant,
): CollaborationCapabilities {
  if (participant.share !== undefined) {
    return participant.share.mode === 'rw'
      ? { actions: ['read', 'write', 'approve'] }
      : { actions: ['read'] }
  }
  const scope = participant.scope
  if (scope.kind === 'personal') return { actions: ['read', 'write', 'approve', 'manage'] }
  if (scope.mode === 'ro') return { actions: ['read'] }
  return { actions: scope.canManage === true ? ['read', 'write', 'approve', 'manage'] : ['read', 'write', 'approve'] }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    collaboration: Collaboration
  }
}

/** Project collaboration Service Definition consumed by host APIs and persistence providers. */
export abstract class Collaboration extends Service {
  constructor(ctx: Context) {
    if (ctx[Context.root].get('collaborationRequired') !== true) {
      ctx[Context.root].effect(() => ctx[Context.root].provide('collaborationRequired', true),
        'collaboration: application authorization policy')
    }
    super(ctx, 'collaboration')
  }

  /**
   * Capture the authenticated principal for one request or event stream.
   * @returns an authority with participant identity and collaboration operations.
   */
  abstract capture(): CollaborationAuthority

  /**
   * Resolve current read access for the author of a queued input.
   * @param _sessionId - target Session owning the input.
   * @param _message - original queued input before context rendering.
   * @param _sessionIds - referenced Sessions to check.
   * @param _signal - caller cancellation.
   * @returns the readable subset. Providers without durable input authority deny it.
   */
  readableSessionIdsForInput(
    _sessionId: SessionId,
    _message: UserMessage,
    _sessionIds: readonly SessionId[],
    _signal?: AbortSignal,
  ): Promise<ReadonlySet<SessionId>> {
    return Promise.reject(new CollaborationError('forbidden'))
  }

  /**
   * Return new-session metadata visible during the wrapped creation operation.
   * @returns the active creation metadata, or undefined outside a wrapped operation.
   */
  abstract currentCreation(): CollaborationSessionCreation | undefined

  /**
   * Run session creation under an authenticated visibility choice.
   * @param creation - requested root-conversation visibility.
   * @param operation - creation work that synchronously reaches persistence registration.
   * @returns the operation result.
   */
  abstract withSessionCreation<T>(
    creation: CollaborationSessionCreation,
    operation: () => Promise<T>,
  ): Promise<T>
}

/**
 * Resolve collaboration without downgrading an application to owner access.
 * Shared project runtimes and applications that compose collaboration retain
 * that requirement while a provider is unavailable or being replaced.
 * @param ctx - Consumer context in the owning application.
 * @returns the provider, or absence in an independent application without collaboration.
 * @throws CollaborationError when the required provider is unavailable.
 */
export function collaborationOf(ctx: Context): Collaboration | undefined {
  const provider = ctx.get('collaboration')
  if (provider === undefined && isCollaborationRequired(ctx)) {
    throw new CollaborationError('gateway-unavailable', 'The required collaboration provider is unavailable.')
  }
  return provider
}

/**
 * Whether application policy requires participant authorization.
 * The requirement survives temporary provider withdrawal and replacement.
 * @param ctx - Consumer context in the owning application.
 * @returns true for a composed provider or retained managed-application requirement.
 */
export function isCollaborationRequired(ctx: Context): boolean {
  return ctx.get('collaboration') !== undefined
    || ctx.get('collaborationRequired') === true
}

export default Collaboration
