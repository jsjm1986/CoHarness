/** Provider-specific JSON and contribution types for DeepSeek request extensions. */

/** Lossless JSON value accepted by the DeepSeek request body. */
export type DeepSeekLlmApiJson =
  | null
  | boolean
  | number
  | string
  | DeepSeekLlmApiJson[]
  | { [key: string]: DeepSeekLlmApiJson }

/**
 * Merge-extensible table of top-level DeepSeek request extension fields.
 * Contributor packages declaration-merge the field they own.
 */
export interface DeepSeekLlmApiExtensionMap {}

/** Exact serialized request facts visible to extension providers. */
export interface DeepSeekLlmApiExtensionRequest {
  /** Base DeepSeek request body before extension fields are merged. */
  readonly body: Readonly<Record<string, DeepSeekLlmApiJson>>
  /** Session identity carried by the model request, when present. */
  readonly sessionId?: string
  /** Resolved provider endpoint, when the adapter can identify it. */
  readonly endpoint?: string
  /** Auxiliary request classification, when present. */
  readonly purpose?: 'compaction' | 'session-title' | 'auto-review' | 'memory' | 'session-handoff' | 'web-search' | 'image-generation' | 'translation' | 'timeline-report'
  /** Cancellation for request preparation; providers must stop promptly after abort. */
  readonly signal: AbortSignal
}

/** One prepared field value and its optional post-2xx commit. */
export interface PreparedDeepSeekLlmApiExtension<T extends DeepSeekLlmApiJson> {
  /** Detached value merged under the provider's registered field. */
  readonly value: T
  /** Check revocable authorization immediately before dispatch. Omit for unconditional fields.
   * @returns whether this field can still be sent.
   */
  canSend?(): boolean
  /** Commit state that depends on confirmed provider acceptance. */
  accept?(): void | Promise<void>
}

/** Provider registered under one key of {@link DeepSeekLlmApiExtensionMap}. */
export interface DeepSeekLlmApiExtensionProvider<T extends DeepSeekLlmApiJson> {
  /**
   * Prepare one field for an exact serialized request.
   * @param request - immutable base request facts.
   * @returns the prepared field, or `undefined` when this request has no value for it.
   */
  prepare(
    request: DeepSeekLlmApiExtensionRequest,
  ): PreparedDeepSeekLlmApiExtension<T> | undefined | Promise<PreparedDeepSeekLlmApiExtension<T> | undefined>
}

/** All fields prepared for one request plus their joint acceptance transaction. */
export interface PreparedDeepSeekLlmApiExtensions {
  /** Detached top-level fields to merge into the base request. */
  readonly fields: Readonly<Partial<DeepSeekLlmApiExtensionMap>>
  /**
   * Freeze the subset still authorized for immediate transport, with its own acceptance.
   * Absent for providers that supply a fixed set of fields.
   * @returns the original transaction or one excluding revoked fields.
   */
  forDispatch?(): PreparedDeepSeekLlmApiExtensions
  /**
   * Commit every captured provider after HTTP 2xx. Repeated calls join the same settlement.
   * @returns fulfillment after every commit succeeds.
   */
  accept(): Promise<void>
}
