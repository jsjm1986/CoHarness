/** Host-only, transient permissions for the duration of a single voice action. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { VoiceGrant } from './types.ts'
import { collaborationOf } from '@deepseek-ai/dsh-collaboration'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

export type { VoiceGrant } from './types.ts'

/** Exact destination and subject confirmed by the caller. */
export interface VoiceOperation {
  readonly purpose: 'send-recording' | 'read-reply' | 'play-sample'
  readonly provider: string
  readonly destination: string
  readonly sessionId?: SessionId
  readonly messageId?: string
  readonly voice?: string
  readonly language?: string
}

interface Permission {
  readonly owner: string
  readonly signal: AbortSignal
  readonly operation: VoiceOperation
  readonly consumed: Set<string>
}

function principal(ctx: Context) {
  const authority = collaborationOf(ctx)?.capture()
  if (authority === undefined) return { owner: 'local', authority }
  const { userId, scope } = authority.participant
  return { owner: JSON.stringify([userId, scope.kind, scope.kind === 'project' ? scope.projectId : null]), authority }
}

/** Each Remote controller owns its own capabilities. Nothing is persisted or placed in a Session. */
export class VoiceGrants {
  private readonly permissions = new Map<VoiceGrant, Permission>()
  private generation = new AbortController()

  /** @param ctx - controller context whose lifetime and credentials govern these grants. */
  constructor(private readonly ctx: Context) {
    ctx.on('credentials/reference-updated', () => {
      this.generation.abort()
      this.generation = new AbortController()
    })
    ctx.effect(() => () => { this.generation.abort() })
  }

  /**
   * Hold an approval open while its client, participant, credential and provider are still present.
   * @param operation - confirmed action, destination and subject.
   * @param provider - exact registration lifetime, including withdrawal followed by replacement under the same id.
   * @param caller - approving Client stream.
   * @returns one grant, followed by stream completion on revocation.
   */
  async *issue(operation: VoiceOperation, provider: AbortSignal, caller: AbortSignal): AsyncIterable<VoiceGrant> {
    const { owner, authority } = principal(this.ctx)
    const closed = new AbortController()
    const signal = AbortSignal.any([provider, caller, closed.signal, this.generation.signal, ...authority ? [authority.signal] : []])
    signal.throwIfAborted()
    if (operation.sessionId !== undefined) await authority?.authorize(operation.sessionId, 'read')
    signal.throwIfAborted()
    const token = randomUUID() as VoiceGrant
    this.permissions.set(token, { operation, signal, owner, consumed: new Set() })
    try {
      yield token
      if (!signal.aborted) await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    } finally {
      this.permissions.delete(token)
      closed.abort()
    }
  }

  /**
   * Recheck ownership and Session access before each upload, consuming each recording or segment once.
   * @param token - grant returned on a live approval stream.
   * @param operation - actual destination and subject derived from the active provider and request.
   * @param part - recording, plan or exact segment claimed by this request.
   * @param caller - current request cancellation.
   * @returns combined lifetime of this approval, request and current participant access.
   */
  async claim(token: VoiceGrant | undefined, operation: VoiceOperation, part: string, caller: AbortSignal): Promise<AbortSignal> {
    const entry = token === undefined ? undefined : this.permissions.get(token)
    const { owner, authority } = principal(this.ctx)
    if (!entry || entry.owner !== owner || entry.operation.purpose !== operation.purpose ||
      entry.operation.sessionId !== operation.sessionId || entry.operation.messageId !== operation.messageId ||
      entry.operation.voice !== operation.voice || entry.operation.language !== operation.language ||
      entry.operation.provider !== operation.provider || entry.operation.destination !== operation.destination) {
      throw new Error('Voice approval required for this action')
    }
    const signal = AbortSignal.any([caller, entry.signal, ...authority ? [authority.signal] : []])
    signal.throwIfAborted()
    if (operation.sessionId !== undefined) await authority?.authorize(operation.sessionId, 'read')
    signal.throwIfAborted()
    if (entry.consumed.has(part)) throw new Error('Voice approval already used')
    entry.consumed.add(part)
    return signal
  }
}

/** Administrator-selected endpoint paired with a Host credential reference. */
export interface VoiceDestination {
  readonly endpoint: string
  readonly reference: CredentialRef
}

/**
 * Restrict credential release to one HTTPS endpoint. A custom destination needs its own credential reference.
 * @param endpoint - full speech endpoint without user information or request parameters.
 * @param reference - name of a Host credential, never its value.
 * @returns validated destination.
 */
export function voiceDestination(endpoint: string, reference: string): VoiceDestination {
  const url = new URL(endpoint)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Speech requires an HTTPS endpoint without embedded credentials, query or fragment')
  }
  if (url.origin !== 'https://api.deepseek.com' && reference === 'DEEPSEEK_API_KEY') {
    throw new Error('Configure a separate speech credential reference for a custom destination')
  }
  return { endpoint: url.href, reference: credentialRef(reference) }
}

/**
 * Inspect availability without reading a secret into a provider snapshot.
 * @param ctx - Host credential owner.
 * @param destination - validated deployment.
 * @returns provider readiness without diagnostics from the credential store.
 */
export async function voiceReadiness(ctx: Context, destination: VoiceDestination): Promise<
  { phase: 'ready' } | { phase: 'unavailable'; reason: 'sign-in-required' } | { phase: 'failed'; message: string }
> {
  try {
    const info = await ctx.credentials.describe(destination.reference)
    return info.configured ? { phase: 'ready' } : { phase: 'unavailable', reason: 'sign-in-required' }
  } catch {
    return { phase: 'failed', message: 'Cannot inspect the speech credential' }
  }
}

/**
 * Resolve a secret only for an active request. Never expose a credential store error to a Client.
 * @param ctx - Host credential owner.
 * @param destination - validated deployment.
 * @param signal - request and approval lifetime.
 * @returns request headers or absence when the credential is missing.
 */
export async function voiceHeaders(
  ctx: Context, destination: VoiceDestination, signal: AbortSignal,
): Promise<{ readonly authorization: string } | undefined> {
  signal.throwIfAborted()
  const key = await ctx.credentials.resolve(destination.reference, undefined, signal).catch(() => undefined)
  signal.throwIfAborted()
  return key === undefined ? undefined : { authorization: 'Bearer ' + key.value }
}
