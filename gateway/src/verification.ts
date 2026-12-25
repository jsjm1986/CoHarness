/** Admit only an independently authorized project actor to a dedicated verification machine. */
import { z } from 'zod'
import type { GatewayExecutionIdentity } from './execution-identity.ts'
import type { RuntimeCredentialSubject } from './runtime-api.ts'
import type { PostgresAuditService } from './postgres/audit-service.ts'
import { SshTargetError } from './postgres/ssh-target-service.ts'
import type { VerificationHosts } from './postgres/verification-host-service.ts'

const request = z.strictObject({
  sessionId: z.string().min(1), scopeId: z.string().min(1), callId: z.string().min(1),
  targetId: z.number().int().positive(), action: z.literal('verify'),
})

/** Verification access has no ordinary SSH target resolver. */
export interface VerificationAccess {
  hosts: Pick<VerificationHosts, 'resolve'> | undefined
  audit: Pick<PostgresAuditService, 'write'>
}

/**
 * Check the immutable execution participants before releasing a verification grant.
 * @param access - dedicated inventory and audit writer.
 * @param execution - server-side execution identity and current qualifications.
 * @param subject - authenticated runtime identity.
 * @param value - tool request carrying no credential, actor, address, directory or command.
 * @returns one verification machine and its fixed command list.
 */
export async function resolveVerification(access: VerificationAccess | undefined, execution: Pick<GatewayExecutionIdentity, 'authorize'>,
  subject: RuntimeCredentialSubject, value: unknown) {
  const data = request.safeParse(value)
  if (!data.success) throw new SshTargetError(400, 'invalid verification request')
  if (!access?.hosts || subject.target.kind !== 'project' || !subject.projectInternalId) {
    throw new SshTargetError(403, 'project verification is disabled')
  }
  const { sessionId, scopeId, callId, targetId } = data.data
  const state = await execution.authorize(subject, { sessionId, scopeId, capability: 'execute', unverifiedHistory: false })
  const userId = state.primaryActorUserId
  if (!userId || state.scopeId !== scopeId || state.unverifiedHistory || state.actors.length !== 1 || state.actors[0]?.userId !== userId) {
    throw new SshTargetError(403, 'one verified current execution actor is required')
  }
  const resolved = await access.hosts.resolve(subject, userId, targetId)
  await access.audit.write({ userId, action: 'verification-hosts.resolve', status: 200,
    detail: JSON.stringify({ projectId: subject.target.id, sessionId, callId, targetId, revision: resolved.revision }) })
  return resolved
}
