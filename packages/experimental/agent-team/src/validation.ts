/** Input normalization shared by Team roster and task commands. */

import { TEAM_WRITE_SCOPE_LIMITS } from './types.ts'
import { TeamError } from './error.ts'

/**
 * Normalize one required human-authored string.
 * @param value - raw input value.
 * @param field - diagnostic field name.
 * @param maxLength - maximum Unicode code points after trimming.
 * @returns trimmed non-empty text.
 */
export function requiredText(value: string, field: string, maxLength: number): string {
  const text = value.trim()
  if (text.length === 0) throw new TeamError(`${field} must be non-empty`, 'TEAM_INVALID_ARGUMENT')
  if (text.length > maxLength && (text.length > 2 * maxLength || Array.from(text).length > maxLength)) {
    throw new TeamError(`${field} exceeds ${maxLength} characters`, 'TEAM_INVALID_ARGUMENT')
  }
  return text
}

/**
 * Normalize one workspace-relative path prefix without treating it as a lock.
 * @param value - user-authored path prefix.
 * @returns normalized slash-separated prefix.
 */
function writeScope(value: string): string {
  if (value.length > TEAM_WRITE_SCOPE_LIMITS.prefixBytes || Buffer.byteLength(value) > TEAM_WRITE_SCOPE_LIMITS.prefixBytes) {
    throw new TeamError(`a write scope exceeds ${TEAM_WRITE_SCOPE_LIMITS.prefixBytes} UTF-8 bytes`, 'TEAM_INVALID_WRITE_SCOPE')
  }
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '')
  const segments = normalized.split('/')
  if (normalized.length === 0 || normalized.includes('\0') || normalized.startsWith('/') || /^[a-z]:/iu.test(normalized)
    || segments.some(segment => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new TeamError(`invalid workspace-relative write scope ${JSON.stringify(value)}`, 'TEAM_INVALID_WRITE_SCOPE')
  }
  return normalized
}

/**
 * Validate the advisory prefixes admitted to a new durable task snapshot.
 * @param values - raw write scopes, before normalization and deduplication.
 * @returns distinct normalized prefixes in submission order.
 */
export function writeScopes(values: readonly string[]): string[] {
  if (values.length > TEAM_WRITE_SCOPE_LIMITS.count) {
    throw new TeamError(`a task accepts at most ${TEAM_WRITE_SCOPE_LIMITS.count} write scopes`, 'TEAM_INVALID_WRITE_SCOPE')
  }
  const scopes = new Set<string>()
  let bytes = 2 // JSON array brackets.
  for (const value of values) {
    const scope = writeScope(value)
    if (scopes.has(scope)) continue
    bytes += Buffer.byteLength(JSON.stringify(scope)) + (scopes.size === 0 ? 0 : 1)
    if (bytes > TEAM_WRITE_SCOPE_LIMITS.totalBytes) {
      throw new TeamError(`write scopes exceed ${TEAM_WRITE_SCOPE_LIMITS.totalBytes} serialized UTF-8 bytes`, 'TEAM_INVALID_WRITE_SCOPE')
    }
    scopes.add(scope)
  }
  return [...scopes]
}
