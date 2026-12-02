import type {
  CredentialInfo,
  CredentialRef,
  ModelCredentialUse,
  ReadOnlyCredentialLayer,
  ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'
import type { GatewayRuntime } from '@deepseek-ai/dsh-gateway-runtime'
import type { ModelProviderConfig } from '@deepseek-ai/dsh-model-provider-config'

type OrganizationCredentialResponse = { configured: false } | { configured: true; value: string }

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function organizationCredentialResponse(value: unknown): OrganizationCredentialResponse {
  const response = record(value)
  if (response?.configured === false && response.value === undefined) return { configured: false }
  if (response?.configured === true && typeof response.value === 'string' && response.value.length > 0) {
    return { configured: true, value: response.value }
  }
  throw new Error('model-governance: invalid organization credential response')
}

/** Gateway-backed read-only credentials named by the active managed Provider snapshot. */
export class OrganizationCredentialLayer implements ReadOnlyCredentialLayer {
  readonly id = 'managed-model-providers'

  constructor(
    private readonly gateway: Pick<GatewayRuntime, 'request'>,
    private readonly providers: Pick<ModelProviderConfig, 'snapshot'>,
  ) {}

  /** @inheritdoc */
  owns(ref: CredentialRef): boolean {
    return this.providers.snapshot().providers.some(provider => provider.credentialRef === ref)
  }

  /** @inheritdoc */
  async resolve(ref: CredentialRef, model?: ModelCredentialUse, signal?: AbortSignal): Promise<ResolvedCredential | undefined> {
    if (model === undefined) return undefined
    const provider = this.providers.snapshot().providers.find(candidate => candidate.credentialRef === ref
      && candidate.provider === model.provider && candidate.baseURL === model.baseURL)
    if (provider === undefined) return undefined
    const credential = organizationCredentialResponse(await this.fetch(ref, provider, false, signal))
    return credential.configured
      ? { value: credential.value, source: this.sourceOf(ref) }
      : undefined
  }

  /** @inheritdoc */
  async describe(ref: CredentialRef): Promise<CredentialInfo> {
    const provider = this.providers.snapshot().providers.find(candidate => candidate.credentialRef === ref)
    const configured = provider !== undefined && record(await this.fetch(ref, provider, true))?.configured === true
    return {
      configured,
      ...configured ? { source: this.sourceOf(ref) } : {},
      writable: false,
    }
  }

  private async fetch(ref: CredentialRef, model: ModelCredentialUse, describe = false, signal?: AbortSignal): Promise<unknown> {
    const response = await this.gateway.request('/internal/runtime/model-credential', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ref, provider: model.provider, baseURL: model.baseURL, ...describe ? { describe: true } : {} }),
      ...signal === undefined ? {} : { signal },
    })
    if (!response.ok) {
      throw new Error(`model-governance: managed credential request failed with HTTP ${String(response.status)}`)
    }
    try {
      return await response.json()
    } catch {
      signal?.throwIfAborted()
      throw new Error('model-governance: managed credential response is not valid JSON')
    }
  }

  /** Return the source label used for usage attribution and UI diagnostics. */
  private sourceOf(ref: CredentialRef): 'organization' | 'project' {
    return String(ref).startsWith('DSH_PROJECT_') ? 'project' : 'organization'
  }
}
