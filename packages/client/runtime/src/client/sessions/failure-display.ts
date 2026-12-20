// Only known, pre-dispatch failures offer a draft. An uncertain request can
// still be running, and an accounting failure can follow a completed call.
const RESOURCE_FAILURES = {
  RESOURCE_SESSION_BUSY: { hint: 'resource.sessionBusy', retryable: true },
  RESOURCE_PREVIOUS_UNCERTAIN: { hint: 'resource.previousUncertain', retryable: false },
  RESOURCE_HOST_PRESSURE: { hint: 'resource.hostPressure', retryable: true },
  RESOURCE_QUEUE_FULL: { hint: 'resource.queueFull', retryable: true },
  RESOURCE_USER_QUEUE_FULL: { hint: 'resource.userQueueFull', retryable: true },
  RESOURCE_PROJECT_QUEUE_FULL: { hint: 'resource.projectQueueFull', retryable: true },
  RESOURCE_QUEUE_BYTES_FULL: { hint: 'resource.queueBytesFull', retryable: true },
  RESOURCE_RUNTIME_QUEUE_FULL: { hint: 'resource.runtimeQueueFull', retryable: true },
  RESOURCE_AUTHORITY_UNAVAILABLE: { hint: 'resource.authorityUnavailable', retryable: false },
  RESOURCE_ADMISSION_TIMEOUT: { hint: 'resource.admissionTimeout', retryable: true },
  RESOURCE_DATABASE_BUSY: { hint: 'resource.databaseBusy', retryable: true },
  RESOURCE_ACCOUNTING_UNCONFIRMED: { hint: 'resource.accountingUnconfirmed', retryable: false },
  RESOURCE_ACCOUNTING_FAILED: { hint: 'resource.accountingFailed', retryable: false },
  RESOURCE_ADMISSION_UNCERTAIN: { hint: 'resource.admissionUncertain', retryable: false },
  RESOURCE_ADMISSION_EXPIRED: { hint: 'resource.admissionExpired', retryable: true },
  RESOURCE_BUDGET_UNAVAILABLE: { hint: 'resource.budgetUnavailable', retryable: true },
  RESOURCE_ADMISSION_REFUSED: { hint: 'resource.admissionRefused', retryable: false },
  RESOURCE_METADATA_TOO_LARGE: { hint: 'resource.metadataTooLarge', retryable: false },
} as const

/**
 * Resolve resource guidance from a stable failure code without inspecting provider text.
 * @param code - code recorded by the model adapter.
 * @returns the shared locale key and draft eligibility, or undefined for unrelated failures.
 */
export function resourceFailure(code: unknown): typeof RESOURCE_FAILURES[keyof typeof RESOURCE_FAILURES] | undefined {
  return typeof code === 'string' && Object.hasOwn(RESOURCE_FAILURES, code)
    ? RESOURCE_FAILURES[code as keyof typeof RESOURCE_FAILURES]
    : undefined
}

/**
 * Identify persistence/authorization internals that must not reach user copy.
 * @param message - Failure text produced by a runtime or persistence layer.
 * @returns true when the text names an internal session-persistence failure.
 */
export function isSessionPersistenceFailureMessage(message: string): boolean {
  return /session persistence|conversation (?:creator|contributor) .*rw project member|session could not be saved/iu.test(message)
}

/**
 * Convert a durable failure into copy that is safe to expose in the GUI.
 * @param failure - Failure value preserved by the session event.
 * @returns Display-safe copy for client projections.
 */
export function displayFailureMessage(failure: unknown): string {
  if (failure === null || typeof failure !== 'object') return String(failure)
  const record = failure as { code?: unknown; message?: unknown }
  // Provider AUTH messages may echo a masked or partially preserved credential.
  // Keep the raw diagnostic in the session log, but never project it into UI state.
  if (record.code === 'AUTH') return 'API key is invalid'
  // The trajectory stores a single string. A known code is the localized
  // display marker there, so coordinator diagnostics never become UI copy.
  if (typeof record.code === 'string' && resourceFailure(record.code) !== undefined) return record.code
  const message = typeof record.message === 'string' ? record.message : JSON.stringify(failure)
  return isSessionPersistenceFailureMessage(message)
    ? 'Session could not be saved. Please try again.'
    : message
}
