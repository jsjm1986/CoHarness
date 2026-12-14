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

/**
 * Check a new owner or assignment before reserving storage or a Runtime slot.
 * @param config - launcher on the destination node.
 * @param username - personal account name without the Linux prefix.
 */
export function assertProvisionableUsername(config: GatewayConfig, username: string): void {
  if (!USERNAME_RE.test(username)) throw new GatewayInputError(`invalid username: ${username}`)
  const account = personalRuntimeSystemUser(config, username)
  if (config.launcher === 'systemd' && !USERNAME_RE.test(account)) {
    throw new GatewayInputError('systemd personal usernames must contain at most 23 characters after reserving the harness- prefix')
  }
}
