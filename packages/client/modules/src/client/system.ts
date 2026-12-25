/**
 * ClientModuleSystem — the implementation behind the {@link ClientModuleLoader}
 * contract. The conceptual contract (lazy CJS model, resolution branch order) is
 * documented on the public interfaces in `./manifest.ts`; this file owns the
 * state tables and the load/materialize machinery.
 */
import { CLIENT_CHUNK_FILE } from '../chunks.ts'
import { moduleBootstrapScript } from '../module-bootstrap.ts'
import { atRevision, parseBootManifest, readRelease, stripClientSuffix } from './manifest.ts'
import { ClientEntries } from './entries.ts'
import { removeOwnedStyles } from './entry-lifecycle.ts'
import type {
  BootManifest, BootModuleRow, ClientAsyncRequireOptions, ClientBundleRegistration, ClientBundleRequire,
  ClientModuleLoader, ClientModuleRecord, ClientModuleSystemOptions,
} from './manifest.ts'

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** File name of a package-local chunk specifier (`./client.<name>.js`), or undefined for any other specifier. */
function chunkFileOf(specifier: string): string | undefined {
  const fileName = specifier.slice(2)
  return specifier.startsWith('./') && CLIENT_CHUNK_FILE.test(fileName) ? fileName : undefined
}

/** Validate a `deps` list of `./client.<name>.js` specifiers and return their filenames in order. */
function chunkFilesOf(specifiers: readonly string[], subject: string): string[] {
  return specifiers.map((specifier) => {
    const fileName = chunkFileOf(specifier)
    if (fileName === undefined) {
      throw new Error(`client-modules: invalid chunk dependency ${JSON.stringify(specifier)} of ${subject}`)
    }
    return fileName
  })
}

/** Wait for every started task to settle, then rethrow the first failure in list order. */
async function settleAll(tasks: readonly Promise<void>[]): Promise<void> {
  for (const result of await Promise.allSettled(tasks)) {
    if (result.status === 'rejected') throw result.reason
  }
}

/** Internal module-table key for one package-local chunk. */
function chunkId(ownerId: string, fileName: string): string {
  return `${ownerId}/${fileName}`
}

/** Resolve a sibling chunk against the package's one-resource URL and current revision. */
function chunkUrl(row: BootModuleRow, fileName: string, rev: string): string {
  const url = atRevision(row.url, rev)
  const marker = '??'
  const resourceStart = url.indexOf(marker)
  const revisionStart = url.indexOf('&rev=', resourceStart + marker.length)
  const resource = resourceStart < 0 || revisionStart < 0
    ? undefined
    : url.slice(resourceStart + marker.length, revisionStart)
  // The combo route carries a synthetic `combo.js` filename for CDN caching;
  // sibling chunks live in the route's real directory, not under that name.
  const dirEnd = resourceStart < 0 ? -1 : url.lastIndexOf('/', resourceStart)
  if (resource !== `${row.id}/client.js` || dirEnd < 0) {
    throw new Error(`client-modules: cannot resolve chunk ${JSON.stringify(fileName)} from bundle URL ${url}`)
  }
  return `${url.slice(0, dirEnd)}/${row.id}/${fileName}?${url.slice(revisionStart + 1)}`
}

/** Snapshot element identities, including styles from previously loaded chunks of the same package. */
const styleSnapshot = (): ReadonlySet<Element> =>
  typeof document === 'undefined' ? new Set() : new Set(document.querySelectorAll('style'))

/**
 * Claim and inventory the <style> tags a factory injected during
 * materialization: preset-emitted tags arrive pre-tagged with data-plugin;
 * an untagged tag that was absent from `before` is claimed for the
 * materializing plugin (HMR bookkeeping).
 * @param id - package whose factory ran.
 * @param before - style elements present before factory execution.
 * @returns the materializing plugin's owned `data-plugin-css` inventory.
 */
const claimStyles = (id: string, before: ReadonlySet<Element>): string[] => {
  if (typeof document === 'undefined') return []
  for (const el of document.querySelectorAll('style:not([data-plugin])')) {
    if (!before.has(el)) el.setAttribute('data-plugin', id)
  }
  const owned: string[] = []
  for (const el of document.querySelectorAll('style[data-plugin]')) {
    if (el.getAttribute('data-plugin') !== id) continue
    owned.push(el.getAttribute('data-plugin-css') ?? id)
  }
  return owned
}

/**
 * The client module system: state tables plus the arrival/materialization
 * machinery implementing {@link ClientModuleLoader} (whose members carry the
 * contract documentation). Construction indexes the boot rows, retains the
 * already-materialized bootstrap module, and switches the HTML-installed
 * loader facade from its pending queue to live registration.
 */
export class ClientModuleSystem implements ClientModuleLoader {
  readonly version = 'client'
  manifest: BootManifest
  entries: ClientEntries
  readonly loadCache = new Map<string, ClientModuleRecord>()

  private readonly lifetime = new AbortController()
  private readonly seed: Map<string, unknown>
  /** Resolve a compiled package-asset reference against the carrier. */
  readonly resolveAsset: (reference: string) => string
  private readonly factories = new Map<string, ClientBundleRegistration & { rev: string | undefined }>()
  /** Module ids provided by `immediately` entry registrations (id -> owning factory registration). */
  private readonly provided = new Map<string, { ownerId: string; factory: ClientBundleRegistration['factory']; rev: string | undefined }>()
  /** Owner package id for every materialized entry, chunk, or provided module in loadCache. */
  private readonly owners = new Map<string, string>()
  private readonly bootstrapIds = new Set<string>()
  /** In-flight script transport per URL; every row in one batch shares it. */
  private readonly pendingArrival = new Map<string, { promise: Promise<void>; controller: AbortController; waiters: number }>()
  private readonly scriptLifetimes = new WeakMap<Element, AbortSignal>()
  /** One settlement per chunk prevents old-generation waiters from deleting a replacement factory. */
  private readonly pendingChunks = new Map<string, Promise<void>>()
  /** Owner generation captured by in-flight chunk requests and advanced on invalidation. */
  private readonly generations = new Map<string, number>()
  /** Single-resource combo URL selected by HMR after invalidating one row. */
  private readonly reloadTargets = new Map<string, { url: string; rev: string }>()
  /** Materialization re-entrancy guard: factory-form CJS cannot deliver partial exports, so a cycle is fatal. */
  private readonly materializing = new Set<string>()
  private readonly graphRows = new Map<string, BootModuleRow>()
  private readonly loadBundle: (url: string, optional: boolean, signal?: AbortSignal) => Promise<void>
  /** Batch URLs whose transport or execution already failed, keyed to the first attempt's failure
   * lines; rows still missing from them go straight to their one-resource URL. */
  private readonly failedBundleUrls = new Map<string, readonly string[]>()
  /** Every URL whose script has executed once; a batch among them is never requested again. */
  private readonly executedBundleUrls = new Set<string>()
  private readonly earlyTransportFailures = new Set<string>()

  /**
   * Build the module system over the parsed boot rows.
   * @param options - Parsed graph, platform seed, bootstrap module, registration facade, and transport.
   */
  constructor(options: ClientModuleSystemOptions) {
    this.manifest = options.manifest
    this.resolveAsset = options.resolveAsset ?? (reference => reference)
    this.entries = this.createEntries()
    this.seed = new Map(Object.entries(options.staticModules))
    const transport = options.loadBundle
    this.loadBundle = transport === undefined
      ? (url, optional, signal) => this.loadScript(url, optional, signal)
      : (url, _optional, signal) => transport(url, signal)

    for (const row of options.manifest.modules) {
      this.graphRows.set(row.id, row)
    }
    for (const [url, outcome] of options.preloadedBundles ?? []) {
      if (outcome === 'executed') this.executedBundleUrls.add(url)
      else this.earlyTransportFailures.add(url)
    }

    const bootstrapId = stripClientSuffix(options.bootstrapModule.id)
    this.bootstrapIds.add(bootstrapId)
    this.owners.set(bootstrapId, bootstrapId)
    this.loadCache.set(bootstrapId, {
      id: bootstrapId,
      exports: options.bootstrapModule.exports,
      styles: [],
      edges: new Set(),
    })

    const target = options.registrationTarget
    if (target.mode !== 'queue') {
      throw new Error('client-modules: window.__ModuleLoader__.create called after module-system boot')
    }
    const pending = target.pendingQueue.splice(0)
    // Switch first: a bundle that executes while pending registrations drain
    // must register live rather than append behind the drain.
    target.mode = 'live'
    target.load = (registration) => { this.register(registration) }
    for (const registration of pending) target.load(registration)
  }

  /** Compare an inline index script with this release's module registration queue.
   * @param text - source text of a bootstrap script.
   * @returns whether the installed module loader accounts for its effects.
   */
  isBootstrapScript(text: string): boolean { return text === moduleBootstrapScript }

  /**
   * Module-table id of a specifier. A seeded, registered, materialized, or provided specifier keeps its exact text;
   * otherwise `<package>/client` names the entry of `<package>`. Provided ids have no `/client` form.
   */
  private resolveModuleId(specifier: string): string {
    if (this.seed.has(specifier) || this.factories.has(specifier) || this.loadCache.has(specifier)
      || this.provided.has(specifier)) return specifier
    const stripped = stripClientSuffix(specifier)
    if (this.provided.has(stripped)) return specifier
    return stripped
  }

  /** Register one bundle factory and any provided module ids, rejecting duplicate or malformed registrations. */
  private register(registration: ClientBundleRegistration): void {
    if (this.lifetime.signal.aborted) return
    const script = typeof document === 'undefined' ? null : document.currentScript
    if (script !== null && this.scriptLifetimes.get(script)?.aborted) return
    const ownerId = stripClientSuffix(registration.id)
    if (registration.chunk !== undefined && !CLIENT_CHUNK_FILE.test(registration.chunk)) {
      throw new Error(`client-modules: invalid package-local chunk ${JSON.stringify(registration.chunk)}`)
    }
    const id = registration.chunk === undefined ? ownerId : chunkId(ownerId, registration.chunk)
    // A malformed dependency list fails the registering script instead of a later arrival.
    chunkFilesOf(registration.deps ?? [], `"${id}"`)
    const provider = this.provided.get(id)?.ownerId
    if (provider !== undefined) {
      throw new Error(`client-modules: cannot register "${id}": "${provider}" already provides that id`)
    }
    if (this.bootstrapIds.has(id) || this.factories.has(id)) {
      const registrationName = registration.chunk === undefined ? registration.id : id
      throw new Error(`client-modules: duplicate factory registration for "${registrationName}" (bundle executed twice without invalidate?)`)
    }
    if (registration.provides !== undefined) {
      this.assertMayProvide(ownerId, registration.chunk, Object.keys(registration.provides))
    }
    const rev = this.reloadTargets.get(ownerId)?.rev ?? this.graphRows.get(ownerId)?.rev
    this.factories.set(id, { ...registration, rev })
    if (registration.provides !== undefined) {
      for (const [providedId, factory] of Object.entries(registration.provides)) {
        this.provided.set(providedId, { ownerId, factory, rev })
      }
    }
  }

  /** Only the entry registration of an `immediately` boot-graph row may provide module ids, without collisions. */
  private assertMayProvide(ownerId: string, chunk: string | undefined, ids: readonly string[]): void {
    if (chunk !== undefined || this.manifest.plugins.find(row => row.id === ownerId)?.immediately !== true) {
      const subject = chunk === undefined ? `"${ownerId}"` : `chunk ${chunk} of "${ownerId}"`
      throw new Error(
        `client-modules: ${subject} cannot provide module ids: only the entry registration of a package whose boot graph row is immediately may`,
      )
    }
    for (const id of ids) {
      const provider = this.provided.get(id)?.ownerId
      if (provider !== undefined) {
        throw new Error(`client-modules: "${ownerId}" cannot provide "${id}": "${provider}" already provides it`)
      }
      if (this.seed.has(id) || this.loadCache.has(id) || this.factories.has(id) || this.graphRows.has(id)) {
        throw new Error(`client-modules: "${ownerId}" cannot provide "${id}": that id already names a registered module or a boot graph row`)
      }
    }
  }

  /** Same-origin classic script delivery. A removed script can still execute and call register. */
  private loadScript(url: string, optional: boolean, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      const script = document.createElement('script')
      script.async = true
      if (optional) script.fetchPriority = 'low'
      script.src = url
      const clean = () => {
        signal?.removeEventListener('abort', cancel)
        script.removeEventListener('load', loaded)
        script.removeEventListener('error', failed)
        script.remove()
      }
      const cancel = () => { clean(); reject(this.loadAbortReason(signal)) }
      const loaded = () => { clean(); resolve() }
      const failed = () => { clean(); reject(new Error(`client-modules: bundle script ${url} failed to load`)) }
      if (signal !== undefined) this.scriptLifetimes.set(script, signal)
      signal?.addEventListener('abort', cancel, { once: true })
      script.addEventListener('load', loaded, { once: true })
      script.addEventListener('error', failed, { once: true })
      document.head.append(script)
    })
  }

  private loadAbortReason(signal?: AbortSignal): Error {
    const reason: unknown = signal?.reason
    return reason instanceof Error ? reason : new Error('Client bundle load aborted', { cause: reason })
  }

  /** Run one bundle transport per URL; every row waiting on the same URL shares the in-flight request. */
  private loadShared(url: string, optional: boolean, caller?: AbortSignal): Promise<void> {
    const signal = caller === undefined ? this.lifetime.signal : AbortSignal.any([caller, this.lifetime.signal])
    signal.throwIfAborted()
    let arrival = this.pendingArrival.get(url)
    if (arrival === undefined) {
      const controller = new AbortController()
      const promise = this.loadBundle(url, optional, controller.signal).then(() => {
        controller.signal.throwIfAborted()
        this.executedBundleUrls.add(url)
      }).finally(() => {
        if (this.pendingArrival.get(url)?.controller === controller) this.pendingArrival.delete(url)
      })
      arrival = { promise, controller, waiters: 0 }
      this.pendingArrival.set(url, arrival)
    }
    const shared = arrival
    shared.waiters++
    return new Promise<void>((resolve, reject) => {
      let waiting = true
      const leave = (): boolean => {
        if (!waiting) return false
        waiting = false
        signal.removeEventListener('abort', abort)
        shared.waiters--
        return true
      }
      const abort = (): void => {
        if (!leave()) return
        reject(this.loadAbortReason(signal))
        if (shared.waiters === 0 && this.pendingArrival.get(url) === shared) {
          this.pendingArrival.delete(url)
          shared.controller.abort(signal.reason)
        }
      }
      signal.addEventListener('abort', abort, { once: true })
      void shared.promise.then(() => { if (leave()) resolve() }, (error: unknown) => {
        if (leave()) reject(error instanceof Error ? error : new Error(describeError(error), { cause: error }))
      })
      if (signal.aborted) abort()
    })
  }

  /** Register one graph row's entry script and every transitive package-local chunk its registration requires. */
  private async arrive(row: BootModuleRow, signal?: AbortSignal): Promise<void> {
    await this.arriveScript(row, signal)
    const deps = this.factories.get(row.id)?.deps
    if (deps === undefined || deps.length === 0) return
    const generation = this.generations.get(row.id) ?? 0
    await this.arriveChunks(row.id, chunkFilesOf(deps, `"${row.id}"`), generation, signal)
    if ((this.generations.get(row.id) ?? 0) !== generation) {
      const current = this.graphRows.get(row.id)
      if (current === undefined) throw new Error(`client-modules: package "${row.id}" was removed before its script could load`)
      await this.arrive(current, signal)
    }
  }

  /**
   * Load one graph row's entry script so its factory is registered (idempotent
   * per in-flight arrival). A transport failure retries the same URL once; a
   * script that executed without registering the row is never replayed — replay
   * would stop at the first duplicate registration — and either way the missing
   * row falls back to its one-resource `row.url`. A failed or partially served
   * batch is remembered so later imports of its missing rows skip it; a
   * one-resource failure stays retryable.
   */
  private async arriveScript(row: BootModuleRow, signal?: AbortSignal): Promise<void> {
    const { id } = row
    if (this.loadCache.has(id) || this.factories.has(id)) return
    const reload = this.reloadTargets.get(id)
    const preferred = reload?.url ?? row.initialUrl
    const fallback = reload === undefined && row.url !== preferred ? row.url : undefined
    const failures: string[] = []
    const attempt = async (url: string): Promise<'registered' | 'transport-failed' | 'not-registered'> => {
      try {
        await this.loadShared(url, row.optional === true, signal)
      } catch (error) {
        this.lifetime.signal.throwIfAborted()
        signal?.throwIfAborted()
        failures.push(`${url}: ${describeError(error)}`)
        return 'transport-failed'
      }
      if (this.factories.has(id)) return 'registered'
      failures.push(`${url}: loaded without registering "${id}" via __ModuleLoader__.load`)
      return 'not-registered'
    }
    let outcome: Awaited<ReturnType<typeof attempt>> = 'transport-failed'
    const remembered = this.failedBundleUrls.get(preferred)
    if (remembered !== undefined) {
      failures.push(...remembered)
    } else if (fallback !== undefined && this.executedBundleUrls.has(preferred)) {
      // The batch already ran (an earlier importer was a row it did register)
      // and this row is still missing: a replay would stop at the first
      // duplicate registration.
      failures.push(`${preferred}: already executed without registering "${id}"`)
      outcome = 'not-registered'
      this.failedBundleUrls.set(preferred, [...failures])
    } else {
      const failedDuringBoot = this.earlyTransportFailures.has(preferred)
      if (failedDuringBoot) failures.push(`${preferred}: application preload failed to load`)
      outcome = await attempt(preferred)
      if (outcome === 'transport-failed' && !failedDuringBoot) outcome = await attempt(preferred)
      // Only a batch URL is remembered: a one-resource URL has no fallback and
      // stays retryable on the next import, as before.
      if (outcome !== 'registered' && fallback !== undefined) this.failedBundleUrls.set(preferred, [...failures])
    }
    if (outcome !== 'registered' && fallback !== undefined) outcome = await attempt(fallback)
    if (outcome !== 'registered') {
      throw new Error(`client-modules: could not load "${id}": ${failures.join('; ')}`)
    }
    if (reload !== undefined && this.reloadTargets.get(id) === reload) {
      this.reloadTargets.delete(id)
    }
  }

  /** Register each injected package and unresolved dynamic request before its consumer. */
  private async arriveGraphRow(
    row: BootModuleRow,
    open: readonly string[] = [],
    visited = new Set<string>(),
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted()
    const cycleStart = open.indexOf(row.id)
    if (cycleStart !== -1) {
      throw new Error(
        `client-modules: module arrival cycle ${[...open.slice(cycleStart), row.id].join(' -> ')} `
        + '(the host must reject this graph before serving it)',
      )
    }
    if (visited.has(row.id)) return
    visited.add(row.id)
    const next = [...open, row.id]
    for (const request of row.external) {
      const id = this.resolveModuleId(request)
      if (this.seed.has(id) || this.loadCache.has(id) || (this.provided.has(id) && !this.graphRows.has(id))) continue
      const dependency = this.graphRows.get(id)
      if (dependency !== undefined) await this.arriveGraphRow(dependency, next, visited, signal)
    }
    for (const packageName of row.inject) {
      const dependency = this.graphRows.get(packageName)
      if (dependency !== undefined) await this.arriveGraphRow(dependency, [], visited, signal)
    }
    await this.arrive(row, signal)
  }

  /** Materialize a registered factory or provided module (synchronous; memoized in loadCache). */
  private materialize(id: string, ownerId = id): ClientModuleRecord {
    const existing = this.loadCache.get(id)
    if (existing !== undefined) return existing
    const registered = this.factories.get(id)
    const provided = registered === undefined ? this.provided.get(id) : undefined
    const resolvedOwner = provided !== undefined ? provided.ownerId : ownerId
    const factory = registered?.factory ?? provided?.factory
    /* v8 ignore next -- callers check the factory/provided branch before dispatching here. */
    if (factory === undefined) throw new Error(`client-modules: no registered factory for "${id}"`)
    if (this.materializing.has(id)) {
      throw new Error(`client-modules: require cycle through "${id}" (factory-form CJS cannot deliver partial exports)`)
    }
    this.materializing.add(id)
    const before = styleSnapshot()
    try {
      const edges = new Set<string>()
      const exports = factory(this.makeRequire(resolvedOwner, edges))
      this.installStyles(resolvedOwner, registered?.meta)
      const record: ClientModuleRecord = { id, exports, styles: claimStyles(resolvedOwner, before), edges }
      this.owners.set(id, resolvedOwner)
      this.loadCache.set(id, record)
      return record
    } catch (error) {
      for (const el of styleSnapshot()) {
        if (before.has(el)) continue
        const owner = el.getAttribute('data-plugin')
        if (owner === null || owner === resolvedOwner) el.remove()
      }
      throw error
    } finally {
      this.materializing.delete(id)
    }
  }

  /** Legacy injectors and deferred metadata share one owner and path per live stylesheet. */
  private installStyles(ownerId: string, meta: ClientBundleRegistration['meta']): void {
    if (meta === undefined || typeof document === 'undefined') return
    const installed = new Set([...document.querySelectorAll('style[data-plugin]')]
      .filter(node => node.getAttribute('data-plugin') === ownerId)
      .map(node => node.getAttribute('data-path') ?? node.getAttribute('data-plugin-css')?.slice(ownerId.length + 1)))
    for (const [path, descriptor] of Object.entries(meta().stylesheets ?? {})) {
      if (installed.has(path)) continue
      const tag = document.createElement('style')
      tag.dataset.plugin = ownerId
      tag.dataset.path = path
      tag.dataset.pluginCss = ownerId + '/' + path
      tag.textContent = descriptor.text({ asset: this.resolveAsset })
      document.head.appendChild(tag)
    }
  }

  /** Build the synchronous module-table require and its asynchronous chunk operation. */
  private makeRequire(ownerId: string, edges: Set<string>): ClientBundleRequire {
    const require = (spec: string): unknown => {
      edges.add(spec)
      if (spec === './client.js') {
        const owner = this.loadCache.get(ownerId)
        if (owner === undefined) {
          throw new Error(`client-modules: entry "${ownerId}" must be loaded before a chunk can require it`)
        }
        return owner.exports
      }
      if (spec.startsWith('./')) return this.requireChunk(ownerId, spec)
      const id = this.resolveModuleId(spec)
      if (this.seed.has(id)) return this.seed.get(id)
      const record = this.loadCache.get(id)
      if (record !== undefined) return record.exports
      if (this.factories.has(id) || this.provided.has(id)) return this.materialize(id).exports
      throw new Error(
        `client-modules: require("${spec}") missed the module table — not a platform seed word, not a materialized module, `
        + 'and no registered package factory (a build-time externals drift, or a dynamic dependency that did not arrive)',
      )
    }
    require.asset = this.resolveAsset
    require.async = async (spec: string, options?: ClientAsyncRequireOptions): Promise<unknown> => {
      edges.add(spec)
      if (!spec.startsWith('./')) return await this.import(spec)
      const fileName = chunkFileOf(spec)
      if (fileName === undefined) {
        throw new Error(`client-modules: invalid relative chunk request ${JSON.stringify(spec)}`)
      }
      const preload = chunkFilesOf(options?.deps ?? [], `require.async(${JSON.stringify(spec)})`)
      return await this.importChunk(ownerId, fileName, preload)
    }
    return require
  }

  /** Resolve a synchronous package-local chunk request (`./client.<name>.js`) from registered chunks. */
  private requireChunk(ownerId: string, spec: string): unknown {
    const fileName = chunkFileOf(spec)
    if (fileName === undefined) {
      throw new Error(`client-modules: invalid relative chunk request ${JSON.stringify(spec)}`)
    }
    const id = chunkId(ownerId, fileName)
    const record = this.loadCache.get(id)
    if (record !== undefined) return record.exports
    if (this.factories.has(id)) return this.materialize(id, ownerId).exports
    throw new Error(`client-modules: "${ownerId}" required chunk ${fileName} before it was registered`)
  }

  /** Load, register, and materialize one package-local dynamic chunk plus its transitive chunk dependencies. */
  private async importChunk(ownerId: string, fileName: string, preload: readonly string[]): Promise<unknown> {
    const id = chunkId(ownerId, fileName)
    const existing = this.loadCache.get(id)
    if (existing !== undefined) return existing.exports
    const generation = this.generations.get(ownerId) ?? 0
    const arrival = this.arriveChunk(ownerId, fileName, generation, new Set())
    const hints = preload.map(hinted => this.arriveChunk(ownerId, hinted, generation, new Set()).catch(() => undefined))
    try {
      await arrival
    } finally {
      await Promise.all(hints)
    }
    if ((this.generations.get(ownerId) ?? 0) !== generation) return await this.importChunk(ownerId, fileName, preload)
    return this.materialize(id, ownerId).exports
  }

  /** Download and register one package-local chunk (deduplicating concurrent arrivals) and its transitive `deps`. */
  private async arriveChunk(
    ownerId: string, fileName: string, generation: number, visited: Set<string>, signal?: AbortSignal,
  ): Promise<void> {
    if (visited.has(fileName)) return
    visited.add(fileName)
    const id = chunkId(ownerId, fileName)
    if (this.loadCache.has(id)) return
    const pending = this.pendingChunks.get(id)
    if (pending !== undefined) {
      await pending
      if ((this.generations.get(ownerId) ?? 0) !== generation) return
    }
    if (!this.factories.has(id)) {
      const row = this.graphRows.get(ownerId)
      if (row === undefined) throw new Error(`client-modules: chunk owner "${ownerId}" is not a boot graph entry`)
      /* v8 ignore next -- the final fallback needs an impossible graph-owned factory with no recorded revision. */
      const revision = this.factories.get(ownerId)?.rev ?? this.reloadTargets.get(ownerId)?.rev ?? row.rev
      const published = revision === row.rev ? row.chunks : undefined
      const chunkRevision = published?.[fileName]
      if (published !== undefined && chunkRevision === undefined) {
        throw new Error(`client-modules: chunk "${id}" is absent from its owner's published chunk table`)
      }
      const url = chunkUrl(row, fileName, chunkRevision ?? revision)
      const transport = this.loadShared(url, false, signal)
      const arrival = transport.then(() => {
        if ((this.generations.get(ownerId) ?? 0) === generation && !this.factories.has(id)) {
          throw new Error(`client-modules: bundle ${url} loaded without registering "${id}" via __ModuleLoader__.load`)
        }
      }).finally(() => {
        if ((this.generations.get(ownerId) ?? 0) !== generation) {
          this.factories.delete(id)
          this.loadCache.delete(id)
          this.owners.delete(id)
        }
        if (this.pendingChunks.get(id) === arrival) this.pendingChunks.delete(id)
      })
      this.pendingChunks.set(id, arrival)
      await arrival
      if ((this.generations.get(ownerId) ?? 0) !== generation) return
    }
    const deps = chunkFilesOf(this.factories.get(id)?.deps ?? [], `"${id}"`)
    if (deps.length === 0) return
    await settleAll(deps.map(async (dependency) => {
      try {
        await this.arriveChunk(ownerId, dependency, generation, visited, signal)
      } catch (error) {
        throw new Error(
          `client-modules: "${id}" not loaded because dependency "${chunkId(ownerId, dependency)}" failed: ${describeError(error)}`,
          { cause: error },
        )
      }
    }))
  }

  /** Register package-local chunks and their transitive `deps` in parallel. */
  private async arriveChunks(
    ownerId: string, fileNames: readonly string[], generation: number, signal?: AbortSignal,
  ): Promise<void> {
    const visited = new Set<string>()
    await settleAll(fileNames.map(fileName => this.arriveChunk(ownerId, fileName, generation, visited, signal)))
  }

  async import(specifier: string): Promise<unknown> {
    const id = this.resolveModuleId(specifier)
    if (this.seed.has(id)) return this.seed.get(id)
    const existing = this.loadCache.get(id)
    if (existing !== undefined) return existing.exports
    const row = this.graphRows.get(id)
    if (row !== undefined) {
      await this.arriveGraphRow(row)
    } else if (!this.factories.has(id) && !this.provided.has(id)) {
      throw new Error(
        `client-modules: cannot resolve "${specifier}" — not a seed word, not a materialized module, `
        + 'and not a row in the boot graph (the runtime mirror of the bundle purity gate)',
      )
    }
    return this.materialize(id).exports
  }

  async prefetch(id: string, signal?: AbortSignal): Promise<void> {
    const normalized = this.resolveModuleId(id)
    if (this.loadCache.has(normalized)) return
    const row = this.graphRows.get(normalized)
    if (row === undefined) throw new Error(`client-modules: prefetch("${id}") — not a graph entry`)
    await this.arriveGraphRow(row, [], new Set<string>(), signal)
  }

  /** Refresh descriptors and unowned factory revisions before any entry imports its dependencies. */
  private updateManifest(manifest: BootManifest, managed: Iterable<string>): void {
    for (const id of this.bootstrapIds) {
      if (this.manifest.modules.some(row => row.id === id) && !manifest.modules.some(row => row.id === id)) {
        throw new Error(`client-modules: removing bootstrap module ${id} requires a page reload`)
      }
    }
    const owned = new Set(managed)
    for (const row of manifest.modules) {
      this.graphRows.set(row.id, { ...row, initialUrl: row.url })
      const cachedRevision = this.factories.get(row.id)?.rev ?? this.reloadTargets.get(row.id)?.rev
      if (!owned.has(row.id) && cachedRevision !== undefined && cachedRevision !== row.rev) {
        this.invalidate(row.id, row.rev)
        removeOwnedStyles(row.id)
      }
    }
    this.manifest = manifest
  }

  /** Retain live Loader modules and their transitive requests before evicting unreferenced graph records. */
  private prune(roots: Iterable<string>): void {
    const retained = new Set<string>(this.bootstrapIds)
    const visit = (specifier: string): void => {
      const id = this.resolveModuleId(specifier)
      if (retained.has(id)) return
      retained.add(id)
      const provider = this.provided.get(id)?.ownerId
      if (provider !== undefined) visit(provider)
      const row = this.graphRows.get(id)
      for (const request of [...row?.external ?? [], ...row?.inject ?? [], ...this.loadCache.get(id)?.edges ?? []]) {
        visit(request)
      }
    }
    for (const row of this.manifest.modules) visit(row.id)
    for (const id of roots) visit(id)
    for (const id of this.graphRows.keys()) {
      if (retained.has(id)) continue
      this.graphRows.delete(id)
      this.invalidate(id)
      removeOwnedStyles(id)
    }
  }

  private createEntries(): ClientEntries {
    return new ClientEntries(this, {
      update: (manifest, managed) => { this.updateManifest(manifest, managed) },
      invalidateForReplacement: (id, rev) => {
        if (this.bootstrapIds.has(id)) throw new Error(`client-modules: replacing bootstrap module ${id} requires a page reload`)
        this.invalidate(id, rev)
      },
      prune: (roots) => { this.prune(roots) },
    })
  }

  /**
   * Check whether a target Host's boot graph shares this document's release
   * and bootstrap module revisions so the shell can switch runtimes in-process
   * without a full document reload.
   * @param graph - Unvalidated `window.__DSH_BOOT__` graph from the target Host.
   * @returns The parsed target manifest when compatible, or `undefined` when a full reload is required.
   */
  canRebindManifest(graph: unknown): BootManifest | undefined {
    const nextRelease = readRelease(graph)
    const currentRelease = this.manifest.release
    if (nextRelease === undefined || currentRelease === undefined || !nextRelease.commit
      || nextRelease.version !== currentRelease.version || nextRelease.commit !== currentRelease.commit
      || this.pendingArrival.size > 0 || this.pendingChunks.size > 0) {
      return undefined
    }
    let next: BootManifest
    try {
      next = parseBootManifest(graph)
    } catch {
      // Malformed or incompatible graph format requires a full document reload.
      return undefined
    }
    for (const id of this.bootstrapIds) {
      const currentRow = this.manifest.modules.find(row => row.id === id)
      const nextRow = next.modules.find(row => row.id === id)
      if (currentRow === undefined || nextRow === undefined || nextRow.rev !== currentRow.rev) {
        return undefined
      }
    }
    return next
  }

  /**
   * Rebind this module system to a verified compatible manifest for an in-process
   * Cordis restart: matching-revision factories, exports, and plugin styles stay
   * warm in V8 while changed or removed entries are invalidated and a fresh
   * {@link ClientEntries} controller is created for the next Loader.
   * @param manifest - Validated manifest returned by {@link canRebindManifest}.
   */
  rebindManifest(manifest: BootManifest): void {
    if (this.pendingArrival.size > 0 || this.pendingChunks.size > 0) throw new Error('Client bundles are still arriving during Runtime replacement')
    const nextRows = new Map(manifest.modules.map(row => [row.id, row]))
    const ownerOf = (id: string): string => this.owners.get(id)
      ?? (this.graphRows.has(id) || nextRows.has(id) ? id : id.slice(0, id.lastIndexOf('/')))
    const changed = new Set<string>()
    const dependents = new Map<string, Set<string>>()
    for (const [id, old] of this.graphRows) {
      if (this.bootstrapIds.has(id)) continue
      const next = nextRows.get(id)
      if (next === undefined || (this.factories.get(id)?.rev ?? this.reloadTargets.get(id)?.rev ?? old.rev) !== next.rev) changed.add(id)
    }
    for (const [id, record] of this.loadCache) {
      const owner = ownerOf(id)
      for (const specifier of record.edges) {
        const resolved = this.resolveModuleId(specifier)
        const dependency = this.provided.get(resolved)?.ownerId ?? resolved
        if (!this.graphRows.has(dependency)) continue
        const users = dependents.get(dependency) ?? new Set<string>()
        users.add(owner)
        dependents.set(dependency, users)
      }
    }
    const staleExports = new Set(changed)
    for (const id of staleExports) {
      for (const user of dependents.get(id) ?? []) staleExports.add(user)
    }
    this.graphRows.clear()
    for (const row of manifest.modules) this.graphRows.set(row.id, row)
    for (const id of changed) this.invalidate(id)
    for (const id of this.loadCache.keys()) {
      if (staleExports.has(ownerOf(id))) {
        this.loadCache.delete(id)
        this.owners.delete(id)
      }
    }
    for (const id of staleExports) removeOwnedStyles(id)

    const warmBatches = new Set(manifest.modules.filter(row =>
      this.factories.has(row.id) || this.loadCache.has(row.id)).map(row => row.initialUrl))
    for (const row of manifest.modules) {
      if (warmBatches.has(row.initialUrl) && row.url !== row.initialUrl) {
        this.graphRows.set(row.id, { ...row, initialUrl: row.url })
      }
    }
    this.failedBundleUrls.clear()
    this.manifest = manifest
    this.entries = this.createEntries()
  }

  /** Cancel this document's bundle waiters and ignore later script registration. */
  dispose(): void { this.lifetime.abort() }

  invalidate(id: string, rev?: string): void {
    const normalized = this.resolveModuleId(id)
    if (this.bootstrapIds.has(normalized)) return
    this.generations.set(normalized, (this.generations.get(normalized) ?? 0) + 1)
    const row = this.graphRows.get(normalized)
    if (row !== undefined) {
      const revision = rev ?? row.rev
      this.reloadTargets.set(normalized, { url: atRevision(row.url, revision), rev: revision })
    } else this.reloadTargets.delete(normalized)
    for (const key of this.factories.keys()) {
      if (key === normalized || key.startsWith(`${normalized}/client.`)) this.factories.delete(key)
    }
    for (const [key, provided] of this.provided) {
      if (provided.ownerId === normalized) this.provided.delete(key)
    }
    for (const key of this.loadCache.keys()) {
      if (this.owners.get(key) === normalized || key === normalized || key.startsWith(`${normalized}/client.`)) {
        this.loadCache.delete(key)
        this.owners.delete(key)
      }
    }
  }
}
