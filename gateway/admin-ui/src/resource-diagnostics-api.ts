/** Browser checks for a computer-scoped admission reading and its generation-specific controls. */
import { z } from 'zod'
import type { ResourceDiagnosticsCursor, ResourceDiagnosticsPage, ResourceReservation } from '../../src/resource-diagnostics.ts'
import type { ReviewedRuntime } from '../../src/runtime-catalog.ts'
import { adminRequest, AdminRequestError, type RuntimeId, type RuntimeNodeId } from './api.ts'

const count = z.int().nonnegative()
const duration = z.number().nonnegative()
const ratio = z.number().min(0).max(1)
const counts = z.object({ queued: count, active: count, uncertain: count })
const pageSchema = z.object({
  nodeId: z.guid().transform(id => id as RuntimeNodeId),
  nodeName: z.string(),
  credits: count,
  reason: z.enum(['memory', 'cpu', 'event-loop', 'stale', 'exhausted', 'unavailable']).nullable(),
  sample: z.object({
    cpu: ratio, eventLoopMs: duration, memory: z.enum(['normal', 'warning', 'critical']),
    memoryAvailableRatio: ratio.optional(), ageMs: duration,
  }).nullable(),
  limits: z.object({
    cpuTarget: ratio, eventLoopTargetMs: duration, linuxMemoryReserveRatio: ratio, staleMs: duration,
    maxWaitMs: duration, uncertainWarningMs: duration,
  }),
  totals: counts,
  rejected: count,
  rejections: z.partialRecord(z.enum(['nested-capacity', 'queue-full', 'user-queue-full', 'project-queue-full', 'queue-bytes']), count),
  owners: z.array(counts.extend({
    runtimeId: z.guid().transform(id => id as RuntimeId).nullable(),
    kind: z.enum(['user', 'project', 'gateway']), ownerId: count, name: z.string().nullable(),
    generation: count, restartable: z.boolean(),
    oldestQueuedMs: duration.nullable(), oldestActiveMs: duration.nullable(), oldestUncertainMs: duration.nullable(),
  })),
  reservations: z.array(z.object({
    sequence: count, operationId: z.string().nullable().transform(id => id as ResourceReservation['operationId']),
    kind: z.enum(['model', 'process']), sessionId: z.string().nullable().transform(id => id as ResourceReservation['sessionId']),
    state: z.enum(['queued', 'active', 'uncertain']), ageMs: duration, uncertainMs: duration.nullable(),
  })),
  nextCursor: z.string().min(1).transform(value => value as ResourceDiagnosticsCursor).nullable(),
}) satisfies z.ZodType<ResourceDiagnosticsPage>

/**
 * @param nodeId - computer from the committed route or local deployment context.
 * @param query - opaque page continuation and optional exact Runtime generation to inspect.
 * @param signal - cancelled on navigation, collapse or superseding reads.
 * @returns one validated page belonging to this computer. Mismatched pages never supply restart targets.
 */
export async function getResourceDiagnostics(nodeId: RuntimeNodeId,
  query: { cursor?: ResourceDiagnosticsCursor; runtime?: ReviewedRuntime }, signal: AbortSignal): Promise<ResourceDiagnosticsPage> {
  const params = new URLSearchParams()
  if (query.cursor !== undefined) params.set('cursor', query.cursor)
  if (query.runtime !== undefined) {
    params.set('runtimeId', query.runtime.id)
    params.set('generation', String(query.runtime.generation))
  }
  const url = '/admin/api/performance/resources' + (params.size ? '?' + params.toString() : '')
  const result = pageSchema.safeParse(await adminRequest<unknown>(url, { cache: 'no-store', signal }, 'computer'))
  if (!result.success || result.data.nodeId !== nodeId) throw new AdminRequestError(502, 'resource-diagnostics-invalid')
  return result.data
}
