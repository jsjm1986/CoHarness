/**
 * Models settings page store: one snapshot joining the configurable-provider
 * directory (`llm.providers`), the settings namespaces (shared settings mirror),
 * and the referenced credentials (`credentials.describe`). The host stays the
 * single fact source — every mutation writes through the wire and the page
 * re-renders from the next describe, pushed or refetched.
 */

import type {
  ConfigurableProviderView, CredentialView, IApiClient, ModelProviderGroup, SettingsNamespaceView,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { SettingsWritableReason, SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { SettingsDescribeFace } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SettingsSchemaOperations } from './schema-operations.ts'

/**
 * Any route key walks a dict schema to the same profile node, so the lookup
 * names one that cannot collide with a configured route.
 */
const PROBE_ROUTE = '\u0000probe'

/** One provider row the page renders. */
export interface ProviderRow {
  /** The directory entry (route id, display name, settings address, live state). */
  entry: ConfigurableProviderView
  /** Whether any layer configures this provider (its profile resolves). */
  configured: boolean
  /** Whether the user layer alone carries the profile (removal restores the base). */
  removable: boolean
  /** The credential reference the resolved profile names, when one does. */
  apiKeyEnv: string | undefined
  /** Credential state for {@link apiKeyEnv}, once described. */
  credential: CredentialView | undefined
  /**
   * Credential state for the page's own derived reference — the one the
   * editor resolves for this row while the profile names none — described
   * only for keyless rows. The provider-card seat's `keyConfigured` fact for
   * dormant and keyless rows, matching the editor's derivation rule.
   */
  derivedCredential?: CredentialView
  /**
   * Described state for each catalog-declared native authentication reference
   * of a keyless row — the environment names the route authenticates with
   * while the profile names no credential. Endpoint-construction variables
   * (`baseURLEnv`) are excluded.
   */
  credentialChecks?: Record<string, CredentialView>
  /** Models the current runtime policy permits through this route. */
  models: readonly ModelProviderGroup['models'][number][]
  /** Provider catalog failure, when model listing failed for this route. */
  catalogFailure: string | undefined
}

/** Page snapshot. */
export interface ModelsSettingsState {
  status: 'idle' | 'loading' | 'onboarding-ready' | 'ready' | 'error'
  /** Whole-load failure text; row-level write failures stay in the editor. */
  error: string | null
  /** A confirmed project change awaiting its first successful directory refresh. */
  projectChange?: 'saved' | 'deleted'
  /** Credential enrichment failure; provider/settings rows remain usable. */
  credentialError: string | null
  /** Whether the settings provider accepts writes. */
  writable: boolean
  /** Why model configuration is read-only, when known. */
  writableReason?: SettingsWritableReason
  /** Every configurable provider joined with its configured/credential state. */
  rows: readonly ProviderRow[]
  /** Namespace views by ns, for the editor's schema/layers/secrets. */
  namespaces: ReadonlyMap<string, SettingsNamespaceView>
}

/**
 * Human text for a rejected wire call. A transport failure rejects with an
 * Error; a host or a runtime can reject with anything, and the page still has
 * to say something.
 * @param error - the rejection value.
 * @returns the message to show.
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Derive the conventional credential reference for a provider route: the v1
 * page never asks for an environment-variable name, so a typed key stores
 * under this derived reference and the profile records it as `apiKeyEnv`.
 * Organization-managed cards add the `DSH_` prefix so their references stay
 * distinct from personal credentials.
 * @param provider - provider route id (e.g. `anthropic`, `minimax-cn`).
 * @param scope - ownership scope; organization references use the `DSH_` prefix.
 * @param projectId - public project id required for project scope.
 * @returns the derived reference name (e.g. `MINIMAX_CN_API_KEY` or `DSH_ORG_PRIMARY_API_KEY`).
 */
export function deriveKeyRef(
  provider: string,
  scope: 'personal' | 'organization' | 'project' = 'personal',
  projectId?: number,
): string {
  if (scope === 'project' && (!Number.isSafeInteger(projectId) || (projectId as number) <= 0)) {
    throw new Error('project credential derivation requires a positive project id')
  }
  const prefix = scope === 'organization'
    ? 'DSH_'
    : scope === 'project'
      ? `DSH_PROJECT_${String(projectId ?? 0)}_`
      : ''
  const normalized = provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  // Keep the familiar names for conventional routes, but add a short stable
  // suffix for arbitrary ids so `a-b` and `a_b` cannot share one credential.
  const conventional = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(provider)
  let hash = 2166136261
  for (const char of provider) { hash ^= char.codePointAt(0) ?? 0; hash = Math.imul(hash, 16777619) }
  const suffix = (hash >>> 0).toString(36).toUpperCase()
  const rawStem = normalized === '' ? `PROVIDER_${suffix}` : conventional ? normalized : `${normalized}_${suffix}`
  const stem = /^[A-Z_]/.test(rawStem) ? rawStem : `PROVIDER_${rawStem}`
  return `${prefix}${stem}_API_KEY`
}

/**
 * The wire protocols a hand-declared route may name, read out of the owning
 * namespace's own schema. This stays a schema read rather than a wire field so
 * the choices the page offers cannot drift from the ones the adapter accepts:
 * both come from the same `Config`.
 * @param namespace - the namespace view whose schema declares the profile shape.
 * @param schema - settings schema operations.
 * @returns the protocol identifiers, or an empty list when the schema has none.
 */
export function protocolChoices(
  namespace: SettingsNamespaceView | undefined,
  schema: SettingsSchemaOperations,
): string[] {
  if (namespace === undefined) return []
  const node = schema.nodeAtPath(schema.rehydrate(namespace.schema), ['providers', PROBE_ROUTE, 'api'])
  const list = (node as { type?: string; list?: readonly { value?: unknown }[] } | undefined)
  if (list?.type !== 'union' || list.list === undefined) return []
  return list.list.map(entry => entry.value).filter((value): value is string => typeof value === 'string')
}

/**
 * The reasoning levels a hand-declared route's models may declare, read out of
 * the owning namespace's own schema for the same reason as
 * {@link protocolChoices}: the levels the page offers and the keys the
 * adapter accepts in `reasoningEfforts` come from the same `Config`.
 * @param namespace - the namespace view whose schema declares the profile shape.
 * @param schema - settings schema operations.
 * @returns the levels in the schema's escalation order, or an empty list when the schema has none.
 */
export function reasoningLevelChoices(
  namespace: SettingsNamespaceView | undefined,
  schema: SettingsSchemaOperations,
): string[] {
  if (namespace === undefined) return []
  const path = ['providers', PROBE_ROUTE, 'models', '0', 'reasoningEfforts']
  const node = schema.nodeAtPath(schema.rehydrate(namespace.schema), path)
  // `false | { [level]: value }`: the dict branch's key schema lists the levels.
  const branches = (node as { list?: readonly { type?: string; sKey?: unknown }[] } | undefined)?.list ?? []
  const keys = branches.find(branch => branch.type === 'dict')?.sKey as { list?: readonly { value?: unknown }[] } | undefined
  return (keys?.list ?? []).map(entry => entry.value).filter((value): value is string => typeof value === 'string')
}

/**
 * The environment references a keyless route authenticates with natively —
 * the catalog's declared `nativeAuth.env` names minus any that construct the
 * endpoint rather than carry a credential.
 * @param entry - the directory row to inspect.
 * @returns the native credential references, possibly empty.
 */
function nativeAuthRefsOf(entry: ConfigurableProviderView): string[] {
  const endpoint = entry.baseURLEnv ?? []
  return (entry.nativeAuth?.env ?? []).filter(ref => !endpoint.includes(ref))
}

/**
 * The credential reference the page derives for a keyless row, under the
 * ownership scope the directory entry itself declares. External routes owe
 * this page no credential, and a project route without its project id cannot
 * name one — both contribute nothing to the describe.
 * @param entry - the directory row to inspect.
 * @returns the derived credential reference, or undefined when none applies.
 */
function derivedKeyRefOf(entry: ConfigurableProviderView): string | undefined {
  if (entry.management === 'external') return undefined
  if (entry.management === 'project' && entry.projectId === undefined) return undefined
  return deriveKeyRef(entry.provider, entry.management, entry.projectId)
}

/** The credential reference a resolved profile names (its `apiKeyEnv` field). */
function apiKeyEnvOf(
  namespace: SettingsNamespaceView | undefined,
  path: readonly string[],
  schema: SettingsSchemaOperations,
): string | undefined {
  if (namespace === undefined) return undefined
  const profile = schema.getPath(namespace.value, path)
  if (typeof profile !== 'object' || profile === null) return undefined
  const ref = (profile as { apiKeyEnv?: unknown }).apiKeyEnv
  return typeof ref === 'string' && ref.length > 0 ? ref : undefined
}

/** The models settings page controller (one per settings surface). */
export class ModelsSettingsStore {
  /** The snapshot the section renders from (uSES-safe store). */
  readonly store: SnapshotStore<ModelsSettingsState> = createSnapshotStore<ModelsSettingsState>({
    status: 'idle', error: null, credentialError: null, writable: false, rows: [], namespaces: new Map(),
  })

  /** Latest load wins; an older response never overwrites a newer one. */
  private generation = 0
  /** Callers follow the current refresh's outcome, including callers whose read was superseded. */
  private readonly pendingLoads = new Set<PromiseWithResolvers<void>>()

  /**
   * @param api - the wire face (credentials/llm domains, and settings writes).
   * @param describeFace - the shared mirror's describe face (namespace views and writability).
   */
  constructor(
    private readonly api: Pick<IApiClient, 'settings' | 'credentials' | 'llm'>,
    private readonly schema: SettingsSchemaOperations,
    private readonly describeFace: SettingsDescribeFace,
  ) {}

  /**
   * Check whether an organization-managed route can serve requests before reading settings or credentials.
   * @returns settlement of this onboarding check or its superseding full refresh.
   */
  loadForOnboarding(): Promise<void> {
    if (this.store.getSnapshot().status !== 'idle') {
      if (this.pendingLoads.size === 0) return Promise.resolve()
      const joined = Promise.withResolvers<void>()
      this.pendingLoads.add(joined)
      return joined.promise
    }
    return this.refresh(true)
  }

  /**
   * Refresh the whole page snapshot: the provider directory and the mirror's
   * settings answer in parallel, then one batched credential describe over
   * every referenced ref. Provider failure or absence of an initial settings
   * answer keeps the last good rows and surfaces an error; a failed settings
   * refresh reuses the mirror's held view. Concurrent callers resolve only
   * after the current refresh publishes its ready or error snapshot.
   * @param projectChange - completed project write to acknowledge if this read fails.
   * @returns resolution after the current snapshot is published.
   * @throws the current read's unexpected rejection; superseded rejections are ignored.
   */
  load(projectChange?: ModelsSettingsState['projectChange']): Promise<void> {
    return this.refresh(false, projectChange)
  }

  private refresh(onboarding: boolean, projectChange?: ModelsSettingsState['projectChange']): Promise<void> {
    const pending = Promise.withResolvers<void>()
    this.pendingLoads.add(pending)
    const generation = ++this.generation
    void this.read(generation, onboarding, projectChange).then(
      () => { this.settleLoads(generation, (load) => { load.resolve() }) },
      (error: unknown) => { this.settleLoads(generation, (load) => { load.reject(error) }) },
    )
    return pending.promise
  }

  /** Publish the current read only while its generation still owns the surface. */
  private async read(generation: number, onboarding: boolean, projectChange?: ModelsSettingsState['projectChange']): Promise<void> {
    this.store.update((s) => {
      s.status = 'loading'
      s.error = null
      if (projectChange !== undefined) s.projectChange = projectChange
    })
    let providersResponse: Awaited<ReturnType<IApiClient['llm']['providers']>>
    let modelsResponse: Awaited<ReturnType<IApiClient['llm']['models']>>
    try {
      ;[providersResponse, modelsResponse] = await Promise.all([
        this.api.llm.providers({}),
        this.api.llm.models({}),
        onboarding ? undefined : this.describeFace.ensure(),
      ])
      if (generation !== this.generation) return
      if (onboarding && providersResponse.result.ok && modelsResponse.result.ok) {
        const available = new Set(modelsResponse.result.value.groups.filter(group => group.models.length > 0).map(group => group.id))
        if (providersResponse.result.value.providers.some(entry => entry.active && entry.management === 'organization' && available.has(entry.provider))) {
          this.store.update((state) => { state.status = 'onboarding-ready' })
          return
        }
        await this.describeFace.ensure()
      }
    } catch (error) {
      // The wire's unexpected kind still publishes a failure — the page shows
      // its error surface instead of spinning forever — while the rejection
      // itself reaches every waiting load() caller.
      if (generation === this.generation) this.failLoad(messageOf(error))
      throw error
    }
    if (generation !== this.generation) return
    if (!providersResponse.result.ok) { this.failLoad(providersResponse.result.error.message); return }
    if (!modelsResponse.result.ok) { this.failLoad(modelsResponse.result.error.message); return }
    const mirrored = this.describeFace.getSnapshot()
    if (mirrored.view === undefined) {
      this.failLoad(mirrored.error ?? 'settings are unavailable in this browser')
      return
    }
    const providers = providersResponse.result.value.providers
    const modelGroups = modelsResponse.result.value.groups
    const modelFailures = modelsResponse.result.value.failures
    const writable = mirrored.view.writable
    const views = mirrored.view.namespaces
    const namespaces = new Map(views.map(view => [view.ns, view]))
    const modelsByProvider = new Map(modelGroups.map(group => [group.id, group.models]))
    const failuresByProvider = new Map(modelFailures.map(failure => [failure.id, failure.message]))
    const rows: ProviderRow[] = providers.map((entry) => {
      const namespace = namespaces.get(entry.settingsNs)
      const configured = namespace !== undefined
        && (entry.settingsPath.length === 0 || this.schema.getPath(namespace.value, entry.settingsPath) !== undefined)
      const removable = namespace !== undefined
        && entry.settingsPath.length > 0
        && this.schema.hasPath(namespace.user, entry.settingsPath)
        && !this.schema.hasPath(namespace.base, entry.settingsPath)
      return {
        entry,
        configured,
        removable,
        apiKeyEnv: apiKeyEnvOf(namespace, entry.settingsPath, this.schema),
        credential: undefined,
        models: modelsByProvider.get(entry.provider) ?? [],
        catalogFailure: failuresByProvider.get(entry.provider),
      }
    })
    const refs = [...new Set(rows.flatMap((row) => {
      if (row.apiKeyEnv !== undefined) return [row.apiKeyEnv]
      const derived = derivedKeyRefOf(row.entry)
      return [...derived === undefined ? [] : [derived], ...nativeAuthRefsOf(row.entry)]
    }))]
    const credentials: Record<string, CredentialView> = {}
    let credentialError: string | null = null
    if (refs.length > 0) {
      try {
        // The describe payload caps `refs` at 64 on the wire schema; catalog
        // surfaces with many keyless rows (each contributing native-auth refs)
        // exceed it, so the join describes in slices and merges. Credential
        // state is an enrichment for the Models page: neither a business
        // rejection nor a transport failure fails the load, and the onboarding
        // projection below retains the failure distinction.
        const slices: string[][] = []
        for (let index = 0; index < refs.length; index += 64) slices.push(refs.slice(index, index + 64))
        for (const response of await Promise.all(slices.map(slice => this.api.credentials.describe({ refs: slice })))) {
          if (response.result.ok) Object.assign(credentials, response.result.value.credentials)
          else credentialError ??= response.result.error.message
        }
      } catch (error) {
        credentialError = messageOf(error)
      }
    }
    if (generation !== this.generation) return
    this.store.update((s) => {
      s.status = 'ready'
      s.error = null
      delete s.projectChange
      s.credentialError = credentialError
      s.writable = writable
      const reason = this.describeFace.getSnapshot().view?.writableReason
      if (reason === undefined) delete s.writableReason
      else s.writableReason = reason
      s.rows = rows.map((row) => {
        const named = row.apiKeyEnv === undefined ? undefined : credentials[row.apiKeyEnv]
        const derivedRef = row.apiKeyEnv === undefined ? derivedKeyRefOf(row.entry) : undefined
        const derived = derivedRef === undefined ? undefined : credentials[derivedRef]
        const nativeRefs = row.apiKeyEnv === undefined ? nativeAuthRefsOf(row.entry) : []
        const credentialChecks = Object.fromEntries(
          nativeRefs.flatMap(ref => credentials[ref] === undefined ? [] : [[ref, credentials[ref]]] as const),
        )
        return {
          ...row,
          ...named === undefined ? {} : { credential: named },
          ...derived === undefined ? {} : { derivedCredential: derived },
          ...nativeRefs.length === 0 ? {} : { credentialChecks },
        }
      })
      s.namespaces = namespaces
    })
  }

  /** Settle callers only while this read still owns the current refresh. */
  private settleLoads(generation: number, settle: (load: PromiseWithResolvers<void>) => void): void {
    if (generation !== this.generation) return
    const pending = [...this.pendingLoads]
    this.pendingLoads.clear()
    for (const load of pending) settle(load)
  }

  /** Publish the current joined read's failure text. */
  private failLoad(message: string): void {
    this.store.update((s) => {
      s.status = 'error'
      s.error = message
    })
  }
}

/**
 * Whether a joined row can serve model requests as it stands: the route is
 * registered with the adapter registry, and whatever credential its resolved
 * profile names is stored. A profile naming no reference authenticates through
 * the provider's own path (the Bedrock chain, Vertex ADC, a gateway that needs
 * nothing), as does a live route with no settings address at all, so neither
 * owes this page a key.
 * @param row - one joined provider row.
 * @returns whether the user already has this provider to talk to.
 */
export function providerUsable(row: ProviderRow): boolean {
  if (!row.entry.active) return false
  if (row.entry.management === 'organization') return row.models.length > 0
  if (row.apiKeyEnv === undefined) return true
  return row.credential?.configured === true
}

/** First-run onboarding readiness derived only from the shared Models join. */
export type OnboardingReadiness =
  | { kind: 'loading' }
  | { kind: 'adapter-absent' }
  | { kind: 'provider-ready' }
  | { kind: 'credential-missing' }
  | {
    kind: 'unavailable'
    reason:
      | 'load-failed'
      | 'provider-inactive'
      | 'credentials-unavailable'
      | 'settings-read-only'
      | 'credential-read-only'
  }

/**
 * Project first-run readiness from the provider/settings/credential join used
 * by the Models page. The step exists to leave the user with a model to talk
 * to, so ANY usable provider ends it; only when none exists does the official
 * DeepSeek route — the one route the prompt can offer a key field for — decide
 * whether prompting can help. A missing official configurable-provider
 * declaration means the adapter is not repairable by navigating to Models.
 * @param state - current shared Models join snapshot.
 * @returns the onboarding state without reading a parallel fact source.
 */
export function onboardingReadiness(state: ModelsSettingsState): OnboardingReadiness {
  if (state.status === 'onboarding-ready') return { kind: 'provider-ready' }
  if ((state.status === 'idle' || state.status === 'loading') && state.rows.length === 0) {
    return { kind: 'loading' }
  }
  if (state.status === 'error') {
    return {
      kind: 'unavailable',
      reason: 'load-failed',
    }
  }
  if (state.rows.some(providerUsable)) return { kind: 'provider-ready' }
  const row = state.rows.find(candidate =>
    candidate.entry.provider === 'deepseek-official'
    && candidate.entry.settingsNs === 'llm-deepseek'
    && candidate.entry.settingsPath.length === 0)
  if (row === undefined) return { kind: 'adapter-absent' }
  if (!row.entry.active) {
    return {
      kind: 'unavailable',
      reason: 'provider-inactive',
    }
  }
  // Past the usable gate an active route names a reference it has no stored
  // credential for, so the remaining questions are all about that credential.
  if (state.credentialError !== null || row.credential === undefined) {
    return {
      kind: 'unavailable',
      reason: 'credentials-unavailable',
    }
  }
  if (!state.writable) {
    return {
      kind: 'unavailable',
      reason: 'settings-read-only',
    }
  }
  if (!row.credential.writable) {
    return {
      kind: 'unavailable',
      reason: 'credential-read-only',
    }
  }
  return { kind: 'credential-missing' }
}
