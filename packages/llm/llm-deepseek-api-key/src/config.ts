/** API-key configuration resolved together with one Messages endpoint generation. */
import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import type { LaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { deepSeekConfigFields, type Config as ProtocolConfig, plainOptions as protocolOptions, resolveAdapterOptions as resolveProtocolOptions } from '@deepseek-ai/dsh-llm-deepseek'
import type { Options as ProtocolOptions, DeepSeekConnectionOptions } from '@deepseek-ai/dsh-llm-deepseek'

/** Messages configuration with a per-request API-key reference. */
export interface Config extends ProtocolConfig {
  /** Credential reference resolved per request; defaults to DEEPSEEK_API_KEY. */
  apiKeyEnv: Volatile<string>
}
export const Config = z.object({
  ...deepSeekConfigFields,
  apiKeyEnv: z.string().role('credential-ref').default('DEEPSEEK_API_KEY').volatile(),
})
/** Plain deployment inputs for the API-key provider. */
export type Options = ProtocolOptions & { apiKeyEnv?: string }
/**
 * User-layer schema: the shared fields without `Volatile` wrappers, because the
 * settings store resolves and persists plain values. The Loader channel owns
 * volatile commits; this schema owns the settings-section overlay.
 */
export const SettingsSchema: z<Options> = z.object(Object.fromEntries(
  Object.entries({
    ...deepSeekConfigFields,
    apiKeyEnv: z.string().role('credential-ref').default('DEEPSEEK_API_KEY'),
  }).map(([key, field]) => [key, field.extra('volatile', false)]),
  // `.extra` clears the volatile flag at runtime but preserves the wrapped
  // type, so the object literal is asserted to the plain section it resolves.
) as never) as z<Options>
/** Endpoint and credential reference captured from the same configuration generation. */
export interface ResolvedDeepSeekOptions extends DeepSeekConnectionOptions {
  /** Credential reference used only for this connection snapshot. */
  apiKeyEnv: CredentialRef
}
/**
 * Enforce ownership of reserved Gateway credential references.
 * @param ref - credential reference from composition or Settings.
 * @throws when a managed reference is named by the personal API-key route.
 */
export function assertPersonalCredentialRef(ref?: string): void {
  if (ref?.toUpperCase().startsWith('DSH_')) throw new Error('llm-deepseek: credential reference is reserved for managed routes')
}
/** Read one validated provider configuration.
 * @param config - live plugin configuration.
 * @returns detached resolver inputs.
 */
export function plainOptions(config: Config): Options {
  return { ...protocolOptions(config), apiKeyEnv: config.apiKeyEnv.get() }
}
/** Resolve API-key and protocol settings together.
 * @param config - raw deployment settings.
 * @param environment - application launch environment.
 * @returns validated endpoint facts and the matching credential reference.
 */
export function resolveAdapterOptions(config: Options, environment?: LaunchEnvironmentSnapshot): ResolvedDeepSeekOptions {
  const ref = config.apiKeyEnv ?? 'DEEPSEEK_API_KEY'
  assertPersonalCredentialRef(ref)
  return { ...resolveProtocolOptions(config, environment), apiKeyEnv: credentialRef(ref) }
}
