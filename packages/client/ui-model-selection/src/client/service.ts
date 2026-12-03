/**
 * ModelDirectoryResolver (`ctx.modelDirectories`): the root owner of per-session
 * {@link ModelDirectory} instances. Both selection entries (the /model popup
 * and the composer model seat) resolve their session's directory through
 * this service, which is what makes the dual entry one shared state.
 *
 * Per-session storage follows the client service pattern (InputTriggerService /
 * CommandUiRuntime): a lazy service-internal map whose entry is deleted by the
 * owning scope's disposer. The host `dsh-scope` ScopedLayers registry does
 * does not belong here: it derives scope from the host carrier mechanism
 * (object-keyed), while client scopes tag contexts with branded SessionId
 * strings, and it models global+shadow named registries — this is a
 * per-session singleton with no global layer to merge.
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
  /** Per-session directories; entries are deleted by their scope disposer. */
  readonly directories: Map<SessionId, ModelDirectory>
}

/** The `ctx.modelDirectories` session model-selection service. */
export class ModelDirectoryResolver extends Service {
  static inject = ['connection', 'sessions', 'remote']

  private readonly live: LiveState = { directories: new Map() }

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
   * @param ctx - owning root context (the service registers itself as `models`).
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
    const existing = live.directories.get(sessionId)
    if (existing !== undefined) return existing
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
    live.directories.set(sessionId, directory)
    const remote = (actx.get('remote') as Context['remote']).$forTarget(target)
    const refresh = (): void => { void directory.load().catch(() => undefined) }
    actx.effect(() => {
      const disposers = [remote.$on('llm/adapters-updated', refresh), remote.$on('settings/document-updated', refresh),
        target === undefined ? actx.on('connection/reset', () => { directory.resetConnected() })
          : transport.state.subscribe(() => {
            if (transport.state.getSnapshot() === 'connected') directory.resetConnected()
          })]
      return () => { for (const dispose of disposers) dispose() }
    }, 'ui-model-selection: owning Runtime invalidations')
    // The composer cannot read this plugin (the dependency runs one way), so
    // the block is pushed: the Host says whether an adapter serves the
    // session's route, and only a definite `false` makes the input inert.
    // `null` — before the first load, or after one failed — must not, or a
    // slow or unreachable Host would lock a working composer.
    const conversation = this.ctx.get('conversation')
    if (conversation !== undefined) {
      const publish = (): void => {
        conversation.blocks.set(sessionId, directory.store.getSnapshot().routable === false
          ? { reason: this.blockReason() }
          : undefined)
      }
      publish()
      actx.effect(() => {
        const stop = directory.store.subscribe(publish)
        return () => {
          stop()
          conversation.blocks.set(sessionId, undefined)
        }
      }, 'ui-model-selection: composer block')
    }
    actx.effect(() => () => {
      directory.dispose()
      live.directories.delete(sessionId)
    }, 'ui-model-selection: session directory')
    return directory
  }
}
