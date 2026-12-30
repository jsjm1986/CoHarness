/** Node-wide permits held through execution quiescence. @module @deepseek-ai/dsh-resource-budget */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { ResourceRequest, ResourceLease, ResourceOperationId, SharedResourceRequest, SharedResourceLease } from './types.ts'
export type { ResourceKind, ResourceOperationId, ResourceOriginIntent, ResourceRequest, ResourceLease, SharedResourceRequest, SharedResourceLease } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    resourceBudget: ResourceBudget
    /** Managed execution cannot bypass admission when its provider is absent. */
    resourceBudgetRequired: boolean
  }
}

/** Specific causes shared by admission providers, the SDK bridge and model failure reporting. */
export const RESOURCE_ADMISSION_DETAILS = Object.freeze([
  'queue-full', 'user-queue-full', 'project-queue-full', 'runtime-queue-full', 'queue-bytes', 'metadata-too-large',
  'nested-capacity', 'previous-uncertain', 'host-pressure', 'authority-unavailable', 'uncertain',
  'timeout', 'database-busy', 'accounting-unconfirmed', 'accounting-failed',
] as const)

/** Machine-readable explanation within an existing admission category. */
export type ResourceAdmissionDetail = typeof RESOURCE_ADMISSION_DETAILS[number]

/** Admission failed before execution; retained accounting is never evidence of quiescence. */
export class ResourceAdmissionError extends Error {
  /** Specific failure observed by the provider, if the exchange identified one. */
  readonly detailReason: ResourceAdmissionDetail | undefined
  /** Provider-assigned operation for correlating diagnostics, when available. */
  readonly operationId: ResourceOperationId | undefined
  /** Retrying admission is appropriate after a wait. Replaying a whole turn requires a separate decision. */
  readonly retryable: boolean

  /**
   * @param reason - stable failure category.
   * @param message - credential-free diagnostic.
   * @param options - original failure, specific cause and provider operation when assigned.
   */
  constructor(readonly reason: 'unavailable' | 'cancelled' | 'expired' | 'refused', message: string,
    options?: ErrorOptions & { detailReason?: ResourceAdmissionDetail; operationId?: ResourceOperationId }) {
    super(message, options)
    this.name = 'ResourceAdmissionError'
    this.detailReason = options?.detailReason
    this.operationId = options?.operationId
    this.retryable = reason !== 'cancelled' && !(reason === 'refused' && this.detailReason === undefined)
      && this.detailReason !== 'accounting-failed' && this.detailReason !== 'accounting-unconfirmed'
      && this.detailReason !== 'previous-uncertain'
      && this.detailReason !== 'uncertain' && this.detailReason !== 'authority-unavailable'
      && this.detailReason !== 'metadata-too-large'
  }
}

/** Provider-owned node budget; standalone compositions may omit this service. */
export abstract class ResourceBudget extends Service {
  constructor(ctx: Context) {
    if (new.target === ResourceBudget) throw new Error('resource-budget requires a concrete provider')
    super(ctx, 'resourceBudget')
  }
  /**
   * Wait for one bounded, fairly scheduled reservation before execution.
   * @param request - resource, cancellation and optional executing Session.
   * @returns a permit retained until the caller proves execution quiescence.
   * @throws when admission is refused, canceled, expired or unavailable.
   */
  abstract acquire(request: ResourceRequest): Promise<ResourceLease>
  /**
   * Reserve named resources on the managed computer without spending model or process credits.
   * @param request - originating Session, scope, execution target and complete set of names.
   * @returns a grant held through turn and job settlement. Providers without this capability omit it.
   */
  reserveShared?(request: SharedResourceRequest): Promise<SharedResourceLease>
}

/**
 * Resolve resource admission without treating a withdrawn managed provider as independent execution.
 * @param ctx - actual consumer Context.
 * @returns the provider, or absence in an independent composition.
 */
export function resourceBudgetOf(ctx: Context): ResourceBudget | undefined {
  const budget = ctx.get('resourceBudget')
  if (budget === undefined && ctx.get('resourceBudgetRequired') === true) {
    throw new ResourceAdmissionError('unavailable', 'Managed execution requires its resource admission provider.')
  }
  return budget
}
export default ResourceBudget
