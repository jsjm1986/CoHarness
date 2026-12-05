/**
 * ModelDirectoryResolver (`ctx.modelDirectories`): the root owner of per-session
 * {@link ModelDirectory} instances. Both selection entries (the /model popup
 * and the composer model seat) resolve their session's directory through
 * this service, which is what makes the dual entry one shared state.
 *
 * Each directory's invalidations and composer block belong to both its
 * Session scope and this service. Either owner can be unloaded first.
 */
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type {
  ConnectionHandle, ModelSelection, RpcError, SessionId,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { ISessions } from '@deepseek-ai/dsh-client-runtime/client'
import { ModelDirectory } from './directory.ts'
import type { ModelInputCapability } from './capabilities.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    modelDirectories: ModelDirectoryResolver
  }
}

/** Live mutable state in one holder (service methods run behind the caller-ctx tracker). */
interface LiveState {
  readonly directories: Map<SessionId, { directory: ModelDirectory; dispose: () => Promise<void> }>
  closed: boolean
}

/** The `ctx.modelDirectories` session model-selection service. */
export class ModelDirectoryResolver extends Service {
  static inject = ['connection', 'sessions', 'remote']

  private readonly live: LiveState = { directories: new Map(), closed: false }

  /** Localized composer-block copy; this plugin owns the string it raises. */
  private readonly blockReason: () => string
  /** Product copy for a rejected model selection, shared by both entries. */
  private readonly formatSelectionError: ((
    error: RpcError,
    selection: ModelSelection,
    modelName: string,
    capability: ModelInputCapability | undefined,
  ) => string) | undefined
  private readonly formatTransportError: ((operation: 'load' | 'select') => string) | undefined

  /**
   * @param ctx - context that owns the model directory service.
   * @param config - localized callbacks for composer blocking and selection failures.
   */
  constructor(ctx: Context, config: {
    blockReason: () => string
    formatSelectionError?: (
      error: RpcError,
      selection: ModelSelection,
      modelName: string,
      capability: ModelInputCapability | undefined,
    ) => string
    formatTransportError?: (operation: 'load' | 'select') => string
  }) {
    super(ctx, 'modelDirectories')
    const { live } = this
    ctx.effect(() => async () => {
      live.closed = true
      await Promise.all([...live.directories.values()].map(entry => entry.dispose()))
    }, 'ui-model-selection: release Session directories')
    this.blockReason = config.blockReason
    this.formatSelectionError = config.formatSelectionError
    this.formatTransportError = config.formatTransportError
  }

  /**
   * Resolve the per-session shared directory (lazy; the scope disposer
   * removes and disposes it). Unknown sessions fail loud.
   * @param sessionId - the owning session.
   * @returns the resident directory both entries share.
   */
  directoryFor(sessionId: SessionId): ModelDirectory {
    const { live } = this
    if (live.closed) throw new Error('Model directory service was disposed')
    const existing = live.directories.get(sessionId)
    if (existing !== undefined) return existing.directory
    const sessions = this.ctx.get('sessions') as ISessions
    const actx = sessions.scope(sessionId)
    if (actx === undefined) throw new Error(`ui-model-selection: session "${String(sessionId)}" resolved no scope`)
    const connection = this.ctx.get('connection') as ConnectionHandle
    const target = sessions.runtimeTargetFor?.(sessionId)
    const transport = target === undefined ? connection : connection.forTarget?.(target)
    if (transport === undefined) throw new Error('Model Runtime connection is unavailable')
    const api = transport.api
    const directory = new ModelDirectory(
      api.sessions,
      sessionId,
      () => sessions.subagentAddress(sessionId) === undefined,
      this.formatSelectionError,
      this.formatTransportError,
    )
    const remote = (actx.get('remote') as Context['remote']).$forTarget(target)
    const conversation = this.ctx.get('conversation')
    const refresh = (): void => { void directory.load().catch(() => undefined) }
    const { blockReason } = this
    const dispose = actx.effect(function* () {
      yield () => {
        directory.dispose()
        live.directories.delete(sessionId)
      }
      yield remote.$on('llm/adapters-updated', refresh)
      yield remote.$on('settings/document-updated', refresh)
      yield target === undefined ? actx.on('connection/reset', () => { directory.resetConnected() })
        : transport.state.subscribe(() => {
          if (transport.state.getSnapshot() === 'connected') directory.resetConnected()
        })
      if (conversation !== undefined) {
        const publish = (): void => {
          conversation.blocks.set(sessionId, directory.store.getSnapshot().routable === false
            ? { reason: blockReason() } : undefined)
        }
        publish()
        yield () => { conversation.blocks.set(sessionId, undefined) }
        yield directory.store.subscribe(publish)
      }
    }, 'ui-model-selection: Session directory')
    live.directories.set(sessionId, { directory, dispose })
    return directory
  }
}
