/** Read-only, node-local resource accounting for administrators. */
import { z } from 'zod'
import type { UserRow } from '../auth.ts'
import { nodeUuidSchema } from '../node-access.ts'
import type {
  ResourceDiagnosticsCursor, ResourceDiagnosticsPage, ResourceOwnerSummary, ResourceReservation,
} from '../resource-diagnostics.ts'
import { RuntimeCatalogError, type RuntimeCatalogLimits } from '../runtime-catalog.ts'
import type { Queryable } from './database.ts'
import type { PostgresRuntimeContext } from './runtime-context.ts'

type NodeFacts = Omit<ResourceDiagnosticsPage, 'owners' | 'reservations' | 'nextCursor'>
type Context = Pick<PostgresRuntimeContext, 'organizationId' | 'nodeId'> & { pool: Queryable }
const ownerKey = z.tuple([z.enum(['gateway', 'project', 'user']), z.int().nonnegative(), z.int().nonnegative()])
const sequenceKey = z.int().positive()
type Key = z.infer<typeof ownerKey> | number

function cursorFor(scope: readonly unknown[], after: Key): ResourceDiagnosticsCursor {
  return Buffer.from(JSON.stringify([...scope, after])).toString('base64url') as ResourceDiagnosticsCursor
}

function continuation(cursor: string | null, scope: readonly unknown[], detail: boolean): Key | undefined {
  if (cursor === null) return
  const invalid = new RuntimeCatalogError(400, 'runtime-catalog/invalid-cursor')
  if (cursor.length > 512) throw invalid
  let value: unknown
  try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) }
  catch { throw invalid }
  const after = (detail ? sequenceKey : ownerKey).safeParse(Array.isArray(value) ? value.at(-1) : null)
  if (!after.success || cursorFor(scope, after.data) !== cursor) throw invalid
  return after.data
}

const counts = `count(*) FILTER (WHERE q.state='queued') queued,
  count(*) FILTER (WHERE q.state='active') active,
  count(*) FILTER (WHERE q.state='uncertain') uncertain`
const identity = `(q.organization_id,q.node_id,q.runtime_kind,q.runtime_public_id,q.generation)
  =(r.organization_id,r.node_id,r.runtime_kind,r.runtime_public_id,r.generation)`
const elapsed = (field: string) => `CASE WHEN ${field} IS NOT NULL
  THEN greatest(0,floor(extract(epoch FROM statement_timestamp()-${field})*1000)) END`

// Limit owners before joining names and measuring their work. Closing or recycling an assignment
// never makes an earlier generation an eligible restart target.
const ownerRows = `owners AS MATERIALIZED (
  SELECT r.* FROM harness.node_resource_runtimes r JOIN policy USING(organization_id,node_id)
  WHERE ($6::text IS NULL OR (r.runtime_kind,r.runtime_public_id,r.generation)>($6,$7::bigint,$8::bigint))
    AND (r.runtime_kind<>'gateway' OR EXISTS(SELECT FROM harness.node_resource_requests q WHERE ${identity}))
  ORDER BY r.runtime_kind,r.runtime_public_id,r.generation LIMIT $4
), entries AS (
  SELECT r.runtime_id "runtimeId", r.runtime_kind kind, r.runtime_public_id "ownerId", r.generation,
    CASE WHEN b.project_id IS NOT NULL THEN '#'||p.public_id::text
      ELSE COALESCE(NULLIF(u.display_name,''),u.username::text,p.name::text) END name,
    (i.observed_state='ready' AND i.desired_state='running' AND i.stop_reason IS NULL
      AND i.provisioning_state='ready' AND a.retired_at IS NULL
      AND COALESCE(u.public_id,p.public_id)=r.runtime_public_id) IS TRUE restartable,
    work.queued,work.active,work.uncertain,
    ${elapsed('work.queued_at')} "oldestQueuedMs", ${elapsed('work.active_at')} "oldestActiveMs",
    ${elapsed('work.uncertain_at')} "oldestUncertainMs"
  FROM owners r
  CROSS JOIN LATERAL (
    SELECT ${counts}, min(q.created_at) FILTER(WHERE q.state='queued') queued_at,
      min(q.granted_at) FILTER(WHERE q.state='active') active_at,
      CASE WHEN NOT bool_or(q.uncertain_since IS NULL) FILTER(WHERE q.state='uncertain')
        THEN min(q.uncertain_since) FILTER(WHERE q.state='uncertain') END uncertain_at
    FROM harness.node_resource_requests q WHERE ${identity}
  ) work
  LEFT JOIN harness.runtime_environments a ON a.organization_id=r.organization_id AND a.id=r.runtime_id
    AND a.node_id=r.node_id AND a.owner_kind=r.runtime_kind
  LEFT JOIN harness.instances i ON i.organization_id=a.organization_id AND i.runtime_id=a.id
    AND i.assigned_node_id=r.node_id AND i.generation=r.generation
  LEFT JOIN harness.users u ON a.owner_kind='user' AND u.id=a.owner_id AND u.organization_id=r.organization_id AND u.deleted_at IS NULL
  LEFT JOIN harness.projects p ON a.owner_kind='project' AND p.id=a.owner_id AND p.organization_id=r.organization_id
  LEFT JOIN harness.project_content_placement b ON b.organization_id=r.organization_id AND b.runtime_id=r.runtime_id
)`

const reservationRows = `owners AS MATERIALIZED (
  SELECT r.* FROM harness.node_resource_runtimes r JOIN policy USING(organization_id,node_id)
  WHERE r.runtime_id=$6::uuid AND r.generation=$7::bigint
), entries AS (
  SELECT q.sequence,q.operation_id "operationId",q.kind,q.session_id "sessionId",q.state,
    ${elapsed('q.created_at')} "ageMs",${elapsed('q.uncertain_since')} "uncertainMs"
  FROM owners r JOIN harness.node_resource_requests q ON ${identity}
  WHERE q.sequence>$8::bigint ORDER BY q.sequence LIMIT $4
)`

function pageSql(detail: boolean): string {
  return `WITH actor AS MATERIALIZED (
    SELECT u.id FROM harness.users u
    JOIN harness.organizations o ON o.id=u.organization_id AND o.status='active'
    JOIN harness.memberships m ON m.organization_id=u.organization_id AND m.user_id=u.id AND m.status='active'
    WHERE u.organization_id=$1 AND u.public_id=$3 AND u.status='active' AND u.deleted_at IS NULL AND m.role='admin'
  ), policy AS MATERIALIZED (
    SELECT s.*,n.name node_name,harness.resource_credit_reason(s,statement_timestamp()) reason
    FROM harness.node_resource_state s JOIN harness.compute_nodes n ON n.organization_id=s.organization_id AND n.id=s.node_id
    CROSS JOIN actor WHERE s.organization_id=$1 AND s.node_id=$2
  ), ${detail ? reservationRows : ownerRows}
  SELECT EXISTS(SELECT FROM actor) authorized, EXISTS(SELECT FROM owners) found,
    (SELECT jsonb_build_object(
      'nodeId',s.node_id,'nodeName',s.node_name,'reason',s.reason,'credits',CASE WHEN s.reason IS NULL THEN s.credits ELSE 0 END,
      'sample',CASE WHEN s.sampled_at IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
        'cpu',s.pressure->'cpu','eventLoopMs',s.pressure->'eventLoopMs','memory',s.pressure->'memory',
        'memoryAvailableRatio',s.pressure->'memoryAvailableRatio','ageMs',${elapsed('s.sampled_at')})) END,
      'limits',jsonb_build_object('cpuTarget',s.limits->'cpuTarget','eventLoopTargetMs',s.limits->'eventLoopTargetMs',
        'linuxMemoryReserveRatio',s.limits->'linuxMemoryReserveRatio','staleMs',s.limits->'staleMs',
        'maxWaitMs',s.limits->'maxWaitMs','uncertainWarningMs',$5::int),
      'rejected',s.rejected,'rejections',s.rejections,
      'totals',(SELECT to_jsonb(t) FROM (SELECT ${counts} FROM harness.node_resource_requests q
        WHERE q.organization_id=s.organization_id AND q.node_id=s.node_id) t)
    ) FROM policy s) facts,
    COALESCE((SELECT jsonb_agg(entries ORDER BY ${detail ? 'sequence' : 'kind,"ownerId",generation'}) FROM entries),'[]'::jsonb) entries`
}

function boundedPage<T extends ResourceOwnerSummary | ResourceReservation>(page: ResourceDiagnosticsPage, items: T[],
  rows: T[], key: (row: T) => Key, scope: readonly unknown[], limit: number, maxBytes: number): ResourceDiagnosticsPage {
  const oversized = new RuntimeCatalogError(413, 'runtime-catalog/entry-too-large')
  let bytes = Buffer.byteLength(JSON.stringify(page))
  if (bytes > maxBytes) throw oversized
  for (const row of rows.slice(0, limit)) {
    const next = rows.length > items.length + 1 ? cursorFor(scope, key(row)) : null
    bytes += Buffer.byteLength(JSON.stringify(row)) + (items.length === 0 ? 0 : 1)
    if (bytes + Buffer.byteLength(JSON.stringify(next)) - 'null'.length > maxBytes) {
      if (!items.length) throw oversized
      break
    }
    page.nextCursor = next
    items.push(row)
  }
  return page
}

/** Administrator reads never acquire the scheduler lock, expire queued work or publish a grant. */
export class PostgresResourceDiagnostics {
  /**
   * @param context - selected Gateway's organization and computer.
   * @param limits - row count and complete response byte caps.
   * @param warningMs - configured Runtime cleanup budget, used only to highlight overdue confirmation.
   */
  constructor(private readonly context: Context, private readonly limits: RuntimeCatalogLimits, private readonly warningMs: number) {}

  /**
   * @param actor - authenticated account, checked against current administrator membership in this read.
   * @param query - selected computer, optional exact Runtime generation, and page continuation.
   * @returns node statistics and one bounded page from the same statement.
   */
  async page(actor: UserRow, query: URLSearchParams): Promise<ResourceDiagnosticsPage> {
    const { organizationId, nodeId, pool } = this.context
    const runtimeId = query.get('runtimeId'), generation = query.get('generation')
    const detail = runtimeId !== null
    const invalid = new RuntimeCatalogError(400, 'runtime-catalog/invalid-id')
    for (const key of query.keys()) {
      if (!['dshNode', 'runtimeId', 'generation', 'limit', 'cursor'].includes(key) || query.getAll(key).length !== 1) throw invalid
    }
    if (query.has('dshNode') && query.get('dshNode') !== nodeId) throw new RuntimeCatalogError(400, 'runtime-catalog/target-mismatch')
    if (detail !== (generation !== null) || (detail && !nodeUuidSchema.safeParse(runtimeId).success)
      || (generation !== null && (!/^[1-9]\d*$/u.test(generation) || !Number.isSafeInteger(Number(generation))))) throw invalid
    const size = query.get('limit')
    const limit = size === null ? this.limits.pageSize : Number(size)
    if (size !== null && (!/^[1-9]\d*$/u.test(size) || !Number.isSafeInteger(limit) || limit > this.limits.pageSize)) {
      throw new RuntimeCatalogError(400, 'runtime-catalog/invalid-limit')
    }
    const scope = [1, organizationId, nodeId, actor.id, runtimeId, generation]
    const after = continuation(query.get('cursor'), scope, detail)
    const keys = detail ? [runtimeId, generation, after ?? 0] : Array.isArray(after) ? after : [null, null, null]
    const { rows: [row] } = await pool.query<{
      authorized: boolean; found: boolean; facts: NodeFacts | null; entries: ResourceOwnerSummary[] | ResourceReservation[]
    }>(pageSql(detail), [organizationId, nodeId, actor.id, limit + 1, this.warningMs, ...keys])
    if (!row!.authorized) throw new RuntimeCatalogError(403, 'runtime-catalog/forbidden')
    if (!row!.facts) throw new RuntimeCatalogError(503, 'runtime-catalog/unavailable')
    if (detail && !row!.found) throw new RuntimeCatalogError(404, 'runtime-catalog/not-found')
    const page: ResourceDiagnosticsPage = { ...row!.facts, owners: [], reservations: [], nextCursor: null }
    return detail
      ? boundedPage(page, page.reservations, row!.entries as ResourceReservation[], item => item.sequence, scope, limit, this.limits.maxBytes)
      : boundedPage(page, page.owners, row!.entries as ResourceOwnerSummary[], item => [item.kind, item.ownerId, item.generation], scope, limit, this.limits.maxBytes)
  }
}
