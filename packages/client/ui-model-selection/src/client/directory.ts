/**
 * Per-session model directory: the ONE state both selection entries share.
 * The /model popup and the composer-seat selector load through the same
 * controller and submit through the same selectModel call, so the host stays
 * the single fact source and the store is one shared echo — a switch made in
 * either entry is what the other shows next.
 */
import type {
  IApiClient, ModelCatalogFailure, ModelProviderGroup, ModelSelection, RpcError, SessionId, SessionModels,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { modelInputCapability, type ModelInputCapability } from './capabilities.ts'
import { en } from './locales.ts'

/** Directory snapshot both entries render from. */
export interface ModelDirectoryState {
  /** Model selection the host reports for the next assembled step; null before the first load. */
  current: ModelSelection | null
  /**
   * Whether an adapter serves the current selection's provider, as the host reports
   * it — null before the first load, which is NOT the same as blocked. Read
   * this rather than "current matches no group": catalog membership is
   * advisory, so a route serving a model it stopped advertising is missing
   * from the groups yet perfectly usable.
   */
  routable: boolean | null
  /** Successfully loaded provider groups (last good load). */
  groups: readonly ModelProviderGroup[]
  /** Provider-local failures from the last load; usable groups stay usable. */
  failures: readonly ModelCatalogFailure[]
  /** Lifecycle of the in-flight operation. */
  status: 'idle' | 'loading' | 'ready' | 'selecting' | 'error'
  /** Current selection attempt, retained until settlement or a connection reset. */
  pending: ModelSelection | null
  /** Whole-request or selection failure text; null when none. */
  error: string | null
}

type SelectionErrorFormatter = (
  error: RpcError,
  selection: ModelSelection,
  modelName: string,
  capability: ModelInputCapability | undefined,
) => string

/** One Session's shared model directory, owned by its Session scope and the model-selection plugin. */
export class ModelDirectory {
  /** The shared snapshot both entries render from (uSES-safe store). */
  readonly store: SnapshotStore<ModelDirectoryState> = createSnapshotStore<ModelDirectoryState>({
    current: null, routable: null, groups: [], failures: [], status: 'idle', pending: null, error: null,
  })

  /** Reads can supersede other reads, but only a newer selection or reset retires a confirmed write. */
  private generation = 0
  private latestSelection = 0
  private readonly lifetime = new AbortController()

  /**
   * @param sessions - the session wire face (captured from the plugin's root connection).
   * @param sessionId - the owning session.
   * @param available - whether this session may use Agent-bound model RPCs.
   * @param formatSelectionError - optional product copy for a rejected model selection.
   * @param formatTransportError - localized recovery copy; standalone directories default to English.
   */
  constructor(
    private readonly sessions: Pick<IApiClient['sessions'], 'models' | 'selectModel'>,
    private readonly sessionId: SessionId,
    private readonly available: () => boolean,
    private readonly formatSelectionError?: SelectionErrorFormatter,
    private readonly formatTransportError: (operation: 'load' | 'select') => string = operation =>
      en[operation === 'load' ? 'error.loadTransport' : 'error.selectionUnconfirmed'],
  ) {}

  /**
   * Refresh the advisory directory (both entries call this on open).
   * Failure preserves the last good groups and current selection.
   * @returns the fresh directory value.
   * @throws The original transport error; the current operation also publishes retryable error state.
   */
  async load(): Promise<SessionModels> {
    this.assertAvailable()
    const generation = ++this.generation
    const refreshing = this.store.getSnapshot().pending !== null
    if (!refreshing) this.store.update((s) => { s.status = 'loading'; s.error = null })
    let response: Awaited<ReturnType<IApiClient['sessions']['models']>>
    try {
      response = await this.sessions.models({ sessionId: this.sessionId }, this.lifetime.signal)
    } catch (error: unknown) {
      this.rejectTransport(generation, 'load', error)
    }
    const { result } = response
    if (this.lifetime.signal.aborted || generation !== this.generation) {
      if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
      return result.value
    }
    if (!result.ok) {
      if (!refreshing) this.store.update((s) => { s.status = 'error'; s.error = `${result.error.code}: ${result.error.message}` })
      throw new Error(`session.models failed: ${result.error.code}: ${result.error.message}`)
    }
    const { current, routable, groups, failures } = result.value
    this.store.update((s) => {
      s.current = current
      s.routable = routable
      s.groups = groups
      s.failures = failures
      if (refreshing) return
      s.status = 'ready'
      s.error = null
    })
    return result.value
  }

  /**
   * Select the complete provider/model/reasoning selection (both entries submit through here). Success
   * updates the shared current; failure surfaces on the store and throws so
   * each entry's own retry surface engages.
   * @param selection - provider, provider-owned model id, and optional adapter-owned effort.
   * @throws The original transport error without retrying an unconfirmed Host write.
   */
  async select(selection: ModelSelection): Promise<void> {
    this.assertAvailable()
    if (this.store.getSnapshot().pending !== null) throw new Error('Model selection is already in progress')
    const generation = ++this.generation
    this.latestSelection = generation
    this.store.update((s) => { s.status = 'selecting'; s.pending = selection; s.error = null })
    let response: Awaited<ReturnType<IApiClient['sessions']['selectModel']>>
    try {
      response = await this.sessions.selectModel({
        sessionId: this.sessionId,
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: selection.reasoningEffort },
      })
    } catch (error: unknown) {
      this.rejectTransport(generation, 'select', error)
    }
    const { result } = response
    if (this.lifetime.signal.aborted || generation !== this.latestSelection) {
      if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
      return
    }
    // A read launched before settlement may still carry the prior route or clear a rejection.
    ++this.generation
    if (!result.ok) {
      const model = this.modelInfo(selection)
      const message = this.formatSelectionError?.(result.error, selection, model.name, model.capability)
        ?? `${result.error.code}: ${result.error.message}`
      this.store.update((s) => { s.status = 'error'; s.pending = null; s.error = message })
      throw new Error(message)
    }
    // The Host validated the route before accepting it, so a selection that
    // landed is by construction one it can serve.
    this.store.update((s) => {
      s.current = result.value.selected
      s.routable = true
      s.status = 'ready'
      s.pending = null
      s.error = null
    })
  }

  /**
   * Drop the previous Host generation's projection and repull it. Clearing
   * first prevents an unconsumed process-local selection from being displayed
   * while the restarted Host has restored the last logged model selection.
   */
  resetConnected(): void {
    if (this.lifetime.signal.aborted) return
    this.latestSelection = ++this.generation
    this.store.update((s) => {
      s.current = null
      s.routable = null
      s.groups = []
      s.failures = []
      s.status = 'idle'
      s.pending = null
      s.error = null
    })
    if (!this.available()) return
    void this.load().catch(() => { /* the next menu open remains the explicit retry surface */ })
  }

  /** Cancel catalog reads and retire store publication. An admitted selection retains its Host acknowledgement. */
  dispose(): void {
    this.lifetime.abort()
  }

  private rejectTransport(generation: number, operation: 'load' | 'select', error: unknown): never {
    const current = operation === 'select'
      ? generation === this.latestSelection
      : generation === this.generation && this.store.getSnapshot().pending === null
    if (!this.lifetime.signal.aborted && current) {
      if (operation === 'select') ++this.generation
      const message = this.formatTransportError(operation)
      this.store.update((s) => { s.status = 'error'; s.pending = null; s.error = message })
    }
    throw error
  }

  private assertAvailable(): void {
    if (this.lifetime.signal.aborted) throw new Error('Model directory was disposed')
    if (!this.available()) {
      throw new Error('model selection is unavailable for addressed subagent sessions')
    }
  }

  private modelInfo(selection: ModelSelection): { name: string; capability: ModelInputCapability | undefined } {
    for (const group of this.store.getSnapshot().groups) {
      if (group.id !== selection.provider) continue
      const model = group.models.find(candidate => candidate.id === selection.model)
      if (model !== undefined) return { name: model.name, capability: modelInputCapability(model) }
    }
    return { name: selection.model, capability: undefined }
  }
}
