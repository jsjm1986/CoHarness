/** Bounded admission messages shared by remote resource providers and their coordinator. @module */
import { z } from 'zod'
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { ResourceOperationId } from './types.ts'

const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const delay = positive.max(2_147_483_647)
const operationId = z.uuid().transform(value => value.toLowerCase() as ResourceOperationId)
const sessionId = z.string().min(1).max(512).transform(value => value as Branded<'SessionId'>)

/** Maximum encoded request/response bytes on the resource protocol. */
export const RESOURCE_MESSAGE_MAX_BYTES = 64 * 1024
/** Maximum exact operation references in one status poll. */
export const RESOURCE_POLL_MAX_OPERATIONS = 512
/** Optional internal JSON tuple of handler bearer, authority and transaction durations in milliseconds. */
export const RESOURCE_PHASE_TIMING_HEADER = 'x-dsh-resource-phases-ms'
/** Optional internal JSON tuple of initial bearer and write admission durations in milliseconds. */
export const RESOURCE_INGRESS_TIMING_HEADER = 'x-dsh-resource-ingress-ms'
/** A status caller requests qualification of one exact model reservation. */
export const RESOURCE_ACTIVE_MODEL_CHECK_HEADER = 'x-dsh-active-model-check'
/** Value "1" marks an active personal model grant whose scope was checked after reservation in the same transaction. */
export const RESOURCE_QUALIFIED_GRANT_HEADER = 'x-dsh-resource-qualified-grant'
/** An opaque coordinator revision for one exact, queued personal model status exchange. */
export const RESOURCE_CHANGE_CURSOR_HEADER = 'x-dsh-resource-change-cursor'
/** Optional observed time from durable queue insertion to grant, in milliseconds. */
export const RESOURCE_GRANT_AGE_HEADER = 'x-dsh-resource-grant-queue-ms'
/** Exact Session lineage occupancy observed by the refusing transaction. */
export const RESOURCE_BLOCKER_HEADER = 'x-dsh-resource-blocker'
/** Node credit observation associated with admission, without caller identities. */
export const RESOURCE_PRESSURE_HEADER = 'x-dsh-resource-pressure'
/** A refused registration consumed its sequence without reserving any capacity. */
export const RESOURCE_UNRESERVED_HEADER = 'x-dsh-resource-unreserved'
/** Optional duration in milliseconds spent waiting for a change inside a status exchange. */
export const RESOURCE_CHANGE_WAIT_TIMING_HEADER = 'x-dsh-resource-change-wait-ms'

/**
 * Identify the two remote admission exchanges sampled by managed model diagnostics.
 * @param pathname - parsed internal request pathname.
 * @param method - HTTP request method.
 * @returns whether the exchange can submit or observe a resource reservation.
 */
export function isResourceAdmissionRequest(pathname: string, method: string | undefined): boolean {
  return method === 'POST' && (pathname === '/internal/runtime/resources/request' || pathname === '/internal/runtime/resources/statuses')
}

/** Durable deployment limits, read under the coordinator's node lock. */
export const resourcePolicySchema = z.object({
  sampleMs: delay, staleMs: delay, cpuTarget: z.number().positive().max(1),
  eventLoopTargetMs: positive, linuxMemoryReserveRatio: z.number().positive().max(1),
  maxQueued: positive, maxQueuedPerUser: positive, maxQueuedPerProject: positive,
  maxQueuedBytes: positive, maxWaitMs: delay,
}).strict().refine(value => value.staleMs > value.sampleMs
  && value.maxQueuedPerUser <= value.maxQueued && value.maxQueuedPerProject <= value.maxQueued,
'resource freshness and per-owner queues must fit the node policy')

/** An operation identity remains stable across registration retries and completion reports. */
export const resourceOperationSchema = z.object({ sequence: positive, requestId: operationId }).strict()

/** Origin references contain no caller-selected actor or project identifiers. */
export const resourceOriginSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session'), sessionId,
    scopeId: z.uuid().transform(value => value.toLowerCase() as Branded<'ExecutionScopeId'>).optional() }).strict(),
  z.object({ kind: z.literal('principal'), assertion: z.string().min(1).max(16 * 1024) }).strict(),
  z.object({ kind: z.literal('runtime') }).strict(),
])

/** One bounded, serial registration before dispatching a model request or process. */
export const resourceRequestSchema = resourceOperationSchema.extend({
  kind: z.enum(['model', 'process']), origin: resourceOriginSchema,
}).strict()

/** Polling returns accounting state; an active permit does not grant execution authority. */
export const resourceStatusSchema = z.discriminatedUnion('state', [
  z.object({ state: z.enum(['queued', 'active', 'uncertain', 'closed']) }).strict(),
  z.object({ state: z.literal('refused'), reason: z.enum([
    'queue-full', 'user-queue-full', 'project-queue-full', 'queue-bytes', 'nested-capacity', 'authority-unavailable',
  ]) }).strict(),
])

/** Batch size is a protocol limit independent of deployment queue capacity. */
export const resourceStatusesSchema = z.object({ operations: z.array(resourceOperationSchema).max(RESOURCE_POLL_MAX_OPERATIONS) }).strict()

const errorCode = z.string().min(1).max(128)
/** Error recovery uses a bounded code while discarding diagnostic fields. */
export const resourceErrorSchema = z.object({
  error: z.union([errorCode, z.object({ code: errorCode }).transform(value => value.code)]),
})

/** Only exact-owner completion reports may retire a reservation. */
export const resourceFinishSchema = resourceOperationSchema.extend({
  outcome: z.enum(['quiescent', 'not-started', 'uncertain']),
}).strict()

/** The coordinator acknowledges a committed completion with an empty JSON object. */
export const resourceFinishAckSchema = z.object({}).strict()

/** Registration returns the committed policy and next sequence without resetting active work. */
export const resourceRegistrationSchema = z.object({ nextSequence: positive, policy: resourcePolicySchema }).strict()

/** Captured resource origin, distinct from execution permission. */
export type ResourceOrigin = z.infer<typeof resourceOriginSchema>
/** One remote resource request after wire validation. */
export type ResourceWireRequest = z.infer<typeof resourceRequestSchema>
/** Committed remote admission policy, including queue and observation bounds. */
export type ResourcePolicy = z.infer<typeof resourcePolicySchema>
/** Accounting state of one exact operation; execution authorization is separate. */
export type ResourceStatus = z.infer<typeof resourceStatusSchema>

const sharedId = z.uuid().transform(value => value as Branded<'SharedReservationId'>)
const sharedScope = { sessionId, scopeId: z.uuid() }

/** A single position covers all execution-target and resource-name digests. */
export const sharedReservationSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('queue'), ...sharedScope, keys: z.array(z.string().regex(/^[0-9a-f]{64}$/u)).min(1) }),
  z.strictObject({ action: z.literal('observe'), ...sharedScope, id: sharedId,
    phase: z.enum(['confirm', 'waiting', 'held']), waitMs: z.number().int().min(0).max(2_147_483_647) }),
])
/** Private queue receipt, also the complete release request. */
export const sharedReceiptSchema = z.strictObject({ id: sharedId })
/** Queue feedback contains no peer, project or resource identifiers. */
export const sharedObservationSchema = z.strictObject({ held: z.boolean(), contended: z.boolean() })
/** Completion acknowledges removal or an already absent reservation. */
export const sharedFinishAckSchema = z.strictObject({ released: z.literal(true) })
