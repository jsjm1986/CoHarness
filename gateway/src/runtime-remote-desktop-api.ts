/** Node-local desktop storage for authenticated Systemd runtimes. @module */

import type { IncomingMessage } from 'node:http'
import type { GatewayPrincipalClaims } from './principal.ts'
import type { RuntimeCredentialSubject } from './runtime-api.ts'
import type { PostgresRuntimeContext } from './postgres/runtime-context.ts'
import { vncDetach, vncGrantMutation, vncHumanAudit, vncTarget, type VncAuditFilter } from './remote-desktop-audit.ts'
import { RemoteDesktopServiceError, type RemoteDesktopService } from './remote-desktop-service.ts'

const PREFIX = '/internal/runtime/remote-desktop/'

interface DesktopRuntimeRequest {
  req: Pick<IncomingMessage, 'method'>
  url: URL
  body: string
  subject: RuntimeCredentialSubject
  signal: () => AbortSignal
  principal: () => GatewayPrincipalClaims
  context: Pick<PostgresRuntimeContext, 'pool' | 'nodeId'>
}

function auditFilter(query: URLSearchParams): VncAuditFilter {
  const principal = query.get('principal') ?? undefined
  const nodeId = query.get('nodeId')
  const desktop = query.get('desktop') ?? undefined
  if (principal !== undefined && (principal.length === 0 || principal.length > 256) || nodeId === null && desktop !== undefined) {
    throw new RemoteDesktopServiceError(400, 'remote-desktop-audit-filter-invalid')
  }
  const target = nodeId === null ? undefined : vncTarget.safeParse({ nodeId, desktop })
  if (target?.success === false) throw new RemoteDesktopServiceError(400, 'remote-desktop-audit-filter-invalid')
  return { principal, target: target?.data }
}

/**
 * Serve desktop state for the authenticated Runtime assigned to this node.
 * @param store - the node's Gateway-owned desktop store.
 * @param request - the authenticated Runtime request and method-scoped actor provider.
 * @returns a JSON response, or undefined for an unsupported path or method.
 */
export async function runtimeRemoteDesktop(store: RemoteDesktopService, request: DesktopRuntimeRequest): Promise<unknown> {
  const { req, url, body, subject, signal, principal, context } = request
  const path = url.pathname
  if (path === PREFIX + 'configuration' && req.method === 'GET') {
    return store.runtimeConfiguration(subject.organizationId, signal())
  }

  const owner = { organizationId: subject.organizationId,
    runtime: JSON.stringify([context.nodeId, subject.target.kind, subject.target.id, subject.target.runtimeId, subject.generation]) }
  if (path === PREFIX + 'detach' && req.method === 'POST') {
    const value = vncDetach.safeParse(JSON.parse(body))
    if (!value.success) throw new RemoteDesktopServiceError(400, 'remote-desktop-detach-invalid')
    if (!await store.detachRuntimeAudit(owner, value.data.session)) {
      throw new RemoteDesktopServiceError(404, 'remote-desktop-attachment-not-found')
    }
    return { recorded: true }
  }

  const readingAudit = path === PREFIX + 'audit' && req.method === 'GET'
  const writingAudit = path === PREFIX + 'audit' && req.method === 'POST'
  const mutatingGrant = path === PREFIX + 'grants' && req.method === 'POST'
  if (!readingAudit && !writingAudit && !mutatingGrant) return undefined

  const claims = principal()
  const result = await context.pool.query<{ id: string; username: string; role: 'admin' | 'member' }>(`
    SELECT u.id,u.username,m.role FROM harness.users u
    JOIN harness.memberships m ON m.user_id=u.id AND m.organization_id=u.organization_id
    JOIN harness.organizations o ON o.id=u.organization_id AND o.status='active'
    WHERE u.organization_id=$1 AND u.public_id=$2 AND u.deleted_at IS NULL
      AND u.status='active' AND m.status='active'`, [subject.organizationId, claims.user.id])
  const user = result.rows[0]
  if (user === undefined || user.username !== claims.user.username) {
    throw new RemoteDesktopServiceError(403, 'forbidden')
  }
  const admin = claims.user.role === 'admin' && user.role === 'admin'
  if (readingAudit) {
    return store.runtimeAudit(auditFilter(url.searchParams), { organizationId: owner.organizationId, actorId: user.id, admin, publicId: claims.user.id }, signal())
  }
  if (writingAudit) {
    const value = vncHumanAudit.safeParse(JSON.parse(body))
    if (!value.success) throw new RemoteDesktopServiceError(400, 'remote-desktop-audit-invalid')
    await store.appendRuntimeAudit(value.data, { ...owner, actorId: user.id }, user.username)
    return { recorded: true }
  }
  if (!admin) throw new RemoteDesktopServiceError(403, 'forbidden')
  const value = vncGrantMutation.safeParse(JSON.parse(body))
  if (!value.success) throw new RemoteDesktopServiceError(400, 'remote-desktop-grant-invalid')
  return store.mutateRuntimeGrant(value.data, claims.user.id, { ...owner, actorId: user.id })
}
