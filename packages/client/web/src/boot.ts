/**
 * Web boot kernel. It owns only the module system, Cordis loader, and a
 * framework-free boot page; plugin composition and the renderer handoff are
 * `bootClient` and `mountClient`. The dynamic UI renderer receives the mount
 * point after the required client entries activate.
 * @module @deepseek-ai/dsh-client-web/src/boot
 */
import { Context } from '@deepseek-ai/cordis'
import type {
  BootManifest, ClientModuleCreateOptions, ClientModuleSystem, DshWindow,
} from '@deepseek-ai/dsh-client-modules/client'
import { bootClient } from './boot-client.ts'
import { BootPage } from './boot-page.ts'
import { sampleBrowserPerformance, type BrowserPerformance } from './browser-performance.ts'
import { mountClient } from './mount.ts'
import {
  compatibleIndexEffects, fetchRuntimeBootstrap, loadRemoteEntry, remoteEntrySelection,
  RemoteEntryAccountChanged, remoteEntryUrl, runtimeIndexGlobals,
  type EarlyRemoteFetch, type RemoteEntrySelection, type RemoteIndex,
} from './remote-entry.ts'
export type { EarlyRemoteFetch } from './remote-entry.ts'
import { StartupDraftView } from './startup-draft.ts'
import './abort-signal.ts'
import './base.css'

/** Module transport hook replaced by jsdom tests. */
export type BootSeams = Pick<ClientModuleCreateOptions, 'loadBundle' | 'resolveAsset'> & {
  /** React modules supplied by a trusted carrier before the first plugin materializes. */
  readonly reactRuntime?: import('./seed.ts').ReactRuntime
}

/** Target description handed to an in-process SPA runtime switch. */
export interface SoftRuntimeSwitchRequest {
  readonly destination: string
  readonly runtimeId: string
  readonly scope: 'personal' | `project:${number}`
  readonly nodeId?: string
}

/** Document navigation service owned by the mounted client context. */
export type SoftRuntimeSwitch = NonNullable<Context['switchWebRuntime']>

interface SoftSwitchHistoryState {
  readonly dshSoftNav: true
  readonly position?: number
  readonly runtimeId: string
  readonly scope: 'personal' | `project:${number}`
  readonly nodeId?: string
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const SCOPE_RE = /^(?:personal|project:[1-9][0-9]*)$/u

function parseCurrentDocumentIdentity(): {
  readonly principalId: number
  readonly runtimeId: string
  readonly scope: 'personal' | `project:${number}`
  readonly nodeId?: string
} | undefined {
  const raw = (globalThis as { __DSH_DOCUMENT_IDENTITY__?: unknown }).__DSH_DOCUMENT_IDENTITY__
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  if (record.version !== 1
    || typeof record.principalId !== 'number' || !Number.isSafeInteger(record.principalId) || record.principalId <= 0) {
    return undefined
  }
  const target = record.runtimeTarget
  if (typeof target !== 'object' || target === null || Array.isArray(target)) return undefined
  const t = target as Record<string, unknown>
  if (typeof t.runtimeId !== 'string' || !UUID_RE.test(t.runtimeId)) return undefined
  let scope: 'personal' | `project:${number}`
  if (t.kind === 'personal') scope = 'personal'
  else if (t.kind === 'project' && typeof t.projectId === 'number' && Number.isSafeInteger(t.projectId) && t.projectId > 0) {
    scope = `project:${t.projectId}`
  } else return undefined
  const nodeId = typeof t.nodeId === 'string' && UUID_RE.test(t.nodeId) ? t.nodeId : undefined
  return {
    principalId: record.principalId,
    runtimeId: t.runtimeId,
    scope,
    ...(nodeId === undefined ? {} : { nodeId }),
  }
}

function isSoftSwitchHistoryState(value: unknown): value is SoftSwitchHistoryState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record.dshSoftNav === true
    && (record.position === undefined || typeof record.position === 'number' && Number.isSafeInteger(record.position))
    && typeof record.runtimeId === 'string' && UUID_RE.test(record.runtimeId)
    && typeof record.scope === 'string' && SCOPE_RE.test(record.scope)
    && (record.nodeId === undefined || (typeof record.nodeId === 'string' && UUID_RE.test(record.nodeId)))
}

function markBootStage(stage: string): void {
  try {
    performance.mark(`dsh:boot:${stage}`)
  } catch { /* Boot telemetry cannot fail application startup in restricted runtimes. */ }
}

/** Browser boot entry that renders native input before loading the renderer's shared modules. */
export class AppWebEntry {
  private readonly container: HTMLElement
  private readonly seams: BootSeams | undefined
  private readonly earlyRemoteFetch: EarlyRemoteFetch | undefined
  private readonly page: BootPage
  private readonly lifetime = new AbortController()
  private startupDraft: StartupDraftView | undefined
  private browserPerformance: BrowserPerformance | undefined
  private ctx: Context | undefined
  private modules: ClientModuleSystem | undefined
  private manifest!: BootManifest
  private reusableDocument = false
  private switchWork: Promise<boolean> | undefined
  private bootWork: Promise<void> | undefined
  private disposal: Promise<void> | undefined
  private prepareSwitch: AbortController | undefined
  private navigationVersion = 0
  private popVersion = 0
  private mountedUrl: string | undefined
  private mountedState: unknown
  private popstateStop: (() => void) | undefined

  /**
   * Draw the boot page; {@link run} starts the loader.
   * @param container - Application mount point.
   * @param seams - Optional module transport replacement.
   * @param earlyRemoteFetch - Optional structured bootstrap fetch already in flight.
   */
  constructor(container: HTMLElement, seams?: BootSeams, earlyRemoteFetch?: EarlyRemoteFetch) {
    this.container = container
    this.seams = seams
    this.earlyRemoteFetch = earlyRemoteFetch
    this.page = new BootPage(container)
  }

  /**
   * Activate the required client entries, then hand the mount point to the
   * UI renderer. Required plugin failures remain visible on the boot page.
   * @param onFailure - Optional carrier-owned fatal presentation; keeps the boot page visible.
   * @returns Resolves after application mount or failure reporting.
   */
  run(onFailure?: (reason: unknown) => void): Promise<void> {
    if (this.isDisposed()) return Promise.resolve()
    return this.bootWork ??= this.start(onFailure)
  }

  private async start(onFailure?: (reason: unknown) => void): Promise<void> {
    try {
      markBootStage('run-start')
      const remote = remoteEntrySelection()
      if (remote === undefined) this.earlyRemoteFetch?.abort()
      const remoteBoot = remote === undefined ? undefined : this.bootRemoteIndex(remote)
      const platform = import('./seed.ts')
      void platform.catch((_error: unknown) => {
        // The remote account check takes precedence over reporting a renderer asset failure.
      })
      const remoteIndex = remoteBoot === undefined ? undefined : await remoteBoot
      if (remoteIndex?.kind === 'full-index') return
      if (remoteIndex !== undefined) markBootStage('remote-entry-ready')
      // Boot-readiness gate: whichever bootstrap applies the injection table
      // settles this deferred once every row has taken effect — the served
      // index resolves it in the rendered tail, so the await returns on the
      // next microtask; an asynchronous bootstrap resolves it after its last
      // row, or rejects it into the failure rendering below. An absent global
      // means no bootstrap owns the document and there is nothing to wait for.
      const gate = (globalThis as { __DSH_BOOT_READY__?: { promise: Promise<void> } }).__DSH_BOOT_READY__?.promise
      if (gate !== undefined) {
        const stopped = Promise.withResolvers<void>()
        const stop = (): void => { stopped.resolve() }
        this.lifetime.signal.addEventListener('abort', stop, { once: true })
        try {
          if (this.isDisposed()) return
          await Promise.race([gate, stopped.promise])
        } finally { this.lifetime.signal.removeEventListener('abort', stop) }
      }
      if (this.isDisposed()) return
      const win = globalThis as DshWindow
      if (remoteIndex !== undefined) this.reusableDocument = remoteIndex.reusable
      else {
        const marker = document.getElementById('dsh-runtime-switch-sources')
        if (marker !== null) {
          try { this.reusableDocument = compatibleIndexEffects(JSON.parse(marker.textContent), win.__DSH_BOOT__) }
          catch { /* An unusable index declaration requires native document navigation. */ }
        }
      }
      const moduleLoader = win.__ModuleLoader__
      if (moduleLoader === undefined) {
        throw new Error('web boot: window.__ModuleLoader__ bootstrap facade is missing')
      }
      // A pre-injected transport (the worker preview page) owns bundle and asset
      // bytes; its loadBundle and resolveAsset are the defaults and explicit
      // seams still win. The global is `ClientTransportHooks`, owned by
      // @deepseek-ai/dsh-client-connection; this structural slice reads its
      // optional members without adding a package edge.
      const transport = (globalThis as {
        __DSH_TRANSPORT__?: Pick<ClientModuleCreateOptions, 'loadBundle' | 'resolveAsset'>
      }).__DSH_TRANSPORT__
      const { getStaticModules } = await platform
      if (this.lifetime.signal.aborted) return
      markBootStage('seed-ready')
      this.modules = moduleLoader.create({
        boot: win.__DSH_BOOT__,
        staticModules: getStaticModules(this.seams?.reactRuntime),
        ...remoteIndex === undefined ? {} : { preloadedBundles: remoteIndex.preloadedBundles },
        ...transport?.loadBundle === undefined ? {} : { loadBundle: transport.loadBundle },
        ...transport?.resolveAsset === undefined ? {} : { resolveAsset: transport.resolveAsset },
        ...this.seams,
      })
      const modules = this.modules
      this.reusableDocument &&= [...document.querySelectorAll('script[data-dsh-module-queue]')]
        .every(script => modules.isBootstrapScript(script.textContent))
      this.manifest = modules.manifest

      const prefetching = this.prefetchImmediateTier()
      const ctx = new Context()
      this.ctx = ctx
      this.installSoftSwitchHook(ctx)
      const draft = this.startupDraft
      if (draft !== undefined) {
        ctx.effect(() => {
          const remove = ctx.reflect.provide('startupDraft', draft)
          return () => { draft.dispose(); return remove() }
        }, 'web boot: local entry draft')
      }
      this.page.setTotal(this.manifest.plugins.filter(row => row.optional !== true).length)
      await prefetching
      if (this.isDisposed()) return
      markBootStage('prefetch-ready')
      await bootClient({
        ctx,
        modules: this.modules,
        manifest: this.manifest,
        onEntryState: (name, state) => {
          if (onFailure === undefined || state !== 'failed') this.page.setState(name, state)
        },
      })
      if (this.isDisposed()) return
      markBootStage('plugins-active')
      if (draft !== undefined && draft.read() !== '') draft.retainAtMount()
      await mountClient(ctx, this.container)
      if (this.isDisposed()) return
      markBootStage('mounted')
      const samplePercent = (win as { __DSH_BROWSER_PERFORMANCE_SAMPLE_PERCENT__?: unknown }).__DSH_BROWSER_PERFORMANCE_SAMPLE_PERCENT__
      this.browserPerformance = sampleBrowserPerformance(samplePercent)
      this.browserPerformance?.mount('pageMount', performance.now())
      if (draft !== undefined) {
        if (draft.read() === '') draft.dispose()
        else draft.retainAtMount()
      }
    } catch (reason) {
      this.earlyRemoteFetch?.abort(reason)
      if (this.lifetime.signal.aborted) return
      console.error(reason)
      if (onFailure !== undefined) onFailure(reason)
      else this.page.fail(reason instanceof Error ? reason.message : String(reason))
      if (this.startupDraft !== undefined) {
        if (reason instanceof RemoteEntryAccountChanged) this.startupDraft.dispose()
        else {
          this.page.attachDraft(this.startupDraft)
          this.startupDraft.showUnavailable()
        }
      }
    }
  }

  /**
   * Switch this mounted shell to another same-principal, same-release runtime
   * in-process without a full browser document reload. Keeps V8 bundles, CSS,
   * and matching-revision plugin factories warm while cleanly disposing the
   * prior Cordis context and mounting a fresh one for the target runtime.
   * Returns `false` whenever a full document navigation is required (different
   * release, changed bootstrap module, `full-index`, account change, or
   * standalone/non-Gateway host).
   * @param request - Target runtime coordinates and destination URL.
   * @param historyMode - `'push'` updates browser history; `'popstate'` reflects an existing history transition.
   * @param signal - Optional navigation cancellation before the current context is replaced.
   * @returns `true` if handled in-process (or fail-safe navigated after teardown); `false` to fall back cleanly before teardown.
   */
  async switchRuntime(request: SoftRuntimeSwitchRequest, historyMode: 'push' | 'popstate' = 'push', signal?: AbortSignal): Promise<boolean> {
    if (historyMode === 'push') this.popVersion++
    const version = ++this.navigationVersion
    this.prepareSwitch?.abort()
    if (this.switchWork !== undefined) await this.switchWork
    if (version !== this.navigationVersion || this.isDisposed() || signal?.aborted) return false
    const prepare = this.prepareSwitch = new AbortController()
    const navigation = AbortSignal.any([this.lifetime.signal, prepare.signal, ...signal === undefined ? [] : [signal]])
    const work = this.switchWork = this.performSwitch(request, historyMode, navigation)
    try { return await work } finally {
      if (this.switchWork === work) { this.switchWork = undefined; this.prepareSwitch = undefined }
    }
  }

  private async performSwitch(request: SoftRuntimeSwitchRequest, historyMode: 'push' | 'popstate', navigation: AbortSignal): Promise<boolean> {
    if (this.ctx === undefined || this.modules === undefined || !this.reusableDocument) return false
    if (!UUID_RE.test(request.runtimeId) || !SCOPE_RE.test(request.scope)) return false
    if (request.nodeId !== undefined && !UUID_RE.test(request.nodeId)) return false
    const globals = globalThis as Record<string, unknown>
    if (globals.__DSH_TRANSPORT__ !== undefined) return false
    if (typeof location !== 'undefined' && new URLSearchParams(location.search).has('fixture')) return false
    const current = parseCurrentDocumentIdentity()
    if (current === undefined) return false
    const destination = new URL(request.destination, location.origin)
    if (destination.origin !== location.origin || destination.pathname !== '/'
      || destination.searchParams.has('dshRuntime') && destination.searchParams.get('dshRuntime') !== request.runtimeId
      || destination.searchParams.has('dshTarget') && destination.searchParams.get('dshTarget') !== request.scope
      || destination.searchParams.has('dshNode') && destination.searchParams.get('dshNode') !== request.nodeId) return false
    const owner = this.ctx
    const modules = this.modules
    const blocked = (): boolean => owner.bail('web/runtime-switch-blocked') === true
    let toreDown = false
    try {
      if (blocked()) return this.retainCurrentDocument(historyMode)
      const measuredStart = this.browserPerformance === undefined ? undefined : performance.now()
      markBootStage('soft-switch-start')
      let payload
      try {
        payload = await fetchRuntimeBootstrap({
          principalId: current.principalId,
          runtimeId: request.runtimeId,
          scope: request.scope,
          ...(request.nodeId === undefined ? {} : { nodeId: request.nodeId }),
        }, navigation, text => modules.isBootstrapScript(text))
      } catch {
        return !navigation.aborted && blocked() ? this.retainCurrentDocument(historyMode) : false
      }
      if (navigation.aborted || this.ctx !== owner) return false
      if (blocked()) return this.retainCurrentDocument(historyMode)
      if (payload === undefined) return false

      const nextManifest = this.modules.canRebindManifest(payload.bootGraph)
      if (nextManifest === undefined) return false
      if (historyMode === 'push' && typeof history !== 'undefined') {
        if (!isSoftSwitchHistoryState(history.state)) {
          const initialState: SoftSwitchHistoryState = {
            dshSoftNav: true, position: 0,
            runtimeId: current.runtimeId,
            scope: current.scope,
            ...(current.nodeId === undefined ? {} : { nodeId: current.nodeId }),
          }
          history.replaceState({ ...history.state, ...initialState }, '', location.href)
        }
        const nextState: SoftSwitchHistoryState = {
          dshSoftNav: true, position: (isSoftSwitchHistoryState(history.state) ? history.state.position ?? 0 : 0) + 1,
          runtimeId: request.runtimeId,
          scope: request.scope,
          ...(request.nodeId === undefined ? {} : { nodeId: request.nodeId }),
        }
        history.pushState(nextState, '', request.destination)
        this.ensurePopstateListener()
      }

      toreDown = true
      const previousCtx = this.ctx
      this.ctx = undefined
      await previousCtx.fiber.dispose()
      if (this.isDisposed()) return true

      for (const name of runtimeIndexGlobals) {
        if (!payload.globals.has(name)) Reflect.deleteProperty(globals, name)
      }
      for (const [name, value] of payload.globals) {
        globals[name] = value
      }

      this.modules.rebindManifest(nextManifest)
      this.manifest = nextManifest

      const nextCtx = new Context()
      this.ctx = nextCtx
      this.installSoftSwitchHook(nextCtx)
      await this.prefetchImmediateTier()
      if (this.isDisposed()) return true
      await bootClient({ ctx: nextCtx, modules: this.modules, manifest: this.manifest })
      if (this.isDisposed()) return true
      await mountClient(nextCtx, this.container)
      if (this.isDisposed()) return true
      markBootStage('soft-switch-mounted')
      if (measuredStart !== undefined) this.browserPerformance?.mount('switchMount', performance.now() - measuredStart)
      return true
    } catch (error) {
      if (this.isDisposed()) return true
      console.error('[web-boot] in-process runtime switch failed; falling back to document navigation:', error)
      if (toreDown) {
        if (typeof location !== 'undefined') location.assign(request.destination)
        return true
      }
      return false
    }
  }

  /** Dispose the client plugin tree and whichever page owns the mount point. */
  dispose(): Promise<void> {
    return this.disposal ??= this.stop()
  }

  private async stop(): Promise<void> {
    this.lifetime.abort()
    this.modules?.dispose()
    this.browserPerformance?.dispose()
    this.earlyRemoteFetch?.abort()
    this.popstateStop?.()
    this.popstateStop = undefined
    const ctx = this.ctx
    this.ctx = undefined
    if (ctx !== undefined) await ctx.fiber.dispose()
    await Promise.all([this.bootWork, this.switchWork])
    this.startupDraft?.dispose()
    this.page.dispose()
  }

  private isDisposed(): boolean {
    return this.lifetime.signal.aborted
  }

  private installSoftSwitchHook(ctx: Context): void {
    this.mountedUrl = location.href
    this.mountedState = history.state
    ctx.provide('switchWebRuntime', (request, signal) => this.ctx === ctx
      ? this.switchRuntime(request, 'push', signal) : Promise.resolve(false))
  }

  private retainCurrentDocument(mode: 'push' | 'popstate'): boolean {
    if (mode === 'popstate' && this.mountedUrl !== undefined) {
      const mounted = this.mountedState
      const target: unknown = history.state
      if (isSoftSwitchHistoryState(mounted) && isSoftSwitchHistoryState(target)
        && mounted.position !== undefined && target.position !== undefined && mounted.position !== target.position) {
        history.go(mounted.position - target.position)
      } else if (location.href !== this.mountedUrl) history.pushState(mounted, '', this.mountedUrl)
    }
    return true
  }

  private ensurePopstateListener(): void {
    if (this.popstateStop !== undefined || typeof window === 'undefined') return
    const onPopstate = (event: PopStateEvent): void => {
      if (this.lifetime.signal.aborted) return
      const version = ++this.popVersion
      if (location.href === this.mountedUrl && this.ctx !== undefined) { this.prepareSwitch?.abort(); return }
      if (!isSoftSwitchHistoryState(event.state)) {
        this.prepareSwitch?.abort()
        if (this.ctx?.bail('web/runtime-switch-blocked') === true) this.retainCurrentDocument('popstate')
        else location.reload()
        return
      }
      const destination = `${location.pathname}${location.search}`
      void this.switchRuntime({
        destination,
        runtimeId: event.state.runtimeId,
        scope: event.state.scope,
        ...(event.state.nodeId === undefined ? {} : { nodeId: event.state.nodeId }),
      }, 'popstate').then((switched) => {
        if (!switched && !this.lifetime.signal.aborted && version === this.popVersion) location.reload()
      })
    }
    window.addEventListener('popstate', onPopstate)
    this.popstateStop = () => { window.removeEventListener('popstate', onPopstate) }
  }

  private async bootRemoteIndex(remote: RemoteEntrySelection): Promise<RemoteIndex> {
    const draft = new StartupDraftView(remote)
    this.startupDraft = draft
    this.page.attachDraft(draft)
    markBootStage('draft-attached')
    const boot = await loadRemoteEntry(remote, this.lifetime.signal, this.earlyRemoteFetch)
    this.lifetime.signal.throwIfAborted()
    if (boot.kind === 'full-index') {
      this.page.stopProgress()
      if (draft.read() === '') {
        draft.dispose()
        location.replace(remoteEntryUrl(remote, 'full'))
      } else {
        draft.showFullIndex()
      }
    }
    return boot
  }

  /** Prefetch stage-one bundles and their dynamic requests before concurrent plugin imports. */
  private async prefetchImmediateTier(): Promise<void> {
    const modules = this.modules
    if (modules === undefined) return
    await Promise.all(this.manifest.plugins
      .filter(row => row.immediately && row.optional !== true)
      .map(row => modules.prefetch(row.id, this.lifetime.signal).catch((_prefetchError: unknown) => {
        // Prefetch only starts transport early; the Loader import retries and reports this bundle failure.
      })))
  }
}
