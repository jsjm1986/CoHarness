/** Browser-safe administrator views of the selected computer's resource coordinator. */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { RuntimeId, RuntimeNodeId } from './runtime-catalog.ts'

/** One page of a node's current reservations, ordered within a single query scope. */
export type ResourceDiagnosticsCursor = Branded<'ResourceDiagnosticsCursor'>

/** The node's current impediment to new starts, or null while credits are available. */
export type ResourcePressureReason = 'memory' | 'cpu' | 'event-loop' | 'stale' | 'exhausted' | 'unavailable'

/** Disjoint counts. Active excludes calls whose termination cannot be confirmed. */
export interface ResourceCounts {
  queued: number
  active: number
  uncertain: number
}

/** One owner generation. Gateway jobs and legacy records without a Runtime cannot be restarted. */
export interface ResourceOwnerSummary extends ResourceCounts {
  runtimeId: RuntimeId | null
  kind: 'user' | 'project' | 'gateway'
  ownerId: number
  name: string | null
  generation: number
  restartable: boolean
  oldestQueuedMs: number | null
  oldestActiveMs: number | null
  /** Null if none, or when the earliest transition predates recording. */
  oldestUncertainMs: number | null
}

/** A reservation on one exact Runtime generation. The Session ID is opaque. */
export interface ResourceReservation {
  sequence: number
  operationId: Branded<'ResourceOperationId'> | null
  kind: 'model' | 'process'
  sessionId: Branded<'SessionId'> | null
  state: 'queued' | 'active' | 'uncertain'
  ageMs: number
  /** Measured from the first uncertainty report. Null if unavailable or in another state. */
  uncertainMs: number | null
}

/** Node facts and one bounded page of owner totals or individual reservations. */
export interface ResourceDiagnosticsPage {
  nodeId: RuntimeNodeId
  nodeName: string
  credits: number
  reason: ResourcePressureReason | null
  sample: {
    cpu: number
    eventLoopMs: number
    memory: 'normal' | 'warning' | 'critical'
    memoryAvailableRatio?: number
    ageMs: number
  } | null
  limits: {
    cpuTarget: number
    eventLoopTargetMs: number
    linuxMemoryReserveRatio: number
    staleMs: number
    maxWaitMs: number
    uncertainWarningMs: number
  }
  totals: ResourceCounts
  /** All SQL refusals, including those before per-reason counts were available. */
  rejected: number
  rejections: Partial<Record<'nested-capacity' | 'queue-full' | 'user-queue-full' | 'project-queue-full' | 'queue-bytes', number>>
  owners: ResourceOwnerSummary[]
  reservations: ResourceReservation[]
  nextCursor: ResourceDiagnosticsCursor | null
}
