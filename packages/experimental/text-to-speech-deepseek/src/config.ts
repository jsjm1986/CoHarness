/** Deployment configuration for DeepSeek speech synthesis and its one explicit resolve step. */
import { voiceDestination, type VoiceDestination } from '@deepseek-ai/dsh-experimental-voice-authorization'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type { SynthesisProviderId } from '@deepseek-ai/dsh-experimental-text-to-speech/types'


/** Registration id and the wait bound of one synthesis request. */
export interface Config {
  /** Permit registration of this cloud provider. Each browser action still requires separate consent. */
  enabled: boolean
  /** Absolute HTTPS address of the speech API. */
  endpoint: string
  /** Name of a Host credential accessible to this deployment. */
  credentialRef: string
  /** Unique registration id; `text-to-speech` selects this exact id. */
  providerId: string
  /** Longest wait, in milliseconds, for the next audio bytes while a consumer is asking, the first bytes included. */
  idleTimeoutMs: number
}

/** Validate deployment-varying choices at plugin activation. */
export const Config: z<Partial<Config>, Config> = z.object({
  enabled: z.boolean().default(false),
  endpoint: z.string().min(1).default('https://api.deepseek.com/v1/tools/tts'),
  credentialRef: z.string().min(1).default('DEEPSEEK_API_KEY'),
  providerId: z.string().min(1).default('deepseek-tts'),
  idleTimeoutMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS).default(30_000),
})

/** One validated configuration generation. */
export interface ResolvedOptions extends VoiceDestination {
  readonly providerId: SynthesisProviderId
  readonly idleTimeoutMs: number
}

/**
 * Brand the provider id before registration.
 * @param config - parsed plugin configuration.
 * @returns the facts every request uses.
 */
export function resolveOptions(config: Config): ResolvedOptions {
  return {
    ...voiceDestination(config.endpoint, config.credentialRef),
    providerId: config.providerId as SynthesisProviderId, idleTimeoutMs: config.idleTimeoutMs,
  }
}
