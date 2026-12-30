/** Password confirmation stays on the selected Gateway. The local service alone reads or changes its key. */
import type { UserRow } from './auth.ts'
import { MAX_PASSWORD_LENGTH } from './password.ts'
import type { GatewayDeps } from './server.ts'
import { canManageSteward } from './steward-diagnostics.ts'
import { renderRescueDirectory } from './steward-rescue-fleet.ts'

/**
 * Audit before issuing one approval or an offline list. No request body or approval enters the audit log.
 * @param deps - node-local services.
 * @param actor - signed-in administrator.
 * @param ip - login limiter and audit address.
 * @param input - browser-selected action and node challenge.
 * @returns the error, signed action or credential-free directory to publish after the final account check.
 */
export async function rescueApproval(deps: GatewayDeps, actor: UserRow, ip: string, input: Record<string, unknown>) {
  const { action, challenge, password } = input
  const nodeId = deps.nodeServiceIdentity?.nodeId
  const entry = nodeId && deps.cfg.steward.rescueUrls?.get(nodeId)
  const space = await deps.projects.stewardProject?.()
  const qualified = () => canManageSteward(deps, actor, space?.id)
  const audit = (status: number) => deps.audit.write({ userId: actor.id, ip, status,
    action: action === 'download' ? 'admin.steward.rescue.download' : 'admin.steward.rescue.approval',
    detail: JSON.stringify({ nodeId, operation: action === 'rotate' || action === 'view' || action === 'download' ? action : 'invalid' }) })
  async function refuse(status: number, error: string) {
    await audit(status)
    return { status, value: { error } }
  }
  if (!entry || input.nodeId !== nodeId || !await qualified()) return refuse(403, 'rescue-forbidden')
  if (action === 'download') {
    await audit(200)
    return { status: 200, value: { directory: renderRescueDirectory([{ name: deps.cfg.computeNodeName, config: entry }], 'CoHarness') } }
  }
  if ((action !== 'view' && action !== 'rotate') || (action === 'rotate' && input.confirm !== true)
    || typeof challenge !== 'string' || !/^[0-9a-f-]{36}$/u.test(challenge)
    || typeof password !== 'string' || !password || password.length > MAX_PASSWORD_LENGTH) return refuse(400, 'rescue-invalid')
  if (!deps.rescueApprovals) return refuse(503, 'rescue-unavailable')
  const verified = await deps.auth.confirmPassword(actor.username, password, ip)
  if (verified === 'busy' || verified === 'locked') return refuse(429, 'rescue-retry')
  if (verified === 'invalid' || verified.userId !== actor.id) return refuse(403, 'rescue-password')
  if (!await qualified()) return refuse(403, 'rescue-forbidden')
  await audit(200)
  const approval = deps.rescueApprovals.issueRescueApproval({
    action, challenge, userId: actor.id, origin: new URL(entry.publicUrl).origin,
  })
  return { status: 200, value: { approval } }
}
