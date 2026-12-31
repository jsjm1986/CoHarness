/** Read-only, node-local plugin diagnosis for an authenticated Steward execution. */
import { z } from 'zod'
import type { GatewayExecutionIdentity } from './execution-identity.ts'
import { compareProfile, displayIdentifier, type ProfileComparison } from './plugin-diagnostics.ts'
import type { PluginInventorySpaceRow } from './plugin-inventory.ts'
import type { GatewayPluginManagement } from './plugin-management.ts'
import type { RuntimeCredentialSubject } from './runtime-api.ts'
import type { ResourceQueueDiagnostic } from './operation-timing.ts'
import type { GatewayDeps } from './server.ts'

export interface StewardDiagnostics {
  management: Pick<GatewayPluginManagement, 'inventory' | 'state'>
  users: Pick<GatewayDeps['users'], 'getById'>
  nodeSample?: () => ResourceQueueDiagnostic
}

const request = z.object({
  sessionId: z.string().min(1), scopeId: z.string().min(1),
  plugin: z.string().trim().min(1).max(128).optional(),
  runtimeId: z.uuid().optional(), offset: z.number().int().nonnegative().optional(),
}).strict()
const PAGE = 12

function space(row: PluginInventorySpaceRow) {
  const { kind, id, label, runtimeId, steward } = row.target
  const notice = row.diagnosis.report === 'current' && row.inventory?.restartNotice
  return {
    kind, id, runtimeId, steward, label: label.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 100),
    generation: row.generation, reportedAt: row.reportedAt, report: row.diagnosis.report,
    ...notice && { restartNotice: {
      target: displayIdentifier(notice.target) ? notice.target : undefined,
      reason: notice.reason && displayIdentifier(notice.reason) ? notice.reason : undefined,
    } },
  }
}

function summary(row: PluginInventorySpaceRow) {
  return {
    ...space(row), ...row.diagnosis,
    ...(row.diagnosis.report === 'current' && (row.diagnosis.failedEntries || row.diagnosis.bundleErrors) ? {
      failedEntryExamples: identifiers(row.inventory?.plugins.filter(p => p.fiberPhase === 'failed').map(p => p.entryId) ?? []),
      bundleErrorExamples: identifiers(row.inventory?.bundles.filter(b => b.error).map(b => b.name) ?? []),
    } : {}),
  }
}

// Search localized titles in the authorized inventory. Keep descriptions, paths and source specs out of tool results.
function findPlugins(rows: PluginInventorySpaceRow[], query: string, offset: number) {
  const needle = query.toLowerCase()
  const matches = []
  let total = 0
  for (const row of rows) {
    if (!row.inventory) continue
    for (const bundle of row.inventory.bundles) {
      const title = bundle.meta?.title
      if (!displayIdentifier(bundle.name) || (needle === '*' ? !bundle.enabled && !bundle.installed
        : ![bundle.name, ...typeof title === 'string' ? [title] : Object.values(title ?? {})]
          .some(text => text.toLowerCase().includes(needle)))) continue
      if (total++ < offset || matches.length >= PAGE) continue
      const entries = new Set(bundle.rows.map(item => item.entryId))
      const active = row.inventory.plugins.filter(entry => entries.has(entry.entryId) && entry.fiberPhase === 'active')
      matches.push({ ...space(row), name: bundle.name,
        version: bundle.version && displayIdentifier(bundle.version) ? bundle.version : undefined,
        selected: bundle.enabled, loadError: !!bundle.error, activeEntries: active.length })
    }
  }
  return { matches, total, nextOffset: offset + PAGE < total ? offset + PAGE : null }
}

// Omit paths, install specs, package descriptions, error text and arbitrary metadata.
function identifiers(names: string[]) {
  return names.filter(displayIdentifier).slice(0, 8)
}

/**
 * Recheck the same execution and node grant after reading and before disclosure.
 * @param services - the administrator's read methods and current account resolver.
 * @param caller - authenticated runtime and request-local authority checks.
 * @param body - untrusted tool request, with no user or node selector.
 * @returns bounded evidence or a non-diagnostic refusal.
 */
export async function stewardDiagnostics(services: StewardDiagnostics, caller: {
  subject: RuntimeCredentialSubject
  nodeId: string
  execution: Pick<GatewayExecutionIdentity, 'authorize'>
  runtimeCurrent: () => Promise<boolean>
  stewardTarget: (id: string | undefined) => Promise<boolean>
}, body: string) {
  const { subject, execution } = caller
  const refused = { status: 403, value: { error: 'diagnostics-forbidden' } }
  if (subject.target.kind !== 'project' || !subject.target.runtimeId) return refused
  let input: unknown
  try { input = JSON.parse(body) } catch { return { status: 400, value: { error: 'invalid-request' } } }
  const parsed = request.safeParse(input)
  if (!parsed.success || (parsed.data.runtimeId && (parsed.data.offset !== undefined || parsed.data.plugin))) {
    return { status: 400, value: { error: 'invalid-request' } }
  }
  const { sessionId, scopeId } = parsed.data
  async function operator() {
    if (!await caller.runtimeCurrent() || !await caller.stewardTarget(subject.projectInternalId)) return null
    const scope = await execution.authorize(subject, { sessionId, scopeId, capability: 'execute' })
    if (scope.scopeId !== scopeId || scope.unverifiedHistory || scope.actors.length !== 1
      || !scope.primaryActorUserId || scope.primaryActorUserId !== scope.actors[0]!.userId) return null
    const user = await services.users.getById(scope.primaryActorUserId)
    return user?.role === 'admin' && user.status === 'active' ? user : null
  }
  const { runtimeId, plugin, offset = 0 } = parsed.data
  const admin = await operator()
  if (!admin) return refused
  const rows = await services.management.inventory(admin)
  const adminPath = '/admin/computers/' + caller.nodeId + '/plugins' + (runtimeId ? '?runtime=' + runtimeId : '')
  const sample = services.nodeSample?.()
  const currentNodeSample = sample?.reason === 'credits-or-unregistered'
    ? { ...sample, reason: 'no-pressure-warning' } : sample
  const overview = inventoryOverview(rows)
  const base = { scope: 'local-node', checkedAt: new Date().toISOString(), currentNodeSample, adminPath, overview }
  const inspect = async (row: PluginInventorySpaceRow): Promise<ProfileComparison | { profile: 'fixed' }> => {
    const { steward, kind, id, runtimeId } = row.target
    if (steward) return { profile: 'fixed' }
    if (!runtimeId) return { profile: 'unknown' }
    try {
      return compareProfile(row, await services.management.state(admin, { kind, id, runtimeId }))
    } catch {
      // An unavailable profile is not evidence that the files match. Never forward a filesystem error.
      return { profile: 'unknown' }
    }
  }
  let value
  if (plugin) {
    value = { ...base, ...findPlugins(rows, plugin, offset) }
  } else if (runtimeId) {
    const row = rows.find(item => item.target.runtimeId === runtimeId)
    if (!row) return { status: 404, value: { error: 'runtime-unavailable' } }
    value = { ...base, ...summary(row), ...await inspect(row) }
  } else {
    // At most one profile read per call, even if a node has many failed spaces.
    const page = rows.slice(offset, offset + PAGE)
    const first = page.find(row => row.diagnosis.issue === 'runtime' && !row.target.steward)
    const detail = first && await inspect(first)
    value = { ...base, total: rows.length, rows: page.map(row => row === first ? { ...summary(row), ...detail } : summary(row)),
      nextOffset: offset + PAGE < rows.length ? offset + PAGE : null }
  }
  if ((await operator())?.id !== admin.id) return refused
  return { status: 200, value }
}

function inventoryOverview(rows: PluginInventorySpaceRow[]) {
  return {
    spaces: rows.length, currentReports: rows.filter(row => row.diagnosis.report === 'current').length,
    runtimeIssues: rows.filter(row => row.diagnosis.issue === 'runtime').length,
    pluginIssues: rows.filter(row => row.diagnosis.issue === 'plugin').length,
    restartNotices: rows.filter(row => row.diagnosis.report === 'current' && row.inventory?.restartNotice).length,
  }
}

/**
 * Check current administrator, computer and maintenance access on the selected node.
 * @param deps - services of the selected computer.
 * @param actor - authenticated account.
 * @param spaceId - reserved project on this computer.
 * @returns whether this operator can use the computer's online maintenance actions.
 */
export async function canManageSteward(deps: GatewayDeps, actor: import('./auth.ts').UserRow, spaceId: number | undefined) {
  const nodeId = deps.nodeServiceIdentity?.nodeId
  if (!nodeId || !deps.cfg.steward.enabled || spaceId === undefined || actor.role !== 'admin') return false
  const project = await deps.collaboration?.projectForUser(spaceId, actor.id)
  return project?.kind === 'steward' && project.administrator && project.nodeId === nodeId
}

/**
 * Read aggregate evidence for a signed-in operator. No project names, paths, credentials or logs leave the Gateway.
 * @param deps - services of the selected computer.
 * @param actor - authenticated browser account.
 * @returns counts and the first affected Runtime ID, or a refusal before releasing any inventory.
 */
export async function independentDiagnostics(deps: GatewayDeps, actor: import('./auth.ts').UserRow) {
  const nodeId = deps.nodeServiceIdentity?.nodeId
  if (!nodeId || !deps.cfg.steward.enabled || !deps.cfg.steward.rescueUrls?.has(nodeId)
    || !deps.pluginManagement || !deps.collaboration || !deps.projects.stewardProject) {
    return { status: 503, value: { error: 'steward-unavailable' } }
  }
  const space = await deps.projects.stewardProject()
  const qualified = () => canManageSteward(deps, actor, space?.id)
  const refused = { status: 403, value: { error: 'diagnostics-forbidden' } }
  if (!await qualified()) return refused
  const rows = (await deps.pluginManagement.inventory(actor)).filter(row => !row.target.steward)
  if (!await qualified()) return refused
  const first = rows.find(row => row.diagnosis.issue === 'runtime') ?? rows.find(row => row.diagnosis.issue === 'plugin')
  return { status: 200, value: { scope: 'local-node', nodeId, checkedAt: new Date().toISOString(),
    overview: inventoryOverview(rows), firstAffected: first?.target.runtimeId } }
}
