/**
 * Session SSH execution realms. A session whose header carries `sshTarget`
 * joins a standing composition mounted inside a realm scope where the
 * authorized target's `ssh`/`fs`/`subprocess`/`sandbox` providers shadow the
 * host's — one connection per (preset, target, revocation subject)
 * generation, shared by every agent the same caller joins to it.
 *
 * Why a realm and not a per-agent shadow: preset compositions are standing
 * mounts — one subtree shared by every joined agent — and a tool body
 * resolves `ctx.fs` on the context it was REGISTERED under, not the calling
 * agent's. Realm keys extend the standing key (`{agentPreset, realm}`), so
 * the shadow lives on the standing scope context the tool rows derive their
 * isolation labels from.
 *
 * Why the revocation subject is part of the key: a grant is narrowed by
 * `{userId, projectId}`, and a shared connection cannot fail closed for one
 * caller while serving another. Keying the realm by subject confines one
 * grant's revocation to exactly the sessions it authorized.
 * @module
 */

import { Context } from '@deepseek-ai/cordis'
import type { AgentPresetRegistry } from '@deepseek-ai/dsh-agent-preset-registry'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { SshConnection } from '@deepseek-ai/dsh-ssh'
import { SshFileSystem } from '@deepseek-ai/dsh-fs-ssh'
import { SshSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-ssh'
import { SshSandboxProvider } from '@deepseek-ai/dsh-sandbox-ssh'

/** Service names re-labeled inside an SSH standing realm. */
const SSH_REALM_SERVICES = ['ssh', 'fs', 'subprocess', 'sandbox'] as const

/** Realm key prefix; the subject triple completes it. */
const SSH_REALM_PREFIX = 'ssh-target/'

/** Maximum character length of a surfaced SSH diagnostic reason. */
const MAX_SSH_REASON_CHARS = 240

/** Stage at which SSH realm setup failed. */
export type SshExecutionFailureStage = 'authorization' | 'connect'

/**
 * Structured failure raised when mounting an SSH execution realm fails.
 * Preserves the failure stage, target identity, and bounded diagnostic cause
 * so host RPC handlers can log and surface actionable errors instead of
 * collapsing failures into an opaque internal error.
 */
export class SshExecutionError extends Error {
  /**
   * @param stage - phase in which SSH execution setup failed.
   * @param targetId - registered SSH target public id.
   * @param message - bounded, safe diagnostic reason.
   * @param options - optional standard Error options carrying the original cause.
   */
  constructor(
    readonly stage: SshExecutionFailureStage,
    readonly targetId: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'SshExecutionError'
  }
}

function safeSshReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const trimmed = raw.trim()
  return trimmed === '' ? 'SSH execution setup failed' : trimmed.slice(0, MAX_SSH_REASON_CHARS)
}

/**
 * The realm key one SSH target and revocation subject compose under.
 * @param targetId - registered SSH target public id from the session header.
 * @param userId - the authorizing principal's user id.
 * @param projectId - the runtime's project identity, when project-launched.
 * @returns the `realm` argument for `AgentPresetRegistry.mount()`.
 */
export function sshRealmKey(targetId: number, userId: number, projectId?: number): string {
  return projectId === undefined
    ? `${SSH_REALM_PREFIX}${targetId}/u${userId}`
    : `${SSH_REALM_PREFIX}${targetId}/u${userId}/p${projectId}`
}

/**
 * Register `targetId`'s realm hook on the roster under `realm`, idempotently.
 *
 * The hook resolves the creating caller's interactive grant at
 * generation-creation time — a new generation after revocation re-checks
 * admission — and wires the grant's abort to connection disposal and
 * generation retirement. Every joiner of the realm shares the hook's
 * revocation subject, so one abort retires exactly the mounts it authorized.
 * Two sessions racing the first mount share the single-flight inside
 * `ensureStanding`, so the hook runs once per generation.
 * @param presets - the agent-preset roster to register the realm on.
 * @param realm - the subject-scoped key from {@link sshRealmKey}.
 * @param targetId - the session-bound SSH target.
 * @returns the disposer for the installed realm hook.
 */
export function ensureSshRealm(presets: AgentPresetRegistry, realm: string, targetId: number): () => void {
  return presets.registerRealm(realm, scopeCtx => mountSshProviders(scopeCtx, targetId, () => {
    presets.invalidateRealm(realm)
  }))
}

/**
 * Resolve the bound target and mount its provider subtree inside `scopeCtx`.
 *
 * Resolution runs under the creating caller's interactive authority. The
 * isolate labels for the SSH-carried services are shadowed on the scope
 * context itself so every row of the preset subtree — whose contexts derive
 * from it — resolves `fs`/`subprocess`/`sandbox`/`ssh` to these providers.
 * A revocation mid-mount or mid-session retires the generation and disposes
 * the connection, which fail-closes every provider call routed through it;
 * scope disposal unrolls the same effects.
 * @param scopeCtx - the realm's standing scope context.
 * @param targetId - the registered target to resolve and connect.
 * @param retire - drops this realm's standing pointer so later joins rebuild.
 * @throws when the runtime has no SSH authorization service, the caller is
 *   not qualified for the target, or connection/helper verification fails.
 */
async function mountSshProviders(scopeCtx: Context, targetId: number, retire: () => void): Promise<void> {
  const authorization = scopeCtx.get('sshAuthorization')
  if (authorization === undefined) {
    throw new SshExecutionError(
      'authorization',
      targetId,
      'session sshTarget requires a managed runtime providing sshAuthorization',
    )
  }
  let resolved: Awaited<ReturnType<typeof authorization.resolve>>
  try {
    resolved = await authorization.resolve(targetId)
  } catch (error: unknown) {
    if (remoteErrorOf(error)?.code === 'ssh/forbidden') throw error
    scopeCtx.logger.warn(`SSH target ${targetId} authorization failed`, error)
    throw new SshExecutionError('authorization', targetId, safeSshReason(error), { cause: error })
  }
  let connection: SshConnection | undefined
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    resolved.signal.removeEventListener('abort', revoke)
    resolved.release?.()
  }
  const revoke = (): void => {
    retire()
    void connection?.dispose().catch((error: unknown) => { scopeCtx.logger.error('SSH target cleanup after revocation failed', error) })
  }
  try {
    resolved.signal.throwIfAborted()
    const isolate = Object.create(scopeCtx[Context.isolate]) as Record<string, symbol>
    for (const name of SSH_REALM_SERVICES) isolate[name] = Symbol(name)
    scopeCtx[Context.isolate] = isolate
    connection = new SshConnection(scopeCtx, resolved.config)
    resolved.signal.addEventListener('abort', revoke, { once: true })
    scopeCtx.effect(() => async () => {
      try { await connection?.dispose() } finally { release() }
    }, 'SSH realm grant')
    resolved.signal.throwIfAborted()
    await connection.ready
    resolved.signal.throwIfAborted()
    new SshFileSystem(scopeCtx)
    new SshSubprocessRuntime(scopeCtx)
    new SshSandboxProvider(scopeCtx)
  } catch (error) {
    try { await connection?.dispose() } finally { release() }
    scopeCtx.logger.warn(`SSH target ${targetId} connection failed`, error)
    throw new SshExecutionError('connect', targetId, safeSshReason(error), { cause: error })
  }
}
