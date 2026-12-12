/** Ambient host tooling settings permitted in Gateway runtime, tunnel and control children. */
const SENSITIVE_ENV = /KEY|PASSWORD|SECRET|TOKEN|CREDENTIAL|DATABASE_URL|^PGPASSFILE$/i
const GIT_CONFIG_ENV = /^GIT_CONFIG(?:_|$)/i

/**
 * Exclude Gateway configuration, DSH state, credentials and Git configuration overrides from child inheritance.
 * @returns host tooling settings; the launcher supplies each child's explicit runtime configuration.
 */
export function scrubbedGatewayChildEnv(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
    entry[1] !== undefined && !SENSITIVE_ENV.test(entry[0])
    && !GIT_CONFIG_ENV.test(entry[0]) && !/^(?:DSH|HGW)_/i.test(entry[0])))
}
