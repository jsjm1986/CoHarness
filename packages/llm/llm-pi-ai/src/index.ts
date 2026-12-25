/**
 * Generic pi-ai-backed LLM adapter plugin. One plugin instance owns a dict of
 * provider routes; a route naming an installed pi-ai provider inherits that
 * provider's endpoint, protocol, and model catalog as defaults, and a route
 * pi-ai does not ship is declared outright. Profile facts resolve per request
 * over the optional `llm-pi-ai` user-settings section and the optional
 * credential seam, so a changed key, endpoint, model, or knob reaches the next
 * request without a restart; a changed *route set* (or a route's
 * registration-captured retry policy) re-registers the same adapter instance
 * in place.
 *
 * ```yaml
 * - id: llm
 *   name: '@deepseek-ai/dsh-llm-pi-ai'
 *   config:
 *     providers:
 *       # Catalog route: everything but the credential comes from pi-ai.
 *       openai:
 *         apiKeyEnv: OPENAI_API_KEY
 *         retryPolicy:
 *           mode: normal
 *           maxRetries: 2
 *       # Catalog route with the catalog narrowed and one capacity corrected.
 *       anthropic:
 *         apiKeyEnv: ANTHROPIC_API_KEY
 *         models:
 *           - id: claude-sonnet-4-5
 *             contextWindow: 200000
 *       # Hand-declared route: pi-ai ships nothing under this key.
 *       acme-gateway:
 *         displayName: Acme Gateway
 *         apiKeyEnv: ACME_GATEWAY_API_KEY
 *         api: openai-completions
 *         baseURL: https://gateway.acme.example/v1
 *         # Reasoning dialect for a URL pi-ai cannot recognize.
 *         compat:
 *           thinkingFormat: deepseek
 *         models:
 *           - id: acme-large
 *             name: Acme Large
 *             contextWindow: 65536
 *             maxTokens: 4096
 *           - id: acme-think
 *             name: Acme Think
 *             contextWindow: 262144
 *             maxTokens: 32768
 *             # key = selectable level, value = wire spelling; only off may
 *             # leave the value empty (supported, send nothing).
 *             reasoningEfforts:
 *               off:
 *               high: high
 *               max: ultra
 * ```
 *
 * @module @deepseek-ai/dsh-llm-pi-ai
 */

import { FiberState, type Context } from '@deepseek-ai/cordis'
import { authContextFrom, credentialStoreFrom } from './auth.ts'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { assertUsableApiKey, LlmEndpointResolutionCache, LlmError, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import type { AdapterRegistrationHandle, DirectoryRegistrationHandle, LlmConfigurableProvider } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-fs'
import type {
  ManagedModelCompat,
  ManagedModelProfile,
  ManagedModelProviderProfile,
  ModelProviderConfigSnapshot,
} from '@deepseek-ai/dsh-model-provider-config'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import { PiAiAdapter } from './adapter.ts'
import { PiAiProviderRegistry, routesInEffect, type PiAiRowRoutes } from './registry.ts'
import { createCatalogProviders, SUPPORTED_THINKING_FORMATS } from './catalog.ts'
import { providerDefaultsOf } from './provider-data.ts'
import { assertServiceable, Config, resolveProfiles } from './config.ts'
import type {
  PiAiCompatProfile,
  PiAiModelProfile,
  PiAiProviderProfile,
  PiAiThinkingFormat,
  ResolvedPiAiProviderProfile,
} from './config.ts'
import { discoverModels } from './discovery.ts'
import type { StoredModelDiscoveryProfile } from './discovery.ts'
import { registerPiAiFlows } from './login.ts'
import type { PiAiRequestHeaderContext } from './types.ts'

export { PiAiAdapter } from './adapter.ts'
export type { PiAiAdapterOptions } from './adapter.ts'
export { Config } from './config.ts'
export type { PiAiProviderRegistration, PiAiProviders } from './registry.ts'
export type {
  PiAiCompatProfile,
  PiAiModality,
  PiAiModelOverride,
  PiAiModelProfile,
  PiAiProviderProfile,
  PiAiReasoningEfforts,
  PiAiThinkingFormat,
  ResolvedPiAiProviderProfile,
} from './config.ts'
export { recordKeyFor } from './auth.ts'
export { supportedProtocols } from './provider.ts'
export type { PiAiRequestHeaderContext } from './types.ts'

export const name = 'llm-pi-ai'
export const inject = ['llm']

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Prepare headers for one pi-ai inference call, excluding model discovery.
     * Listeners run synchronously and must call next(); they may edit only the
     * request-owned headers and must not retain them. Throws fail the call with
     * REQUEST_HEADERS before inference I/O. Harness attribution wins afterward.
     * Non-TypeError messages are user-visible and must exclude secrets. TypeError
     * details and non-Error values are replaced with safe guidance.
     * @mode waterfall
     * @param request - immutable routing metadata from the exact prepared call.
     * @param headers - fresh profile headers, shared only within this dispatch.
     * @param next - continue header preparation through the remaining listeners.
     * @returns headers passed to pi-ai after Harness attribution is applied.
     */
    'llm-pi-ai/request-headers'(request: PiAiRequestHeaderContext, headers: Headers, next: () => Headers): Headers
  }
}

const NS = settingsNamespace('llm-pi-ai')
const ORGANIZATION_PROVIDER_PREFIX = 'org-'
const PROJECT_PROVIDER_PREFIX = 'project-'
const ORGANIZATION_CREDENTIAL_PREFIX = 'DSH_'

function managedCompat(compat: ManagedModelCompat | undefined): PiAiCompatProfile | undefined {
  if (compat === undefined) return undefined
  const thinkingFormat = compat.thinkingFormat
  if (thinkingFormat !== undefined
    && !SUPPORTED_THINKING_FORMATS.includes(thinkingFormat as PiAiThinkingFormat)) {
    throw new Error(`llm-pi-ai: organization model uses unsupported thinking format "${thinkingFormat}"`)
  }
  return {
    ...thinkingFormat === undefined ? {} : { thinkingFormat: thinkingFormat as PiAiThinkingFormat },
    ...compat.supportsReasoningEffort === undefined
      ? {}
      : { supportsReasoningEffort: compat.supportsReasoningEffort },
  }
}

function managedModel(model: ManagedModelProfile): PiAiModelProfile {
  const compat = managedCompat(model.compat)
  return {
    id: model.id,
    name: model.name,
    ...model.kind === undefined ? {} : { kind: model.kind },
    ...model.imageApi === undefined ? {} : { imageApi: model.imageApi },
    ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
    ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
    ...model.input === undefined ? {} : { input: [...model.input] },
    ...model.reasoningEfforts === undefined ? {} : { reasoningEfforts: model.reasoningEfforts },
    ...compat === undefined ? {} : { compat },
  }
}

function managedProfiles(snapshot: ModelProviderConfigSnapshot | undefined): Record<string, PiAiProviderProfile> {
  return Object.fromEntries((snapshot?.providers ?? []).map((provider: ManagedModelProviderProfile) => {
    const { apiKeyEnv: _legacyRef, ...profile } = (provider.profile ?? {}) as Partial<PiAiProviderProfile>
    const registered: PiAiProviderProfile = {
      ...profile,
      ...provider.defaultContextWindow === undefined ? {} : { defaultContextWindow: provider.defaultContextWindow },
      ...provider.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: provider.defaultMaxTokens },
      ...provider.defaultInput === undefined ? {} : { defaultInput: [...provider.defaultInput] },
      ...provider.headers === undefined ? {} : { headers: { ...provider.headers } },
      ...provider.reasoning === undefined ? {} : { reasoning: provider.reasoning },
      ...provider.thinkingBudgets === undefined ? {} : { thinkingBudgets: { ...provider.thinkingBudgets } },
      ...provider.cacheRetention === undefined ? {} : { cacheRetention: provider.cacheRetention },
      ...provider.transport === undefined ? {} : { transport: provider.transport },
      ...provider.timeoutMs === undefined ? {} : { timeoutMs: provider.timeoutMs },
      ...provider.websocketConnectTimeoutMs === undefined ? {} : { websocketConnectTimeoutMs: provider.websocketConnectTimeoutMs },
      ...provider.streamIdleTimeoutMs === undefined ? {} : { streamIdleTimeoutMs: provider.streamIdleTimeoutMs },
      ...provider.retryPolicy === undefined ? {} : { retryPolicy: provider.retryPolicy },
      displayName: provider.displayName,
      api: provider.protocol,
      baseURL: provider.baseURL,
      ...provider.credentialRef === undefined ? {} : { apiKeyEnv: provider.credentialRef },
      models: provider.models.map(managedModel),
    }
    return [provider.provider, registered]
  }))
}

function assertReservedRoutes(config: Config): void {
  const reserved = Object.keys(config.providers ?? {}).find(provider =>
    provider.startsWith(ORGANIZATION_PROVIDER_PREFIX) || provider.startsWith(PROJECT_PROVIDER_PREFIX))
  if (reserved !== undefined) {
    throw new Error(`llm-pi-ai: provider route "${reserved}" is reserved for organization configuration or managed project configuration`)
  }
  const reservedCredential = Object.entries(config.providers ?? {}).find(([, profile]) =>
    profile.apiKeyEnv?.toUpperCase().startsWith(ORGANIZATION_CREDENTIAL_PREFIX) === true)
  if (reservedCredential !== undefined) {
    throw new Error(
      `llm-pi-ai: credential reference "${reservedCredential[1].apiKeyEnv}" is reserved for organization configuration`,
    )
  }
}

function assertPersonalProfiles(config: Config, previous: Config, installed: ReturnType<typeof createCatalogProviders>): void {
  assertReservedRoutes(config)
  assertServiceable(config, previous, installed)
}

/**
 * The registry captures these per route; a change here must re-register.
 * Sorted by provider so a settings document that merely reorders its keys is
 * not mistaken for a route change.
 */
function registrationFacts(profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>): unknown {
  return [...profiles.entries()]
    // `displayName` rides along because the registry hands it to every selector
    // through `providerInfo()`: a rename that did not re-register would leave
    // the old label showing until some unrelated fact happened to change.
    .map(([provider, profile]) => ({
      provider,
      displayName: profile.displayName,
      retryPolicy: profile.retryPolicy,
    }))
    .sort((left, right) => left.provider.localeCompare(right.provider))
}

/**
 * The configurable-provider directory: every installed catalog route this
 * adapter can authenticate, plus every route the current profiles declare. A
 * hand-declared route has no catalog entry, so without this union it would
 * have no settings address and configuration surfaces could neither show nor
 * edit it.
 *
 * The profile half is unconditional, which is what keeps a route already
 * stored against a withheld provider editable and deletable rather than
 * stranded in the settings document with nothing on the page to remove it.
 * @param profiles - the currently resolved provider profiles.
 * @param installed - the adapter's installed providers.
 * @param rows - entry id of each route supplied by a deployment plugin.
 * @returns the directory entries in catalog order, declared routes last.
 */
function directoryEntries(
  profiles: ReadonlyMap<string, ResolvedPiAiProviderProfile>,
  installed: ReturnType<typeof createCatalogProviders>,
  rows: ReadonlyMap<string, string>,
): LlmConfigurableProvider[] {
  const entries = new Map<string, LlmConfigurableProvider>()
  const declare = (provider: string, displayName: string, error?: string): void => {
    const catalog = installed.get(provider)
    const row = rows.get(provider)
    entries.set(provider, {
      provider,
      displayName,
      ...row === undefined ? { settingsNs: NS, settingsPath: ['providers', provider] } : { settingsNs: row, settingsPath: [], management: 'external' },
      // Membership of the installed catalog, not of the settings document:
      // narrowing a shipped provider's models stores a profile too, and that
      // route is still one pi-ai knows.
      declared: catalog === undefined,
      ...catalog === undefined ? {} : providerDefaultsOf(catalog),
      ...error === undefined ? {} : { error },
    })
  }
  for (const provider of installed.keys()) declare(provider, provider)
  for (const [provider, profile] of profiles) {
    if (!provider.startsWith(ORGANIZATION_PROVIDER_PREFIX) && !provider.startsWith(PROJECT_PROVIDER_PREFIX)) {
      declare(provider, profile.displayName, profile.catalogError)
    }
  }
  return [...entries.values()]
}

/** Register one generic pi-ai adapter for all configured provider routes. */
export function apply(ctx: Context, config: Config): void {
  assertReservedRoutes(config)
  const installed = createCatalogProviders()
  const initialManaged = ctx.get('modelProviderConfig')
  let readManaged = (): ModelProviderConfigSnapshot | undefined => initialManaged?.snapshot()
  let current: () => Config = () => config
  let lastRaw: Config | undefined
  let lastManaged: ModelProviderConfigSnapshot | undefined
  let memoized: ReadonlyMap<string, ResolvedPiAiProviderProfile> | undefined
  const endpointCache = new LlmEndpointResolutionCache()
  /**
   * The resolved profiles for the current configuration, memoized by the raw
   * snapshot's identity — which is also what makes the adapter's own snapshot
   * stable across operations that observe no change.
   *
   * No fallback for an unserviceable snapshot lives here: the section schema
   * resolves the whole profile set, so a write that could not be served is
   * refused where it is written, and the settings seam keeps a namespace's
   * last good value for a stored section that fails. Anything reaching this
   * point has already resolved once.
   */
  const own = (): ReadonlyMap<string, ResolvedPiAiProviderProfile> => {
    const raw = current()
    const managed = readManaged()
    if (raw === lastRaw && managed === lastManaged && memoized !== undefined) return memoized
    // Deferred resolution keeps catalog drift a per-route diagnostic the
    // directory can show instead of a resolution failure that strands every
    // route in the namespace; managed profiles never pass section validation,
    // so this is also the only posture their errors can take.
    const next = resolveProfiles({ ...raw.providers, ...managedProfiles(managed) }, 'deferred', installed)
    endpointCache.clear()
    lastRaw = raw
    lastManaged = managed
    memoized = next
    return next
  }
  own()
  /** Routes of the provider rows, replaced as one value whenever a row registers, changes, moves, or is withdrawn. */
  let rows: PiAiRowRoutes = { before: new Map(), after: new Map() }
  let laid: { own: ReturnType<typeof own>; rows: PiAiRowRoutes; routes: ReturnType<typeof routesInEffect> } | undefined
  /**
   * The routes in effect over the dict and the provider rows, memoized by the
   * identities of both — which is also what makes the adapter's own snapshot
   * stable across operations that observe no change.
   */
  const routes = (): ReturnType<typeof routesInEffect> => {
    const dict = own()
    if (laid?.own !== dict || laid.rows !== rows) laid = { own: dict, rows, routes: routesInEffect(dict, rows) }
    return laid.routes
  }
  const profiles = (): ReadonlyMap<string, ResolvedPiAiProviderProfile> => routes().profiles

  const resolveApiKey = async (
    provider: string,
    profile: ResolvedPiAiProviderProfile,
    signal?: AbortSignal,
  ): Promise<{ value: string; source: string } | undefined> => {
    const ref = profile.apiKeyEnv
    // Only a profile that names no credential at all defers to pi-ai's
    // provider-native discovery. Once one is named, a miss must fail loud:
    // handing pi-ai `undefined` would let it pick up an unrelated ambient key
    // (OPENAI_API_KEY and friends), billing another tenant for a request the
    // deployment meant to authenticate differently.
    if (ref === undefined) return undefined
    const credentials = ctx.get('credentials')
    const managed = provider.startsWith(ORGANIZATION_PROVIDER_PREFIX) || provider.startsWith(PROJECT_PROVIDER_PREFIX)
    const model = managed && profile.baseURL !== undefined ? { provider, baseURL: profile.baseURL } : undefined
    const resolved = credentials !== undefined
      ? await credentials.resolve(ref, model, signal)
      // Without the seam the environment is the whole credential plane.
      : launchEnvironmentOf(ctx).get(ref)
    if (resolved !== undefined && resolved.value.length > 0
      && (!managed || resolved.source === 'organization' || resolved.source === 'project')) return {
      value: assertUsableApiKey(resolved.value, 'llm-pi-ai', ref),
      source: resolved.source,
    }
    throw new LlmError(
      `llm-pi-ai: no credential for provider route "${provider}"; its profile resolves ${ref}, which is not`
      + ` set — store ${ref} through the credentials service (the web Models page writes it) or export it,`
      + ' and remove apiKeyEnv only if this provider should authenticate from pi-ai\'s own environment discovery',
      'MISSING_CREDENTIAL',
    )
  }

  const auth = { credentials: credentialStoreFrom(ctx), authContext: authContextFrom(ctx) }
  const adapter = new PiAiAdapter({
    profiles,
    resolveApiKey,
    auth,
    resolveAttachments: () => ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
      attachments,
      hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath),
      ref,
    ),
    endpointCache,
    prepareHeaders: (request, headers) => ctx.waterfall('llm-pi-ai/request-headers', request, headers, () => headers),
    onReplayDegrade: ({ provider, model, reason }) => {
      ctx.logger.warn(
        `llm-pi-ai: unusable replay state on assistant history for route "${provider}/${model}";`
        + ` sending that message as provider-neutral content (${reason})`,
      )
    },
    onThinkingOmitted: ({ provider, model, count }) => {
      ctx.logger.debug(`llm-pi-ai: omitted stale thinking from ${count} assistant message(s) for route "${provider}/${model}"`)
    },
  })
  ctx.inject(['authorization'], (authorized) => { registerPiAiFlows(authorized, auth) })
  // The full installed catalog is configurable from the moment the plugin
  // mounts — dormant or not — so configuration surfaces can offer every
  // pi-ai provider before any route exists. Hand-declared routes join it as
  // profiles appear, and leave with them.
  let directory: DirectoryRegistrationHandle | undefined
  let directoryFacts: unknown
  const ensureDirectory = (): void => {
    const entries = directoryEntries(profiles(), installed, routes().rows)
    if (deepEqualJson(entries, directoryFacts)) return
    // Atomic replace, never dispose-then-register: a route another adapter
    // family already declares (a profile keyed `deepseek-official`) would
    // otherwise leave this plugin's whole directory withdrawn and the Models
    // page empty. The candidate set is validated first, so a collision keeps
    // the previous entries serving and only costs a diagnostic.
    if (directory === undefined) {
      directory = ctx.llm.registerConfigurableProviders(entries)
    } else {
      directory.replace(entries)
    }
    directoryFacts = entries
  }
  ensureDirectory()
  /** Host-owned request inputs for discovery of one configured route. */
  const storedDiscoveryProfile = (
    provider: string | undefined,
    signal?: AbortSignal,
  ): StoredModelDiscoveryProfile | undefined => {
    if (provider === undefined) return undefined
    const profile = profiles().get(provider)
    if (profile === undefined) return undefined
    return {
      baseURL: profile.baseURL,
      api: profile.api,
      managed: provider.startsWith(ORGANIZATION_PROVIDER_PREFIX) || provider.startsWith(PROJECT_PROVIDER_PREFIX),
      headers: profile.headers,
      resolveApiKey: async () => {
        const resolved = await resolveApiKey(provider, profile, signal)
        return typeof resolved === 'object' ? resolved.value : resolved
      },
    }
  }
  // Interrogating an endpoint is a configuration-time action over a draft, so
  // it is offered for the whole namespace rather than per route: the provider
  // a surface is adding does not exist yet. The draft is the whole request
  // except the stored credential and deployment-owned headers: the curated UI
  // accepts neither, so an already-configured route supplies both inside the
  // Host rather than widening the discovery request.
  ctx.llm.registerModelDiscovery(NS, (request, signal) => discoverModels(
    { ...request, ...signal === undefined ? {} : { signal } },
    () => storedDiscoveryProfile(request.provider, signal),
    endpointCache,
  ))
  // Route effects bind to this apply fiber via the stable `ctx` reference,
  // even when a swap runs inside the scoped settings callback below. A bare
  // mount (zero routes) is the dormant posture: nothing registers until a
  // settings section supplies profiles, and routes drop when it empties.
  let registration: AdapterRegistrationHandle | undefined
  let registeredFacts: unknown
  const ensureRegistrationFacts = (): void => {
    const facts = registrationFacts(profiles())
    if (deepEqualJson(facts, registeredFacts)) return
    // The registry captures the route set and each route's retry policy at
    // registration, so a change to either must re-register. The swap is
    // atomic (same adapter instance, validated before anything moves): a
    // conflicting route leaves the previous routes serving requests, and
    // `registeredFacts` only advances once the registry actually holds the
    // new set — so returning to a working configuration always re-applies.
    const routes = [...profiles().keys()]
    if (registration === undefined) {
      // Dormant bare mount: nothing is registered until a section supplies
      // profiles, and an empty section keeps it that way.
      if (routes.length === 0) {
        registeredFacts = facts
        return
      }
      registration = ctx.llm.registerAdapter(routes, adapter)
    } else {
      registration.replace(routes)
    }
    registeredFacts = facts
  }
  ensureRegistrationFacts()

  // Provides `ctx.piAiProviders` for as long as this row runs.
  const validateRow = (provider: string, profile: PiAiProviderProfile): void => {
    assertReservedRoutes({ providers: { [provider]: profile } })
  }
  new PiAiProviderRegistry(ctx, validateRow, (next) => {
    const previous = rows
    endpointCache.clear()
    rows = next
    try {
      ensureRegistrationFacts()
      ensureDirectory()
    } catch (error) {
      // The row whose change conflicts with another adapter's route fails alone; every other route keeps serving.
      rows = previous
      ensureRegistrationFacts()
      ensureDirectory()
      throw error
    }
  })

  const applyProfileChange = (): void => {
    try {
      ensureRegistrationFacts()
    } catch (error) {
      ctx.logger.error('llm-pi-ai: keeping the previously registered routes after a refused update')
      ctx.logger.error(error)
    }
    try {
      ensureDirectory()
    } catch (error) {
      ctx.logger.error('llm-pi-ai: keeping the previous configurable-provider directory after a refused update')
      ctx.logger.error(error)
    }
  }

  ctx.inject(['modelProviderConfig'], (mctx) => {
    const source = mctx.modelProviderConfig
    const read = (): ModelProviderConfigSnapshot => source.snapshot()
    readManaged = read
    mctx.effect(() => () => {
      if (readManaged !== read) return
      readManaged = () => undefined
      const state = ctx.fiber.state
      if (state !== FiberState.UNLOADING && state !== FiberState.DISPOSED && state !== FiberState.FAILED) applyProfileChange()
    }, 'Withdraw managed model routes')
    mctx.on('model-provider-config/updated', () => {
      applyProfileChange()
    })
    applyProfileChange()
  })

  let registering = true
  installSettingsSection(ctx, NS, Config, config, {
    // Refuse an unserviceable section where it is written: without this a
    // schema-valid profile the adapter cannot serve would be stored and then
    // silently disable every route in this namespace.
    validate: (value) => {
      // Stored catalog drift must not prevent registration of the repair UI;
      // the reserved-route checks still apply because managed routes share
      // this namespace.
      if (registering) {
        assertReservedRoutes(value)
        resolveProfiles(value.providers, 'deferred', installed)
      } else {
        assertPersonalProfiles(value, current(), installed)
      }
    },
    setSource: (source) => {
      current = source
    },
    onChange: () => {
      // Named here rather than left to the settings watcher: `assertServiceable`
      // cannot see the llm registry, so a profile claiming a route another
      // adapter family owns is stored successfully and only fails at this swap.
      // Without its own diagnostic that refusal reaches the operator as a
      // generic "settings: watcher failed", naming neither the route nor why it
      // is not serving. The previous routes keep serving either way.
      registering = false
      applyProfileChange()
    },
  })
}
