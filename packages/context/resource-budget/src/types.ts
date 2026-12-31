/** Node resource kinds, ownership and quiescence obligations. */
import type { Branded } from '@deepseek-ai/dsh-brand'

/** Local execution resource classes; terminals consume process permits. */
export type ResourceKind = 'model' | 'process'

/** Provider-generated operation UUID; retries retain it across transport uncertainty. */
export type ResourceOperationId = Branded<'ResourceOperationId'>

/** Select execution attribution without supplying a user or project identity. */
export type ResourceOriginIntent = 'execution' | 'interactive' | 'infrastructure'

/** One admitted resource whose accounting survives transport failure. */
export interface ResourceLease {
  /** Provider-generated operation UUID for correlating resource-admission diagnostics, when exposed. */
  readonly operationId?: ResourceOperationId
  /** Caller or provider cancellation, including after uncertain cleanup; owners still report its actual outcome. */
  readonly signal: AbortSignal
  /**
   * Report proven execution quiescence. Occupation stays reserved until the provider confirms delivery.
   * @param options - permit provider-owned asynchronous acknowledgement after a completed model stream.
   * @returns once delivered or handed to a provider that joins delivery at shutdown.
   */
  release(options?: { readonly deferAcknowledgement: boolean }): Promise<void>
  /** Report unconfirmed cleanup; occupation and cancellation remain until actual completion. */
  uncertain(): Promise<void>
}

/** Consumer metadata; the provider resolves verified actor and project facts. */
export interface ResourceRequest {
  readonly kind: ResourceKind
  readonly signal?: AbortSignal
  readonly sessionId?: Branded<'SessionId'>
  /** Execution is the Session default; terminals select interactive ownership and maintenance selects infrastructure. */
  readonly origin?: ResourceOriginIntent
}

/** One scheduled input with its execution target and verified originating scope. */
export interface SharedResourceRequest {
  readonly sessionId: Branded<'SessionId'>
  readonly scopeId: Branded<'ExecutionScopeId'>
  readonly sshTarget?: number
  readonly resources: readonly string[]
  readonly signal: AbortSignal
}

/** Exclusive ownership of an entire set until the consumer confirms quiescence. */
export interface SharedResourceLease {
  readonly waited: boolean
  readonly contended: boolean
  /**
   * @param notify - report the first competing request without disclosing its source.
   * @returns when notified, released or disconnected permanently.
   */
  watch(notify: () => void): Promise<void>
  /** Confirm quiescence. The provider owns acknowledgment and transient retries. */
  release(): void
}
