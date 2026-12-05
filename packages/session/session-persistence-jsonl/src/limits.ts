/** Read budgets shared by the live JSONL backend and the migration verifier. */
import { constants } from 'node:buffer'
import { SessionPersistenceReadError } from '@deepseek-ai/dsh-session-persistence'

/** Default physical and decoded byte budget for one full log read. */
export const DEFAULT_JSONL_READ_BYTES = 512 * 1024 * 1024

/** Header byte budget including its terminating newline. */
export const MAX_JSONL_HEADER_BYTES = 1024 * 1024

/** Largest supported byte budget under the runtime's Buffer limit. */
export const MAX_JSONL_READ_BYTES = Math.min(constants.MAX_LENGTH, Number.MAX_SAFE_INTEGER - 1)

/**
 * Refuse a read above its budget without classifying committed bytes as damaged.
 * @param size - bytes observed or proposed for allocation.
 * @param limit - applicable byte budget.
 * @param subject - log part being read.
 */
export function assertJsonlReadSize(size: number | bigint, limit: number, subject: string): void {
  if (size > limit) throw new SessionPersistenceReadError('too-large', `${subject} exceeds the ${limit}-byte read limit`)
}
