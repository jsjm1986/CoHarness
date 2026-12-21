/**
 * Host transport for the settings-namespace scope contract. The contract types
 * live in `dsh-client-runtime` (the common dependency of every feature that
 * owns a preference); this file owns the per-namespace derivation over the
 * shared {@link SettingsDescribeMirror} and the serialized write path, both of
 * which are Settings-surface concerns. Reads never touch the wire here: the
 * mirror is the one `settings.describe` reader, and every scope is a selector
 * over its snapshot.
 */

import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type {
  ConnectionHandle, IApiClient, SettingsNamespaceView, SettingsPathOpView,
} from '@deepseek-ai/dsh-api-remotes/client'
import {
  createSnapshotStore, type SettingsScope, type SettingsScopeSnapshot,
  type SettingsScopeSpec, type SettingsWritableReason, type SettingsWriteState,
  type SnapshotStore,
} from '@deepseek-ai/dsh-client-runtime/client'
// Type-only, and deliberately NOT `@deepseek-ai/dsh-api-remotes/client`: this
// package is reachable from the Host build graph through its feature-package
// callers, and api-remotes' Client face imports a Host-tsdown-generated
// `/remote` artifact, which would deadlock the Host tsc phase. The gateway's
// Client half declares `ctx.remote` with no generated import, and the
// allowlist's `types` subpath is a pure-type source file, so the pair supplies
// `$on` and its key face without dragging a build artifact in. The runtime
// `remote` injection belongs to the providing plugin's apply, which registers
// the mirror's invalidation subscriptions.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-remotes/types'
// The forwarded event's own declaration: `$on`'s key face is
// `Extract<keyof Events, keyof Selection>`, so the allowlist alone resolves to
// never — the owning package's client-safe, type-only subpath supplies the
// cordis `Events` entry (and with it the branded `SettingsNamespace`).
import type {} from '@deepseek-ai/dsh-settings/types'
import { DEVELOPER_TOOLS_NAMESPACE, type DeveloperToolsSettings } from '../developer-tools-settings.ts'
import { DeveloperToolsPreference } from './developer-tools.ts'
import type { SettingsSchemaService } from './schema.ts'
import { SettingsDescribeMirror, type SettingsDescribeFace } from './settings-mirror.ts'
import {
  AccountOrHostSettingsScopeController,
  AccountPreferencesMirror,
  AccountSettingsScopeController,
} from './account-scope.ts'

type SettingsFace = Pick<IApiClient, 'settings'>

/** Host settings scope supporting one atomic namespace mutation. */
export interface SettingsMutationScope<T> extends SettingsScope<T> {
  /**
   * Persist related fields together, rejecting the whole mutation on validation or revision failure.
   * @param ops - changes applied as one Host transaction.
   * @param expectedRevision - draft revision; omitted uses the latest queued namespace revision.
   * @returns settlement after the mutation and any recovery read.
   */
  mutate(ops: SettingsPathOpView[], expectedRevision?: number): Promise<void>
}

/**
 * One namespace's derived view over the shared describe mirror, plus that
 * namespace's serialized Host writes. Writes carry the latest known namespace
 * revision, fold their answers back into the mirror, and teardown waits for
 * the operation already crossing the wire.
 */
export class SettingsScopeController<T> implements SettingsMutationScope<T> {
  private readonly store: SnapshotStore<SettingsScopeSnapshot<T>>
  private tail: Promise<void> = Promise.resolve()
  private writeGeneration = 0
  private disposed = false
  private readonly unsubscribe: (() => void) | undefined
  /**
   * Revision answered by a superseded write still ahead of the mirror: the
   * mirror only folds the LATEST settlement in, so a queued successor takes
   * its fence from here first.
   */
  private pendingRevision: number | undefined

  /**
   * @param api - settings wire face (writes only; reads ride the mirror).
   * @param spec - namespace identity and optional narrowing decoder.
   * @param mirror - the shared describe mirror this scope derives from.
   * @param persistence - `host` uses the settings wire; `memory` is an explicit
   *   opt-in for callers that must not persist through the Host.
   * @param schema - settings-owned schema operations.
   */
  constructor(
    private readonly api: SettingsFace,
    private readonly spec: SettingsScopeSpec<T>,
    private readonly mirror: SettingsDescribeMirror,
    private readonly persistence: 'host' | 'memory',
    private readonly schema: SettingsSchemaService,
  ) {
    this.store = createSnapshotStore<SettingsScopeSnapshot<T>>({
      status: persistence === 'host' ? 'loading' : 'unavailable',
      value: undefined,
      base: undefined,
      user: undefined,
      revision: undefined,
      writable: false,
      writableReason: undefined,
      write: { status: 'idle' },
      mode: persistence,
    })
    if (persistence === 'host') {
      this.unsubscribe = mirror.subscribe(() => { this.derive() })
      this.derive()
    }
  }

  /** @returns the current sync snapshot (stable reference until the next change). */
  getSnapshot(): SettingsScopeSnapshot<T> {
    return this.store.getSnapshot()
  }

  /**
   * Observe snapshot replacements.
   * @param listener - invoked after each snapshot change.
   * @returns the disposer removing this listener.
   */
  subscribe(listener: () => void): () => void {
    return this.store.subscribe(listener)
  }

  /**
   * Queue one field write; see {@link SettingsScope.set} for the ordering,
   * revision, and recovery contract.
   * @param field - scalar field inside the namespace section.
   * @param value - JSON-shaped value selected by the user.
   * @returns settlement after the write and any latest-write recovery read.
   */
  set(field: string, value: unknown): Promise<void> {
    return this.mutate([{ op: 'set', path: [field], value }])
  }

  /**
   * Queue one field clear; see {@link SettingsScope.unset} for the ordering,
   * revision, and recovery contract.
   * @param field - scalar field inside the namespace section.
   * @returns settlement after the clear and any latest-write recovery read.
   */
  unset(field: string): Promise<void> {
    return this.mutate([{ op: 'unset', path: [field] }])
  }

  /**
   * Queue an atomic Host mutation through the shared namespace write queue.
   * @param ops - changes applied together by the Host.
   * @param expectedRevision - fixed draft revision, or the latest queued revision when omitted.
   * @returns settlement after the mutation and any recovery read.
   */
  mutate(ops: SettingsPathOpView[], expectedRevision?: number): Promise<void> {
    const generation = ++this.writeGeneration
    return this.enqueue(async () => {
      const before = this.getSnapshot()
      if (before.status !== 'ready' || !before.writable) {
        this.setWriteState({ status: 'blocked', reason: this.blockReason(before) })
        return
      }
      this.setWriteState({ status: 'saving' })
      const revision = expectedRevision ?? this.pendingRevision ?? this.getSnapshot().revision
      let response: Awaited<ReturnType<SettingsFace['settings']['mutate']>>
      try {
        response = await this.api.settings.mutate({
          ns: this.spec.namespace,
          ops,
          ...(revision === undefined ? {} : { expectedRevision: revision }),
        })
      } catch (settingsWriteFailure) {
        await this.recover(generation)
        if (generation !== this.writeGeneration || this.disposed) return
        this.setWriteState({
          status: 'error', code: 'transport', message: messageOf(settingsWriteFailure),
        })
        return
      }
      if (!response.result.ok) {
        await this.recover(generation)
        if (generation !== this.writeGeneration || this.disposed) return
        this.setWriteState({
          status: 'error', code: response.result.error.code, message: response.result.error.message,
        })
        return
      }
      if (this.disposed) return
      if (generation === this.writeGeneration) {
        this.pendingRevision = undefined
        this.mirror.acceptView(response.result.value)
        this.setWriteState({ status: 'idle' })
      } else {
        this.pendingRevision = response.result.value.revision
      }
    })
  }

  /** Reload Host state for the latest failed write; superseded failures leave recovery to it. */
  private async recover(generation: number): Promise<void> {
    if (this.disposed || generation !== this.writeGeneration) return
    this.pendingRevision = undefined
    await this.mirror.load()
  }

  /**
   * Stop queued operations, stop deriving, and wait for the current wire call
   * to settle.
   * @returns settlement after the controller reaches quiescence.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    this.writeGeneration += 1
    this.unsubscribe?.()
    await this.tail
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    if (this.persistence === 'memory' || this.disposed) return Promise.resolve()
    const task = this.tail.then(async () => {
      if (this.disposed) return
      await operation()
    })
    // The returned task carries its own settlement to the caller; the queue
    // tail is kept fulfilled so one failed subscriber cannot strand later operations.
    this.tail = task.catch(() => {})
    return task
  }

  private derive(): void {
    if (this.disposed) return
    const mirrored = this.mirror.getSnapshot()
    if (mirrored.view === undefined) return
    const { writable, writableReason } = mirrored.view
    const view = mirrored.view.namespaces.find(candidate => candidate.ns === this.spec.namespace)
    if (view === undefined) {
      this.store.update((draft) => {
        draft.status = 'unavailable'
        draft.writable = writable
        draft.writableReason = writableReason
      })
      return
    }
    const decoded = this.decode(view)
    const namespaceWritable = view.writable ?? writable
    const namespaceReason = view.writableReason ?? writableReason
    this.store.update((draft) => {
      draft.revision = view.revision
      draft.base = view.base
      draft.user = view.user
      draft.writable = namespaceWritable
      draft.writableReason = namespaceReason
      if (view.owner === undefined) delete draft.owner
      else draft.owner = view.owner
      draft.mode = 'host'
      if (decoded === undefined) return
      draft.status = 'ready'
      draft.value = decoded
    })
  }

  /** Publish one write state without touching the accepted settings value. */
  private setWriteState(write: SettingsWriteState): void {
    if (this.disposed) return
    this.store.update((draft) => { draft.write = write })
  }

  /** Resolve the stable reason shown when a caller reaches a blocked write. */
  private blockReason(snapshot: SettingsScopeSnapshot<T>): 'loading' | 'unavailable' | SettingsWritableReason {
    if (snapshot.status === 'loading') return 'loading'
    if (snapshot.status === 'unavailable') return 'unavailable'
    return snapshot.writableReason ?? 'provider'
  }

  private decode(view: SettingsNamespaceView): T | undefined {
    if (this.spec.decode !== undefined) return this.spec.decode(view.value)
    // Sections are plain objects by construction; schemastery alone would
    // resolve null or an array through object defaults instead of refusing.
    if (typeof view.value !== 'object' || view.value === null || Array.isArray(view.value)) return undefined
    let failure: string | undefined
    try {
      failure = this.schema.validate(this.schema.rehydrate(view.schema), view.value, 'resolved')
    } catch (_malformedSchemaEnvelope) {
      // A schema envelope this client cannot rehydrate vouches for no section;
      // the value is treated exactly like a schema-invalid one.
      return undefined
    }
    return failure === undefined ? view.value as T : undefined
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    settingsScope: SettingsScopeBinder
  }
}

/**
 * The settings domain's base service. Features that own a preference reach the
 * settings transport through this service rather than a shared function: the
 * client bundle purity gate forbids cross-plugin value imports and directs
 * cross-plugin collaboration through cordis services
 * (`packages/client/tsdown.client.ts`).
 */
export class SettingsScopeBinder extends Service {
  /** Public rescue pages use their own credential editor without accessing the settings document. */
  readonly rescueModels: boolean
  private readonly mirror: SettingsDescribeMirror
  private readonly accountMirror: AccountPreferencesMirror
  private readonly schema: SettingsSchemaService

  /**
   * @param ctx - the providing plugin's context.
   * @param config - the shared describe mirror every bound scope derives from,
   * plus the settings-owned schema operations.
   */
  constructor(ctx: Context, config: {
    mirror: SettingsDescribeMirror
    rescueModels?: boolean
    accountMirror?: AccountPreferencesMirror
    schema: SettingsSchemaService
  }) {
    super(ctx, 'settingsScope')
    this.mirror = config.mirror
    this.rescueModels = config.rescueModels === true
    this.accountMirror = config.accountMirror ?? new AccountPreferencesMirror(undefined)
    this.schema = config.schema
    // The shared developer-tool preference rides the provider's lifecycle so
    // every consumer observes one scope instead of rebinding the namespace.
    this.developerTools = new DeveloperToolsPreference(
      this.bind<DeveloperToolsSettings>({ namespace: DEVELOPER_TOOLS_NAMESPACE, source: 'account-or-host' }),
    )
  }

  /** Shared developer-tool preference; per-field writers still use {@link bind}. */
  readonly developerTools: DeveloperToolsPreference

  /**
   * The shared mirror's read/fold face for cross-namespace surfaces (schema
   * introspection, the served-namespace directory). Per-namespace consumers
   * use {@link bind}; both derive from the same snapshot, so they can never
   * disagree about the document.
   * @returns the describe face over the shared mirror.
   */
  describe(): SettingsDescribeFace {
    return this.mirror
  }

  /**
   * Keep a registration alive while the Host serves any of some namespaces:
   * `register` runs once one of them is in the describe mirror, and its
   * disposer runs when none is or when the returned disposer runs. A plugin
   * whose page edits a namespace another plugin owns registers the page
   * through this, so a deployment that never composed the owner shows no
   * trace of the page. The caller owns the returned disposer and wraps it in
   * `ctx.effect`; unlike {@link bind}, nothing is registered on the caller's
   * context here.
   * @param namespaces - the settings namespaces the registration follows.
   * @param register - registers the contribution, given every namespace the Host serves; returns its disposer.
   * @returns the disposer ending the watch and any live registration.
   */
  whileServed(namespaces: readonly string[], register: (served: ReadonlySet<string>) => () => void): () => void {
    let off: (() => void) | undefined
    const sync = (): void => {
      const served = new Set(this.mirror.getSnapshot().view?.namespaces.map(view => view.ns) ?? [])
      const watched = namespaces.some(namespace => served.has(namespace))
      if (watched && off === undefined) off = register(served)
      else if (!watched && off !== undefined) {
        off()
        off = undefined
      }
    }
    const unsubscribe = this.mirror.subscribe(sync)
    void this.mirror.ensure()
    sync()
    return () => {
      unsubscribe()
      off?.()
      off = undefined
    }
  }

  /**
   * Bind one namespace scope on the CALLER's plugin lifecycle — the service
   * proxy binds `this.ctx` to the caller at call time, so the scope's disposer
   * belongs to the calling fiber. The scope derives from the shared mirror
   * (whose invalidation subscriptions live with the providing plugin), so
   * binding adds no wire read of its own and activation never blocks on the
   * settings transport.
   * @param spec - domain-owned namespace contract.
   * @returns the bound scope consumed by the domain's services and rows.
   */
  bind<T>(spec: SettingsScopeSpec<T> & { source?: 'host' }): SettingsMutationScope<T>
  /**
   * Select account or fallback storage with the scalar preference interface.
   * @param spec - namespace and storage owner.
   * @returns a scope backed by the selected persistence provider.
   */
  bind<T>(spec: SettingsScopeSpec<T>): SettingsScope<T>
  /**
   * Bind the selected storage owner to the calling plugin lifetime.
   * @param spec - namespace, persistence owner and optional decoder.
   * @returns a derived scope; Host scopes additionally support atomic mutations.
   */
  bind<T>(spec: SettingsScopeSpec<T>): SettingsScope<T> {
    const ctx = this.ctx
    const connection = ctx.get('connection') as ConnectionHandle
    const source = spec.source ?? 'host'
    const host = source === 'account' ? undefined : new SettingsScopeController<T>(
      connection.api,
      spec,
      this.mirror,
      'host',
      this.schema,
    )
    const account = source === 'host'
      ? undefined
      : new AccountSettingsScopeController<T>(connection.accountPreferences, spec, this.accountMirror)
    const controller: SettingsScope<T> = source === 'account'
      ? account as SettingsScope<T>
      : source === 'account-or-host'
        ? new AccountOrHostSettingsScopeController(
          account as AccountSettingsScopeController<T>,
          host as SettingsScope<T>,
          this.accountMirror,
          spec.namespace,
        )
        : host as SettingsScope<T>
    ctx.effect(() => {
      if (source === 'host') void this.mirror.ensure()
      else if (source === 'account') void this.accountMirror.ensure()
      else {
        void this.accountMirror.ensure()
        void this.mirror.ensure()
      }
      return async () => {
        await disposeScope(controller)
      }
    }, `ui-settings: ${spec.namespace} settings scope`)
    return controller
  }
}

async function disposeScope(scope: SettingsScope<unknown>): Promise<void> {
  const candidate = scope as SettingsScope<unknown> & { dispose?: () => void | Promise<void> }
  await candidate.dispose?.()
}
