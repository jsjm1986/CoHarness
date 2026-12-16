/** API-key authentication and credential-gated discovery for the official DeepSeek route. */
import type { Context } from '@deepseek-ai/cordis'
import { assertUsableApiKey, LlmError } from '@deepseek-ai/dsh-llm'
import type { ResolvedCredential } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import { registerDeepSeekProvider, catalogModelInfo } from '@deepseek-ai/dsh-llm-deepseek'
import { assertPersonalCredentialRef, Config, plainOptions, resolveAdapterOptions, SettingsSchema } from './config.ts'
import type { Options, ResolvedDeepSeekOptions } from './config.ts'

export { Config, plainOptions, resolveAdapterOptions } from './config.ts'
export type { Options, ResolvedDeepSeekOptions } from './config.ts'
export const name = 'llm-deepseek-api-key'
export const inject = ['llm']

const PROVIDER = 'deepseek-official'
const NS = settingsNamespace('llm-deepseek')

export function apply(ctx: Context, config: Config): void {
  let current: () => Options = () => plainOptions(config)
  let lastRaw: Options | undefined
  let lastGood: ResolvedDeepSeekOptions | undefined
  const options = (): ResolvedDeepSeekOptions => {
    const raw = current()
    if (raw === lastRaw && lastGood !== undefined) return lastGood
    try {
      const next = resolveAdapterOptions(raw, launchEnvironmentOf(ctx))
      lastRaw = raw
      lastGood = next
      return next
    } catch (error) {
      // Static composition resolves before anything registers, so this branch
      // only sees a live settings snapshot failing a beyond-schema bound:
      // keep serving the last good facts and say so once per bad snapshot.
      if (lastGood === undefined) throw error
      lastRaw = raw
      ctx.logger.error('llm-deepseek: keeping the last good configuration after an invalid settings section')
      ctx.logger.error(error)
      return lastGood
    }
  }
  options()
  const resolveApiKey = async (connection: ResolvedDeepSeekOptions, signal?: AbortSignal): Promise<ResolvedCredential> => {
    // Every credential fact comes from the caller's snapshot, so a rejected
    // settings generation cannot leak its key onto the previous endpoint.
    const ref = connection.apiKeyEnv
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      const hit = await credentials.resolve(ref, undefined, signal)
      if (hit !== undefined && hit.source !== 'organization' && hit.source !== 'project') {
        return { value: assertUsableApiKey(hit.value, 'llm-deepseek', ref), source: hit.source }
      }
    } else {
      const ambient = launchEnvironmentOf(ctx).get(ref)
      if (ambient !== undefined && ambient.value.length > 0) return {
        value: assertUsableApiKey(ambient.value, 'llm-deepseek', ref), source: ambient.source,
      }
    }
    throw new LlmError(
      `llm-deepseek: no API key for provider route "${PROVIDER}"; store ${ref} through the credentials`
      + ` service (the web Models page writes it), or export ${ref} in the launching environment`,
      'MISSING_CREDENTIAL',
    )
  }
  ctx.llm.registerConfigurableProviders([
    { provider: PROVIDER, displayName: 'DeepSeek', settingsNs: NS, settingsPath: [] },
  ])
  const registration = registerDeepSeekProvider(ctx, PROVIDER, {
    options,
    providerName: 'DeepSeek',
    resolveAuth: async (connection, endpoint) => {
      if (new URL(endpoint).origin !== new URL(connection.baseURL).origin) return undefined
      const credential = await resolveApiKey(connection)
      return { headers: { 'x-api-key': credential.value }, credentialSource: credential.source }
    },
    discoverModels: async (provider, signal) => {
      const connection = options()
      try { await resolveApiKey(connection, signal) }
      catch (error) {
        if (error instanceof LlmError && error.code === 'MISSING_CREDENTIAL') return []
        throw error
      }
      return connection.models.map(model => catalogModelInfo(provider, model))
    },
  })
  installSettingsSection(ctx, NS, SettingsSchema, plainOptions(config), {
    validate: (value) => { assertPersonalCredentialRef(value.apiKeyEnv) },
    setSource: (source) => {
      current = source
    },
    onChange: registration.refreshRetryPolicy,
  })
}
