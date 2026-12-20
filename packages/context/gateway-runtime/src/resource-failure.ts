/** Classify only coordinator-owned observations. Model transport errors never enter this module. */
import { ResourceAdmissionError, type ResourceAdmissionDetail, type ResourceOperationId } from '@deepseek-ai/dsh-resource-budget'
import {
  RESOURCE_BLOCKER_HEADER, RESOURCE_PRESSURE_HEADER, RESOURCE_UNRESERVED_HEADER, type ResourceStatus,
} from '@deepseek-ai/dsh-resource-budget/wire'

type Refusal = Extract<ResourceStatus, { state: 'refused' }>['reason']

const messages = {
  'queue-full': 'The node resource queue is full. Try again later.',
  'user-queue-full': 'Your resource queue is full. Wait for another request to finish.',
  'project-queue-full': 'The project resource queue is full. Try again later.',
  'queue-bytes': 'The resource metadata queue is full. Try again later.',
  'nested-capacity': 'This session or a parent session still holds a permit and no fresh capacity is available. Try again later.',
  'authority-unavailable': 'Execution permission could not be confirmed. Refresh and check your access.',
  'previous-uncertain': 'A call in this session or a parent session has not confirmed cleanup. Wait before retrying or contact an administrator.',
} satisfies Record<Refusal | 'previous-uncertain', string>

/** Validated per-operation diagnostics. Batch observations cannot identify individual blockers. */
export interface AdmissionObservation {
  blocker?: 'active' | 'uncertain' | 'both'
  pressure?: 'memory' | 'cpu' | 'event-loop' | 'stale' | 'exhausted' | 'unavailable'
  unreserved?: true
}

/**
 * Read optional hints from a single-operation exchange. Unknown hints leave the base protocol intact.
 * @param headers - authenticated Gateway response headers.
 * @returns recognized diagnostics and any explicit absence of a reservation.
 */
export function admissionObservation(headers: Headers): AdmissionObservation {
  const blocker = headers.get(RESOURCE_BLOCKER_HEADER)
  const pressure = headers.get(RESOURCE_PRESSURE_HEADER)
  return {
    ...(blocker === 'active' || blocker === 'uncertain' || blocker === 'both' ? { blocker } : {}),
    ...(pressure === 'memory' || pressure === 'cpu' || pressure === 'event-loop' || pressure === 'stale'
      || pressure === 'exhausted' || pressure === 'unavailable' ? { pressure } : {}),
    ...(headers.get(RESOURCE_UNRESERVED_HEADER) === '1' ? { unreserved: true } : {}),
  }
}

/**
 * Explain a refused operation without assuming a previous call was cancelled.
 * @param reason - coordinator refusal.
 * @param observation - evidence from the same registration.
 * @param operationId - provider's operation identifier.
 * @returns failure before execution with its specific cause.
 */
export function refusal(reason: Refusal, observation: AdmissionObservation, operationId: ResourceOperationId): ResourceAdmissionError {
  const detailReason = reason === 'nested-capacity' && (observation.blocker === 'uncertain' || observation.blocker === 'both')
    ? 'previous-uncertain' : reason
  return new ResourceAdmissionError('refused', messages[detailReason], { detailReason, operationId })
}

/** HTTP failures retain the status for exact-operation recovery without exposing server diagnostics. */
export class ResourceHttpError extends ResourceAdmissionError {
  constructor(readonly status: number, readonly code: string, operationId?: ResourceOperationId) {
    const database = code === 'resource-database-busy' || code === 'resource-db-timeout' || code === 'DB_CHECKOUT_QUEUE_FULL'
    const authority = code === 'execution-forbidden' || code === 'execution-not-found'
    const detailReason: ResourceAdmissionDetail | undefined = database ? 'database-busy' : authority ? 'authority-unavailable' : undefined
    super(authority ? 'refused' : 'unavailable',
      database ? 'The resource database is busy. Try again later.'
        : authority ? messages['authority-unavailable'] : 'Resource coordination is unavailable. Try again later.',
      { ...(detailReason === undefined ? {} : { detailReason }), ...(operationId === undefined ? {} : { operationId }) })
  }
}

/** A local deadline or failed HTTP exchange can leave the original registration committed. */
export class ResourceTransportError extends ResourceAdmissionError {
  constructor(timeout: boolean, cause: unknown, operationId?: ResourceOperationId) {
    super('unavailable', timeout ? 'Resource coordination timed out. Try again later.'
      : 'The resource coordinator could not be reached. Try again later.',
    { cause, ...(timeout ? { detailReason: 'timeout' } : {}), ...(operationId === undefined ? {} : { operationId }) })
  }
}
