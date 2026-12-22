/**
 * Client module system: the browser peer of Node's internal ESM loader, built
 * as a lazy CJS table. The vendored cordis Loader consumes this object
 * through its `internal` contract (the only call site is `EntryTree.import` →
 * `internal.import`), which keeps entry governance (fiber lifecycle, inject
 * waiting, update/refresh) entirely on the vendored side while this package
 * owns code arrival.
 *
 * Lazy CJS model: executing a plugin bundle only REGISTERS its
 * factory (`window.__ModuleLoader__.load({id, factory})`); every module body
 * side effect — including CSS injection — lives inside the factory closure
 * and runs at materialization, not at script execution. Materialization
 * (factory(require) → exports) happens on first import/require and is
 * memoized in {@link ClientModuleLoader.loadCache}; a factory that requires
 * another registered-but-unmaterialized module materializes it recursively,
 * so load order needs no external sequencing.
 *
 * Resolution branch order (import): seed word → shell instance; memoized
 * record → exports; graph row → register its dependency factories and own
 * factory; registered factory → materialize; anything else → throw (loud —
 * the runtime mirror of the build-time bundle purity gate).
 * The synchronous `require` handed to factories walks the same order minus
 * the load branch. Loading is async, so a requested dynamic package must have
 * registered its factory before a consumer materializes.
 *
 * This file is the browser-safe contract face (zero node imports): the
 * `__DSH_BOOT__` wire types, the boot-manifest parser, and the boundaries around
 * {@link ClientModuleSystem}. The package root is the host-side service that
 * composes the wire.
 */

import type {} from '@deepseek-ai/cordis'
import type { DshClientManifest } from '@deepseek-ai/dsh-package-manifest'
import type { ClientEntries } from './entries.ts'
import type { ClientModuleSystem } from './system.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Retain the current document while a plugin owns unsaved user input. @mode bail */
    'web/runtime-switch-blocked'(): true | undefined
  }
  interface Context {
    /** The client module system the web shell builds at boot (provided by the `./client` wrapper plugin). */
    modules: ClientModuleLoader
    /** Switch the mounted document to an authenticated runtime. False requests native navigation. */
    switchWebRuntime?: (request: { destination: string; runtimeId: string; scope: 'personal' | `project:${number}`; nodeId?: string }, signal?: AbortSignal) => Promise<boolean>
  }
}

/**
 * One composed client entry pushed by the host (a graph row). Wire
 * single source: the host node half (package root) produces this same shape.
 * `immediately` marks stage-one prefetch. `inject` names package rows whose
 * factories must arrive before this row materializes, while Cordis separately
 * uses the same package edges to compose entries. `external` carries exact
 * non-inject module requests (see {@link WebBootGraph.entries}).
 */
export interface WebBootEntry {
  /** Entry name == package name. */
  id: string
  /** Revisioned single-resource combo endpoint used by HMR. */
  url: string
  /** Opaque plugin-artifact revision used for HMR cache busting. */
  rev: string
  /** Executable revisions of published package-local chunks; absent on legacy Hosts. */
  chunks?: Record<string, string>
  /** Package-name dependency edges used for factory arrival and plugin composition. */
  inject?: string[]
  /** Stage-one prefetch mark: load the script for factory registration during module-face boot. */
  immediately?: boolean
  /** May activate after required application startup. Missing means required. */
  optional?: boolean
  /** Non-baseline module specifiers this row requests; omitted when it requests none. */
  external?: string[]
}

/** Initial scheduling phase for one revisioned combo script. */
export type WebBootBatchPhase = 'bootstrap' | 'application'

/** One initial combo script; a scheduling phase may span several descriptors. */
export interface WebBootBatch {
  /** Parser-blocking bootstrap or application scheduling after module setup. */
  phase: WebBootBatchPhase
  /** Revisioned combo script endpoint. */
  url: string
  /** Revision derived from the ordered entry revisions. */
  rev: string
  /** Graph entry ids whose factories the script registers, in execution order. */
  entries: string[]
}

/** Host release identity; two releases are the same when both fields are equal. */
export interface WebBootRelease {
  /** Release version label. */
  version: string
  /** Source commit fixed in when the Host was built; absent when the build recorded none. */
  commit?: string
}

/** The composed client entry graph the host injects as `window.__DSH_BOOT__`. */
export interface WebBootGraph {
  /** Consistency anchor over the current entry and batch descriptors. */
  rev: string
  /** Host release identity; absent from a Host that publishes none. */
  release?: WebBootRelease
  /**
   * Composed entries in module-graph order — a dynamic package row precedes
   * rows whose `external` requests that package. Cordis activation order is
   * unrelated and remains owned by fiber service waiting.
   */
  entries: WebBootEntry[]
  /** Initial combo descriptors; every entry belongs to exactly one descriptor. */
  batches: WebBootBatch[]
}

/** The npm-package view of one boot row: what the module table needs to fetch the bundle. */
export interface BootModuleRow {
  /** Entry name == package name (module-table key). */
  id: string
  /** Revisioned single-resource combo endpoint used after HMR invalidation. */
  url: string
  /** Revisioned combo endpoint used before the first HMR invalidation. */
  initialUrl: string
  /** Opaque plugin-artifact revision used after HMR invalidation. */
  rev: string
  /** Executable chunk revisions for this owner revision; absence selects owner-revision URLs. */
  chunks?: Record<string, string>
  /** Injected package rows whose factories arrive before this row materializes. */
  inject: string[]
  /** Module specifiers this row requests from the module table ([] when the wire omits them). */
  external: string[]
  /** True for a deferred application entry. */
  optional?: true
}

/**
 * Select a replacement for a revisioned bundle or chunk URL.
 * @param url - URL with an existing revision query parameter.
 * @param rev - replacement content revision.
 * @returns the URL with its existing path and query order.
 */
export function atRevision(url: string, rev: string): string {
  if (!/[?&]rev=[^&#]*/u.test(url)) throw new Error(`client-modules: bundle URL ${url} has no revision`)
  return url.replace(/([?&]rev=)[^&#]*/u, `$1${encodeURIComponent(rev)}`)
}

/** The cordis-plugin view of one boot row: what entry composition needs (optional wire fields normalized). */
export interface BootPluginRow {
  /** Entry name == package name. */
  id: string
  /** Package-name dependency edges ([] when the wire omits them). */
  inject: string[]
  /** Stage-one prefetch tier (false when the wire omits it). */
  immediately: boolean
  /** True when no required dependency path reaches this row. */
  optional?: true
}

/** The parsed boot manifest: one wire, two consumer views. */
export interface BootManifest {
  /** Consistency anchor over the whole graph. */
  rev: string
  /** Host release identity carried by the graph; absent when the Host publishes none. */
  release?: WebBootRelease
  /** Rows as the module table consumes them. */
  modules: BootModuleRow[]
  /** Rows as entry composition consumes them. */
  plugins: BootPluginRow[]
}

/**
 * Validate an optional string-array field read from a `dsh.client` declaration
 * or from the boot wire.
 * @param subject - diagnostic prefix naming the package or the wire row.
 * @param field - field name as it appears in the diagnostic.
 * @param value - the raw field value.
 * @returns the validated array, or undefined when the field is absent.
 * @throws {Error} when the value is present but is not an array of strings.
 */
export function optionalStringArray(subject: string, field: string, value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`client-modules: ${subject} ${field} must be a string array`)
  }
  return value as string[]
}

/**
 * Validate executable chunk revisions from the boot wire or compiler footer.
 * @param subject - diagnostic prefix identifying the owner or artifact.
 * @param value - required chunk filename to SHA-256 revision table.
 * @returns a copied table.
 * @throws {Error} when a filename or revision is malformed.
 */
export function parseChunkRevisions(subject: string, value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`client-modules: ${subject} chunks must be a filename/revision table`)
  }
  const entries = Object.entries(value)
  for (const [fileName, revision] of entries) {
    if (!/^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/u.test(fileName)
      || typeof revision !== 'string' || !/^[a-f\d]{64}$/u.test(revision)) {
      throw new Error(`client-modules: ${subject} chunks must contain published filenames and SHA-256 revisions`)
    }
  }
  return Object.fromEntries(entries)
}

/**
 * A declared isolation mode cannot be honored by the main-document loader.
 * @param subject - Loader source or wire row requesting a separate environment.
 * @param mode - An absent or null mode preserves the shared Web document.
 */
export function requireMainDocument(subject: string, mode: unknown): void {
  if (mode !== undefined && mode !== null) {
    throw new Error(`client-modules: ${subject} requests unsupported client isolation ${JSON.stringify(mode)}`)
  }
}

/**
 * Narrow an unknown parsed JSON value to the `dsh.client` declaration. Shared
 * by the node half's Loader scan and the roster generator, so both read a
 * package's browser declaration through one validator.
 * @param pkgName - package name used as the diagnostic prefix.
 * @param value - the raw `dsh.client` field of the package manifest.
 * @returns the validated declaration, or undefined when the field is absent.
 * @throws {Error} when the field is present but any member is malformed.
 */
export function parseDshClient(pkgName: string, value: unknown): DshClientManifest | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null) {
    throw new Error(`client-modules: ${pkgName} has a non-object dsh.client declaration`)
  }
  const decl = value as Record<string, unknown>
  if (typeof decl.platform !== 'string') {
    throw new Error(`client-modules: ${pkgName} dsh.client.platform must be a string`)
  }
  const inject = optionalStringArray(pkgName, 'dsh.client.inject', decl.inject)
  const external = optionalStringArray(pkgName, 'dsh.client.external', decl.external)
  if (decl.immediately !== undefined && typeof decl.immediately !== 'boolean') {
    throw new Error(`client-modules: ${pkgName} dsh.client.immediately must be a boolean`)
  }
  if (decl.optional !== undefined && typeof decl.optional !== 'boolean') {
    throw new Error(`client-modules: ${pkgName} dsh.client.optional must be a boolean`)
  }
  return {
    platform: decl.platform,
    ...(inject !== undefined ? { inject } : {}),
    ...(external !== undefined ? { external } : {}),
    ...(decl.immediately !== undefined ? { immediately: decl.immediately } : {}),
    ...(decl.optional !== undefined ? { optional: decl.optional } : {}),
  }
}

/**
 * The bare package-root specifier `specifier` names, or undefined for a subpath, a path, or any scheme-qualified
 * specifier (`cordis:` builtins, `node:` modules, URLs).
 * @param specifier - Loader row name.
 * @returns the package name, or undefined.
 */
export function exactPackageSpecifier(specifier: string): string | undefined {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/')
    return parts.length === 2 && parts.every(Boolean) ? specifier : undefined
  }
  return specifier.length > 0 && !specifier.includes('/') && !specifier.includes(':') ? specifier : undefined
}

/**
 * Normalize a module specifier onto the graph row that owns it: a plugin bundle
 * IS its package's client half, so `<id>/client` (the exports subpath external
 * bundles emit) and the bare package name resolve to the same exports. Both the
 * require path and graph composition normalize here, which is what lets each
 * importing package request the subpath its own code imports.
 * @param spec - module specifier as a bundle requires it or a declaration spells it.
 * @returns the specifier with a trailing `/client` removed.
 */
export function stripClientSuffix(spec: string): string {
  return spec.endsWith('/client') ? spec.slice(0, -'/client'.length) : spec
}

/**
 * Compute startup requirements from bootstrap entries and the transitive package dependencies of required rows.
 * @param rows - declared package edges and opt-in fields from the Host or boot graph.
 * @param bootstrap - ids the shell must materialize during bootstrap, independent of declarations.
 * @returns the required graph ids in discovery order.
 */
export function requiredBootIds(
  rows: readonly Pick<WebBootEntry, 'id' | 'optional' | 'inject' | 'external'>[], bootstrap: Iterable<string>,
): ReadonlySet<string> {
  const byId = new Map(rows.map(row => [row.id, row]))
  const required = new Set<string>()
  const visit = (id: string): void => {
    const row = byId.get(id)
    if (row === undefined || required.has(id)) return
    required.add(id)
    for (const dependency of row.inject ?? []) visit(dependency)
    for (const request of row.external ?? []) visit(byId.has(request) ? request : stripClientSuffix(request))
  }
  for (const id of bootstrap) visit(id)
  for (const row of rows) if (row.optional !== true) visit(row.id)
  return required
}

/**
 * Parse `window.__DSH_BOOT__` into the two consumer views. Wire boundary:
 * a missing or malformed graph throws (the shell shows the loud failure —
 * a page without a valid manifest cannot boot anything).
 * @param wire - the raw `window.__DSH_BOOT__` value.
 * @returns the manifest with optional plugin-view fields normalized.
 */
export function parseBootManifest(wire: unknown): BootManifest {
  if (typeof wire !== 'object' || wire === null) {
    throw new Error('client-modules: window.__DSH_BOOT__ is missing or not an object')
  }
  const graph = wire as Record<string, unknown>
  if (typeof graph.rev !== 'string') {
    throw new Error('client-modules: boot manifest rev must be a string')
  }
  const release = decodeRelease(graph.release)
  if (release === null) {
    throw new Error('client-modules: boot manifest release must carry a string version and an optional string commit')
  }
  if (!Array.isArray(graph.entries)) {
    throw new Error('client-modules: boot manifest entries must be an array')
  }
  if (!Array.isArray(graph.batches)) {
    throw new Error('client-modules: boot manifest batches must be an array')
  }
  const moduleFields: Omit<BootModuleRow, 'initialUrl'>[] = []
  const plugins: BootPluginRow[] = []
  const seenEntryIds = new Set<string>()
  for (const value of graph.entries as unknown[]) {
    if (typeof value !== 'object' || value === null) {
      throw new Error('client-modules: boot manifest entry is not an object')
    }
    const row = value as Record<string, unknown>
    const where = typeof row.id === 'string' ? `"${row.id}"` : JSON.stringify(row)
    if (typeof row.id !== 'string' || typeof row.url !== 'string' || typeof row.rev !== 'string') {
      throw new Error(`client-modules: boot manifest entry ${where} must carry string id/url/rev`)
    }
    if (seenEntryIds.has(row.id)) throw new Error(`client-modules: duplicate graph entry "${row.id}"`)
    seenEntryIds.add(row.id)
    const subject = `boot manifest entry ${where}`
    requireMainDocument(subject, row.isolation)
    const inject = optionalStringArray(subject, 'inject', row.inject)
    const external = optionalStringArray(subject, 'external', row.external)
    const chunks = row.chunks === undefined ? undefined : parseChunkRevisions(subject, row.chunks)
    if (row.immediately !== undefined && typeof row.immediately !== 'boolean') {
      throw new Error(`client-modules: boot manifest entry ${where} immediately must be a boolean`)
    }
    if (row.optional !== undefined && typeof row.optional !== 'boolean') {
      throw new Error(`client-modules: boot manifest entry ${where} optional must be a boolean`)
    }
    moduleFields.push({
      id: row.id,
      url: row.url,
      rev: row.rev,
      ...(chunks === undefined ? {} : { chunks }),
      inject: inject === undefined ? [] : [...inject],
      external: external === undefined ? [] : [...external],
      ...(row.optional === true ? { optional: true } : {}),
    })
    plugins.push({
      id: row.id,
      inject: inject === undefined ? [] : [...inject],
      immediately: row.immediately === true,
    })
  }

  const initialBatches = new Map<string, WebBootBatch>()
  const bootstrapIds = new Set<string>()
  const batchUrls = new Set<string>()
  for (const value of graph.batches as unknown[]) {
    if (typeof value !== 'object' || value === null) {
      throw new Error('client-modules: boot manifest batch is not an object')
    }
    const batch = value as Record<string, unknown>
    const phase = batch.phase
    if (phase !== 'bootstrap' && phase !== 'application') {
      throw new Error(`client-modules: boot manifest batch phase must be "bootstrap" or "application", received ${JSON.stringify(phase)}`)
    }
    if (typeof batch.url !== 'string' || typeof batch.rev !== 'string') {
      throw new Error(`client-modules: boot manifest ${phase} batch must carry string url/rev`)
    }
    if (batchUrls.has(batch.url)) {
      throw new Error(`client-modules: boot manifest carries duplicate batch URL ${JSON.stringify(batch.url)}`)
    }
    batchUrls.add(batch.url)
    const entries = optionalStringArray(`boot manifest ${phase} batch`, 'entries', batch.entries)
    if (entries === undefined || entries.length === 0) {
      throw new Error(`client-modules: boot manifest ${phase} batch entries must be a non-empty string array`)
    }
    const descriptor: WebBootBatch = { phase, url: batch.url, rev: batch.rev, entries }
    for (const id of entries) {
      if (!seenEntryIds.has(id)) {
        throw new Error(`client-modules: boot manifest ${phase} batch names unknown entry "${id}"`)
      }
      if (initialBatches.has(id)) {
        throw new Error(`client-modules: boot manifest entry "${id}" belongs to more than one batch`)
      }
      initialBatches.set(id, descriptor)
      if (phase === 'bootstrap') bootstrapIds.add(id)
    }
  }
  const required = requiredBootIds(moduleFields, bootstrapIds)
  // A multi-entry combo carrying optional bytes cannot serve the required pass.
  const separate = new Set<WebBootBatch>()
  for (const id of seenEntryIds) {
    const batch = initialBatches.get(id)
    if (!required.has(id) && batch !== undefined && batch.entries.length > 1) separate.add(batch)
  }
  const modules = moduleFields.map(({ optional: _declared, ...row }): BootModuleRow => {
    const batch = initialBatches.get(row.id)
    if (batch === undefined) {
      throw new Error(`client-modules: boot manifest entry "${row.id}" belongs to no initial-load batch`)
    }
    const initialUrl = separate.has(batch) ? row.url : batch.url
    return { ...row, initialUrl, ...(required.has(row.id) ? {} : { optional: true }) }
  })
  return {
    rev: graph.rev, ...(release === undefined ? {} : { release }), modules,
    plugins: plugins.map(row => required.has(row.id) ? row : { ...row, optional: true }),
  }
}

/**
 * Decode a wire release identity, dropping members outside {@link WebBootRelease}.
 * @param value - the graph's `release` member.
 * @returns the release, undefined when absent, or null when present but malformed.
 */
function decodeRelease(value: unknown): WebBootRelease | undefined | null {
  if (value === undefined) return undefined
  const release = typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
  const commit = release?.commit
  if (release === undefined || typeof release.version !== 'string' || (commit !== undefined && typeof commit !== 'string')) return null
  return { version: release.version, ...(commit === undefined ? {} : { commit }) }
}

/**
 * Read a Host graph's release without validating the rest of the graph, so releases stay comparable
 * when another release changes the graph format.
 * @param wire - JSON-decoded graph received from the Host.
 * @returns the release, or undefined when the graph carries none or it cannot be read.
 */
export function readRelease(wire: unknown): WebBootRelease | undefined {
  if (typeof wire !== 'object' || wire === null) return undefined
  return decodeRelease((wire as Record<string, unknown>).release) ?? undefined
}

/** Options accepted by {@link ClientBundleRequire.async}. */
export interface ClientAsyncRequireOptions {
  /** Package-local chunk file names the requested chunk requires synchronously, downloaded in parallel as a prefetch hint. */
  readonly deps?: readonly string[]
}

/** Module resolver passed into a registered Client bundle factory. */
export interface ClientBundleRequire {
  /** Resolve a module-table dependency synchronously. */
  (specifier: string): unknown
  /** Load and resolve a package-local dynamic chunk or graph module asynchronously. */
  async(specifier: string, options?: ClientAsyncRequireOptions): Promise<unknown>
  /** Resolve a package asset through the same carrier as stylesheet descriptors. */
  asset(reference: string): string
}

/** One client bundle's factory registration submitted through `window.__ModuleLoader__.load`. */
export interface ClientBundleRegistration {
  /** Optional deferred resource producer, evaluated only on first materialization. */
  meta?: () => {
    readonly stylesheets?: Readonly<Record<string, {
      readonly text: (context: { asset: (reference: string) => string }) => string
    }>>
  }
  /** Plugin id (package name) — the registration key; must match the graph row being executed. */
  id: string
  /** Package-local chunk filename; absent for the package's `client.js` entry. */
  chunk?: string
  /** Package-local chunk filenames this registration requires synchronously; arrived before materialization. */
  deps?: readonly string[]
  /**
   * Closure factory holding the whole bundle body: receives the module-table
   * require whose `async` operation loads generated chunks, and returns the
   * bundle's exports. The factory runs once, at materialization.
   */
  factory: (require: ClientBundleRequire) => Record<string, unknown>
  /**
   * Additional module ids supplied by an `immediately` package's entry registration; each is materialized on first
   * require with this package as its owner.
   */
  provides?: Readonly<Record<string, (require: ClientBundleRequire) => Record<string, unknown>>>
}

/** Inputs passed by the web entry when it creates the client module system. */
export interface ClientModuleCreateOptions {
  /** Raw Host-injected boot graph; the modules bundle owns validation and projection. */
  boot: unknown
  /** Module-table seed: platform-singleton specifier → shell instance. */
  staticModules: Record<string, unknown>
  /** Resolve a bundle asset against the carrier, preserving the original reference by default. */
  resolveAsset?: (reference: string) => string
  /** Transport results for application batches the entry document attempted before creating the module system. */
  preloadedBundles?: ReadonlyMap<string, 'executed' | 'load-failed'>
  /** Bundle-load hook. A cancelled hook must suppress registration. Defaults to a same-origin classic script element. */
  loadBundle?: (url: string, signal?: AbortSignal) => Promise<void>
}

/** The modules bundle after its factory has been materialized by the HTML bootstrap facade. */
export interface ClientBootstrapModule {
  /** Graph/module id carried by the modules bundle registration. */
  id: string
  /** Materialized exports reused when Cordis later activates the modules entry. */
  exports: Record<string, unknown>
}

/** Stable page-global facade: queues early bundle registrations, then registers them live. */
export interface ClientModuleLoaderTarget {
  /** Queue before {@link create}; live registration after it returns. */
  mode: 'queue' | 'live'
  /** Registrations submitted by parser-preloaded scripts before the module system exists. */
  pendingQueue: ClientBundleRegistration[]
  /** Queue or immediately register one bundle factory according to {@link mode}. */
  load(registration: ClientBundleRegistration): void
  /** Create the module system exactly once from the parser-preloaded modules bundle. */
  create(options: ClientModuleCreateOptions): ClientModuleSystem
}

/** Window API of the web boot protocol: the host-injected graph and registration facade. */
export interface DshWindow {
  /** Host-composed entry graph, injected before the shell bundle runs; wire-boundary raw until {@link parseBootManifest}. */
  __DSH_BOOT__?: unknown
  /** HTML-installed facade: a pending registration queue, then the live module-system target. */
  __ModuleLoader__?: ClientModuleLoaderTarget
}

/** Per-module bookkeeping in {@link ClientModuleLoader.loadCache} (flat module-graph boundary). */
export interface ClientModuleRecord {
  /** Module id (entry name / package name). */
  id: string
  /** Materialized exports (`module.exports` from a factory or bootstrap registration). */
  exports: unknown
  /** Owned `<style data-plugin>` tag ids (`data-plugin-css` values) injected during materialization. */
  styles: string[]
  /** Observed `require()` edges (module-graph boundary; only table words can appear). */
  edges: Set<string>
}

/**
 * The internal-contract subset the vendored Loader and the client HMR plugin
 * consume. Mounted on `ctx.loader.internal` by the shell boot and provided
 * as `ctx.modules`.
 */
export interface ClientModuleLoader {
  /** Discriminant against Node's internal loader shapes ('v1'/'v2'). */
  version: 'client'
  /** Latest parsed Host graph, updated by live entry reconciliation. */
  manifest: BootManifest
  /** Page-owned entry reconciliation, shared by boot, graph updates and HMR. */
  entries: ClientEntries
  /** Materialized-module registry: entry or package-local chunk id → record. */
  loadCache: Map<string, ClientModuleRecord>
  /**
   * Internal contract consumed by the vendored Loader's `tree.import`. Resolves
   * `specifier` through the branch order documented on the module, fetching
   * and executing a bundle when needed.
   * @param specifier - module specifier (entry name or table word).
   * @param parentURL - importer URL (unused — the client module graph is flat).
   * @param attrs - Import attributes (unused; interface parity with Node's loader contract).
   * @returns the module's exports.
   */
  import(specifier: string, parentURL: string, attrs: Record<string, unknown>): Promise<unknown>
  /**
   * Stage-one arrival: load the entry's declared dynamic requests, then its
   * own script, to register their factories (no materialization — module side
   * effects wait for import).
   * No-op for materialized bootstrap ids. A registered graph row still
   * registers any unresolved declared requests before skipping its own script;
   * concurrent arrivals share one in-flight task. To force a fresh load (HMR),
   * {@link invalidate} first.
   * @param id - graph entry name.
   * @param signal - lifetime for an optional arrival, shared by the dependency loads it starts.
   */
  prefetch(id: string, signal?: AbortSignal): Promise<void>
  /**
   * Full reset of one non-bootstrap package: drop its entry and chunk factories
   * and materialized records so the next prefetch/import loads its one-resource
   * combo script rather than the initial multi-resource request. The bootstrap
   * module remains materialized.
   * @param id - entry name to invalidate.
   * @param rev - New content revision from the HMR frame; omitted to reuse
   * the graph revision or for page-local modules that register directly.
   */
  invalidate(id: string, rev?: string): void
}

/** Internal construction inputs assembled by the modules bundle's bootstrap export. */
export interface ClientModuleSystemOptions {
  /** Boot graph validated by {@link parseBootManifest}, owned by the resulting module system. */
  manifest: BootManifest
  /** Module-table seed: platform-singleton specifier → shell instance. */
  staticModules: Record<string, unknown>
  /** Resolve a bundle asset against the carrier, preserving the original reference by default. */
  resolveAsset?: (reference: string) => string
  /** Stable HTML-installed registration facade to switch from queue to live mode. */
  registrationTarget: ClientModuleLoaderTarget
  /** Already-materialized modules bundle consumed while creating the system. */
  bootstrapModule: ClientBootstrapModule
  /** Application batch results carried by the entry document alongside its pending registrations. */
  preloadedBundles?: ClientModuleCreateOptions['preloadedBundles']
  /** Bundle-load hook. Defaults to a same-origin classic script element. */
  loadBundle?: ClientModuleCreateOptions['loadBundle']
}
