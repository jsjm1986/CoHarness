/** Gateway-backed project collaboration provider. @module @deepseek-ai/dsh-collaboration-gateway */

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import Collaboration, {
  CollaborationError,
  collaborationCapabilities,
  type CollaborationAccess,
  type CollaborationCapabilities,
  type CollaborationAction,
  type CollaborationAuthority,
  type CollaborationInteractionKind,
  type CollaborationParticipant,
  type CollaborationSessionCreation,
  type CollaborationSessionMetadata,
} from '@deepseek-ai/dsh-collaboration'
import { readGatewayResponseJson } from '@deepseek-ai/dsh-gateway-runtime'
import type { GatewayRequestPrincipal, GatewayRuntime } from '@deepseek-ai/dsh-gateway-runtime'
import { SessionId, type SessionId as SessionIdentity, type UserMessage } from '@deepseek-ai/dsh-session'

/* jscpd:ignore-start -- identical boundary guards are kept local to each capability package. */
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
/* jscpd:ignore-end */

/** Maximum session ids sent to one Gateway readability request. */
const READABLE_SESSION_BATCH_SIZE = 5_000
const COLLABORATION_RESPONSE_MAX_BYTES = 8 * 1024 * 1024

function accessView(value: unknown): CollaborationAccess {
  const access = record(value)
  if (typeof access?.sessionId !== 'string' || access.sessionId === ''
    || typeof access.rootSessionId !== 'string' || access.rootSessionId === ''
    || (access.mode !== 'ro' && access.mode !== 'rw') || access.canRead !== true
    || typeof access.canWrite !== 'boolean' || typeof access.canManage !== 'boolean'
    || (access.projectId !== undefined && !positiveInteger(access.projectId))
    || (access.visibility !== undefined && access.visibility !== 'project' && access.visibility !== 'private')
    || (access.creatorUserId !== undefined && !positiveInteger(access.creatorUserId))) {
    throw new CollaborationError('gateway-unavailable', 'Gateway returned invalid collaboration access')
  }
  return {
    sessionId: SessionId(access.sessionId),
    rootSessionId: SessionId(access.rootSessionId),
    mode: access.mode,
    canRead: true,
    canWrite: access.canWrite,
    canManage: access.canManage,
    ...(access.projectId === undefined ? {} : { projectId: access.projectId }),
    ...(access.visibility === undefined ? {} : { visibility: access.visibility }),
    ...(access.creatorUserId === undefined ? {} : { creatorUserId: access.creatorUserId }),
  }
}

function failureCode(value: unknown): CollaborationError['code'] {
  const code = record(value)?.error
  if (code === 'not-member' || code === 'conversation-not-found' || code === 'forbidden'
    || code === 'visibility-locked') return code
  return 'gateway-unavailable'
}

/** Await one authority dependency without retaining an abort listener. */
function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('collaboration request cancelled', { cause: signal.reason }))
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => { signal.removeEventListener('abort', onAbort) }
    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      cleanup()
      callback()
    }
    const onAbort = (): void => {
      finish(() => { reject(signal.reason instanceof Error ? signal.reason : new Error('collaboration request cancelled', { cause: signal.reason })) })
    }
    signal.addEventListener('abort', onAbort, { once: true })
    /* jscpd:ignore-start -- the settled-once promise settle tail is a standard
     * async idiom also used by the apiproxy body reader; each helper carries
     * its own abort/grace semantics and the packages share no runtime module. */
    void promise.then(
      (value) => { finish(() => { resolve(value) }) },
      (error: unknown) => {
        finish(() => {
          reject(error instanceof Error ? error : new Error(String(error), { cause: error }))
        })
      },
    )
    /* jscpd:ignore-end */
  })
}

class GatewayAuthority implements CollaborationAuthority {
  readonly participant: CollaborationParticipant
  readonly signal: AbortSignal

  get expiresAt(): number { return this.principal.claims.expiresAt }

  constructor(
    private readonly runtime: GatewayRuntime,
    private readonly principal: GatewayRequestPrincipal,
    signal: AbortSignal,
    private readonly assertActive: () => void,
  ) {
    const claims = principal.claims
    this.signal = principal.signal === undefined ? signal : AbortSignal.any([signal, principal.signal])
    this.participant = {
      userId: claims.user.id,
      username: claims.user.username,
      displayName: claims.user.displayName,
      role: claims.user.role,
      scope: claims.scope.kind === 'personal'
        ? { kind: 'personal' }
        : {
          kind: 'project',
          projectId: claims.scope.projectId,
          projectName: claims.scope.projectName,
          mode: claims.scope.mode,
          ...(claims.scope.canManage === true ? { canManage: true } : {}),
        },
      ...(claims.share === undefined ? {} : {
        share: {
          shareId: claims.share.shareId,
          sessionId: SessionId(claims.share.sessionId),
          mode: claims.share.mode,
          expiresAt: claims.share.expiresAt,
          audience: claims.share.audience,
          actorDisplayName: claims.share.actorDisplayName,
          ...(claims.share.actorUserId === undefined ? {} : { actorUserId: claims.share.actorUserId }),
        },
      }),
    }
  }

  private assertAuthority(): void {
    this.assertActive()
    if (this.signal.aborted) throw new CollaborationError('gateway-unavailable', 'Gateway event connection authority ended')
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    this.assertAuthority()
    this.signal.throwIfAborted()
    let response: Response
    try {
      response = await this.runtime.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        principal: this.principal,
        signal: this.signal,
      })
    } catch (error: unknown) {
      throw new CollaborationError('gateway-unavailable', `Gateway collaboration request failed: ${String(error)}`)
    }
    let value: unknown
    try {
      value = await readGatewayResponseJson(response, COLLABORATION_RESPONSE_MAX_BYTES, this.signal)
    } catch {
      throw new CollaborationError('gateway-unavailable', `Gateway collaboration request returned HTTP ${String(response.status)}`)
    }
    if (!response.ok) throw new CollaborationError(failureCode(value))
    return value
  }

  private async creationAuthorization(sessionId: SessionIdentity): Promise<string | undefined> {
    const pending = this.runtime.sessionCreation(sessionId)
    if (pending === undefined) return undefined
    try {
      return await withSignal(pending, this.signal)
    } catch (error: unknown) {
      throw new CollaborationError(
        'gateway-unavailable',
        `Gateway session creation authorization failed: ${String(error)}`,
      )
    }
  }

  capabilities(): CollaborationCapabilities {
    return collaborationCapabilities(this.participant)
  }

  async authorize(sessionId: SessionIdentity, action: CollaborationAction): Promise<CollaborationAccess> {
    this.assertAuthority()
    const creationAuthorization = await this.creationAuthorization(sessionId)
    const value = record(await this.post('/internal/runtime/collaboration/authorize', {
      sessionId,
      action,
      ...(creationAuthorization === undefined ? {} : { creationAuthorization }),
    }))
    return accessView(value?.access)
  }

  async readableSessionIds(sessionIds: readonly SessionIdentity[]): Promise<ReadonlySet<SessionIdentity>> {
    return new Set((await this.readableSessions(sessionIds)).keys())
  }

  async readableSessions(
    sessionIds: readonly SessionIdentity[],
  ): Promise<ReadonlyMap<SessionIdentity, CollaborationSessionMetadata>> {
    this.assertAuthority()
    if (sessionIds.length === 0) return new Map()
    if (this.participant.scope.kind === 'personal' && this.participant.share === undefined) {
      return new Map(sessionIds.map(id => [id, {}] as const))
    }
    // Deduplicate before issuing requests: repeated ids only add authorization
    // work and request bytes. Process fixed-size batches so a large project
    // inventory cannot create one Promise.all or one JSON body proportional to
    // the whole inventory.
    const readable = new Map<SessionIdentity, CollaborationSessionMetadata>()
    const unique = [...new Map(sessionIds.map(id => [String(id), id] as const)).values()]
    for (let offset = 0; offset < unique.length; offset += READABLE_SESSION_BATCH_SIZE) {
      this.assertAuthority()
      const batch = unique.slice(offset, offset + READABLE_SESSION_BATCH_SIZE)
      const creationAuthorizations = (await Promise.all(batch.map(async (sessionId) => {
        const authorization = await this.creationAuthorization(sessionId)
        return authorization === undefined ? undefined : { sessionId, authorization }
      }))).filter((entry): entry is { sessionId: SessionIdentity; authorization: string } => entry !== undefined)
      const value = record(await this.post('/internal/runtime/collaboration/readable', {
        sessionIds: batch,
        ...(creationAuthorizations.length === 0 ? {} : { creationAuthorizations }),
      }))
      if (!Array.isArray(value?.sessionIds) || !value.sessionIds.every(id => typeof id === 'string')) {
        throw new CollaborationError('gateway-unavailable', 'Gateway returned invalid readable session ids')
      }
      const metadataMap = record(value.metadata)
      if (value.metadata !== undefined && metadataMap === undefined) {
        throw new CollaborationError('gateway-unavailable', 'Gateway returned invalid readable session metadata')
      }
      const candidates = new Set(batch.map(String))
      for (const id of value.sessionIds) {
        if (!candidates.has(id)) {
          throw new CollaborationError('gateway-unavailable', 'Gateway returned an unrequested readable session id')
        }
        let metadata: CollaborationSessionMetadata = {}
        if (metadataMap !== undefined && Object.hasOwn(metadataMap, id)) {
          const entry = record(metadataMap[id])
          if ((entry?.visibility !== 'project' && entry?.visibility !== 'private') || !positiveInteger(entry.projectId)) {
            throw new CollaborationError('gateway-unavailable', 'Gateway returned invalid readable session metadata')
          }
          metadata = { visibility: entry.visibility, projectId: entry.projectId }
        }
        readable.set(SessionId(id), metadata)
      }
    }
    return readable
  }

  async claimInteraction(
    sessionId: SessionIdentity,
    kind: CollaborationInteractionKind,
    interactionId: string,
    outcome: unknown,
    callId?: string,
  ): Promise<boolean> {
    this.assertAuthority()
    if (this.participant.share !== undefined && this.participant.share.mode !== 'rw') {
      throw new CollaborationError('forbidden')
    }
    if (this.participant.scope.kind === 'personal') return true
    const value = record(await this.post('/internal/runtime/collaboration/claim-interaction', {
      sessionId,
      kind,
      interactionId,
      outcome,
      callId,
    }))
    if (typeof value?.claimed !== 'boolean') {
      throw new CollaborationError('gateway-unavailable', 'Gateway returned an invalid interaction claim')
    }
    return value.claimed
  }
}

/** Gateway-backed collaboration provider using the verified request principal. */
export class GatewayCollaboration extends Collaboration {
  static inject = ['gatewayRuntime']

  private readonly creations = new AsyncLocalStorage<CollaborationSessionCreation>()
  private readonly lifetime = new AbortController()
  private readonly assertActive = (): void => {
    if (this.lifetime.signal.aborted) {
      throw new CollaborationError('gateway-unavailable', 'Gateway collaboration provider is unavailable')
    }
  }

  constructor(ctx: Context) {
    super(ctx)
    ctx.on('agent/background', (_payload, next) => this.creations.exit(next), { prepend: true })
    ctx.effect(
      () => () => { this.lifetime.abort(new Error('Gateway collaboration provider unloaded')) },
      'collaboration-gateway: invalidate captured authorities',
    )
  }

  capture(): CollaborationAuthority {
    this.assertActive()
    return new GatewayAuthority(
      this.ctx.gatewayRuntime,
      this.ctx.gatewayRuntime.requireCurrent(),
      this.lifetime.signal,
      this.assertActive,
    )
  }

  override async readableSessionIdsForInput(
    sessionId: SessionIdentity,
    message: UserMessage,
    sessionIds: readonly SessionIdentity[],
    signal?: AbortSignal,
  ): Promise<ReadonlySet<SessionIdentity>> {
    this.assertActive()
    const lifetime = signal === undefined ? this.lifetime.signal : AbortSignal.any([signal, this.lifetime.signal])
    lifetime.throwIfAborted()
    if (this.ctx.gatewayRuntime.identity.kind === 'user') return new Set(sessionIds)
    const source = message.source
    if (source.kind !== 'user' || !('gatewayExecutionInput' in source) || typeof source.gatewayExecutionInput !== 'string') {
      throw new CollaborationError('forbidden')
    }
    const response = await this.ctx.gatewayRuntime.request('/internal/runtime/collaboration/readable-input', {
      method: 'POST', signal: lifetime, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId, messageId: message.id, inputId: source.gatewayExecutionInput,
        contentHash: createHash('sha256').update(JSON.stringify(message.content)).digest('hex'), sessionIds,
      }),
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => { /* The rejected response has no usable body. */ })
      throw new CollaborationError(response.status === 403 ? 'forbidden' : 'gateway-unavailable')
    }
    const value = record(await readGatewayResponseJson(response, COLLABORATION_RESPONSE_MAX_BYTES, lifetime))
    const requested = new Set<string>(sessionIds)
    if (!Array.isArray(value?.sessionIds) || !value.sessionIds.every(id => typeof id === 'string' && requested.has(id))) {
      throw new CollaborationError('gateway-unavailable', 'Gateway returned invalid input-readable session ids')
    }
    return new Set((value.sessionIds as string[]).map(SessionId))
  }

  currentCreation(): CollaborationSessionCreation | undefined {
    this.assertActive()
    return this.creations.getStore()
  }

  withSessionCreation<T>(
    creation: CollaborationSessionCreation,
    operation: () => Promise<T>,
  ): Promise<T> {
    this.assertActive()
    const principal = this.ctx.gatewayRuntime.requireCurrent()
    if (principal.claims.share !== undefined) throw new CollaborationError('forbidden')
    if (principal.claims.scope.kind === 'personal') return operation()
    if (principal.claims.scope.mode !== 'rw') throw new CollaborationError('forbidden')
    return this.creations.run(creation, operation)
  }
}

export default GatewayCollaboration
