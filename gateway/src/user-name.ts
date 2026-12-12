/** Account names shared by persisted user records, managed paths and supervisor rendering. */
import { GatewayInputError } from './input-error.ts'
import type { GatewayConfig } from './config.ts'

/** Lowercase account and supervisor names with a letter prefix and at most 31 characters. */
export const USERNAME_RE = /^[a-z][a-z0-9-]{1,30}$/

/**
 * Resolve a personal Linux account without borrowing a project account on this computer.
 * @param config - this node's Runtime account configuration.
 * @param username - account whose personal Runtime is being prepared.
 * @returns the account name used by the supervisor.
 */
export function personalRuntimeSystemUser(config: GatewayConfig, username: string): string {
  const account = `harness-${username}`
  if (config.launcher === 'systemd' && (account === config.projectRuntimeUser
    || config.steward.enabled && account === config.steward.runtimeUser)) {
    throw new GatewayInputError(`personal runtime username is reserved by the local systemd configuration: ${username}`)
  }
  return account
}
