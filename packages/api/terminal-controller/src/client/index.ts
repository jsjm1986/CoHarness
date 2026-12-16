/** Client terminal model service; views are keyed independently from Host terminal identities. */
import { Service, type Context } from '@deepseek-ai/cordis'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { TerminalView, terminalIssueOf, type TerminalInputChannelFactory, type TerminalRemote, type TerminalViewIssue } from './model.ts'
import { openWebSocketTerminalInputChannel } from './input-channel.ts'
import { createSnapshotStore, parseClientSessionKey, sessionPersistenceKey, type SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { AgentTerminalId, AgentTerminalInfo, TerminalShell, WebTerminalId, WebTerminalInfo } from '../types.ts'
import { preferredShell, rememberShell } from './shell-preference.ts'
import { TerminalCloseRequests, type TerminalCloseRequest } from './close-requests.ts'
import { TerminalWindowHold } from './retention.ts'
import { TerminalBindings } from './bindings.ts'

export { terminalIssueOf } from './model.ts'
export type { TerminalView, TerminalViewState, TerminalViewIssue, TerminalRenderFrame, TerminalRemote } from './model.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** React-free browser terminal views and explicit process cleanup. */
    webTerminals: ClientTerminals
  }
}

/** Verified ownership of private terminal recovery and pending cleanup records. */
export interface TerminalIdentitySource {
  /** Read the verified account/runtime/Session persistence key, or undefined after invalidation. */
  key(sessionId: SessionId): string | undefined
  /** Observe ownership changes; callbacks also run when previously unknown identity becomes available. */
  subscribe(listener: () => void): () => void
}

/** Session- and account-bound operations on persistent Agent PTYs. No input is stored or retried. */
export interface AgentTerminalControls {
  /** Notify the surface when its account no longer owns this Session. */
  readonly onRevoke: (close: () => void) => () => void
  /** Read available Agent terminals. */
  readonly list: (signal: AbortSignal) => Promise<readonly AgentTerminalInfo[]>
  /** Read one terminal's bounded output. */
  readonly read: (id: AgentTerminalId, signal: AbortSignal) => Promise<string>
  /** Send operator input and retain control. */
  readonly write: (id: AgentTerminalId, data: string, signal: AbortSignal) => Promise<void>
  /** Explicitly relinquish control of this terminal. */
  readonly handBack: (id: AgentTerminalId, signal: AbortSignal) => Promise<boolean>
}

/** Host-discovered shell menu with the browser's remembered available choice. */
export interface TerminalLaunchShells {
  readonly shells: readonly TerminalShell[]
  readonly selectedShell: string | undefined
}

/** A failed background close that can be retried without restoring its tab. */
export interface TerminalCloseFailure {
  readonly id: WebTerminalId
  readonly title: string
  readonly message: string
}

/** Session and occurrence lookup, independent tab and terminal identities and background cleanup. */
export class ClientTerminals extends Service {
  /** Failed cleanup tasks; successful and in-progress closes have no visible notification. */
  readonly closeFailures: SnapshotStore<readonly TerminalCloseFailure[]> = createSnapshotStore<readonly TerminalCloseFailure[]>([])
  private readonly requests: TerminalCloseRequests
  private readonly recoveredCloses = new WeakSet<TerminalCloseRequest>()
  private readonly closing = new Map<string, Promise<void>>()
  private readonly closed = new Set<WebTerminalId>()
  private disposed = false
  private readonly views = new Map<SessionId, Map<string, TerminalView>>()
  private readonly bindings: TerminalBindings
  private readonly identities = new Map<SessionId, string>()
  private readonly holds = new Map<SessionId, Map<WebTerminalId, TerminalWindowHold>>()
  private readonly releasing = new Set<Promise<void>>()
  private openTabs: readonly { sessionId: SessionId; tabId: string; contentId: string }[] = []

  /**
   * @param ctx - Client root Context with Gateway and terminal Remote namespace.
   * @param remote - generated terminal namespace.
   * @param identity - verified account/runtime identity and invalidation notifications.
   * @param openInputChannel - optional low-latency WebSocket input channel factory.
   */
  constructor(
    ctx: Context,
    private readonly remote: TerminalRemote,
    private readonly identity: TerminalIdentitySource,
    private readonly openInputChannel?: TerminalInputChannelFactory,
  ) {
    super(ctx, 'webTerminals')
    this.requests = new TerminalCloseRequests(sessionId => identity.key(sessionId))
    this.bindings = new TerminalBindings(sessionId => identity.key(sessionId))
    ctx.effect(() => identity.subscribe(() =>{  this.reconcileIdentity() }), 'terminal-controller.private-scope')
    ctx.effect(() => async () => {
      this.disposed = true
      const detaching = [...this.views.values()].flatMap(views => [...views.values()].map(view => view.dispose()))
      this.views.clear()
      this.bindings.clear()
      const holds = [...this.holds.values()].flatMap(holds => [...holds.values()].map(hold => hold.dispose()))
      this.holds.clear()
      await Promise.all([...detaching, ...holds, ...this.releasing, ...this.closing.values()])
    }, 'terminal-controller.client.views')
    this.reconcileIdentity()
  }

  /**
   * Return the stable model for one sidebar occurrence.
   * @param sessionId - owning Session.
   * @param key - sidebar occurrence key.
   * @param contentId - globally unique content identity; layout-local tab ids are not persistence keys.
   * @param terminalId - existing Host identity when restoring a listed terminal; otherwise reuse the saved content identity.
   * @param shellPath - explicit shell for a new terminal; restored terminals retain their own shell.
   * @returns its observable state and terminal commands.
   */
  view(sessionId: SessionId, key: string, contentId: string, terminalId?: WebTerminalId, shellPath?: string): TerminalView {
    const identity = this.requireIdentity(sessionId)
    let views = this.views.get(sessionId)
    if (views === undefined) { views = new Map(); this.views.set(sessionId, views) }
    let view = views.get(key)
    if (view === undefined) {
      const saved = terminalId ?? this.bindings.get(sessionId, contentId)
      const id = saved ?? randomUUID() as WebTerminalId
      if (saved === undefined || terminalId !== undefined) this.bindings.set(sessionId, contentId, id, saved === undefined)
      const pending = () => this.identity.key(sessionId) === identity && this.bindings.pending(sessionId, contentId, id)
      const allocation = terminalId === undefined && (saved === undefined || pending()) && {
        automatic: saved === undefined,
        pending,
        confirm: () => { if (pending()) this.bindings.set(sessionId, contentId, id) },
      }
      view = new TerminalView(sessionId, this.remote, this.ctx.remote, id, allocation, shellPath,
        signal => this.hold(sessionId, id).ready(signal), identity, this.openInputChannel)
      views.set(key, view)
      this.reconcileHolds()
      void view.refresh()
    }
    return view
  }

  /**
   * Open the Agent terminal controls for the currently verified account.
   * @param sessionId - Session containing the Agent's terminal.
   * @returns operations bound to that account, or undefined when unavailable.
   */
  agentControls(sessionId: SessionId): AgentTerminalControls | undefined {
    const identity = this.identity.key(sessionId)
    const { agentTerminals, agentOutput, agentInput, handBack } = this.remote
    if (identity === undefined || agentTerminals === undefined || agentOutput === undefined
      || agentInput === undefined || handBack === undefined) return undefined
    const owns = (): boolean => !this.disposed && this.identity.key(sessionId) === identity
    const current = async <T>(
      signal: AbortSignal, send: () => Promise<{ ok: true; value: T } | { ok: false; error: unknown }>,
    ): Promise<T> => {
      signal.throwIfAborted()
      if (!owns()) throw new Error('Terminal ownership changed')
      const result = await send()
      signal.throwIfAborted()
      if (!owns()) throw new Error('Terminal ownership changed')
      if (!result.ok) throw result.error
      return result.value
    }
    return {
      onRevoke: close => this.identity.subscribe(() => { if (!owns()) close() }),
      list: signal => current(signal, () => agentTerminals(sessionId, signal)),
      read: (id, signal) => current(signal, () => agentOutput(sessionId, id, signal)),
      write: (id, data, signal) => current(signal, () => agentInput(sessionId, id, data, signal)),
      handBack: (id, signal) => current(signal, () => handBack(sessionId, id, signal)),
    }
  }

  /**
   * Discover available launch choices on demand without allocating a PTY.
   * @param sessionId - target Session.
   * @param signal - the menu request lifetime.
   * @returns installed shells and the currently usable browser preference.
   */
  async launchShells(sessionId: SessionId, signal: AbortSignal): Promise<TerminalLaunchShells> {
    const identity = this.requireIdentity(sessionId)
    const result = await this.remote.shells(sessionId, signal)
    if (this.disposed || this.identity.key(sessionId) !== identity) throw new Error('Terminal ownership changed')
    if (!result.ok) throw result.error
    const previous = preferredShell(identity)
    return { shells: result.value, selectedShell: result.value.find(shell => shell.path === previous)?.path ?? result.value[0]?.path }
  }

  /**
   * Classify a terminal failure for surfaces that cannot hold a model view.
   * @param error - rejection from a terminal Remote call or service operation.
   * @returns the translatable issue, or undefined for unclassified failures.
   */
  issueOf(error: unknown): TerminalViewIssue | undefined { return terminalIssueOf(error) }

  /**
   * Remember the guide selection before allocating its terminal tab.
   * @param sessionId - Session whose verified owner stores the preference.
   * @param path - shell selected from Host discovery.
   */
  selectShell(sessionId: SessionId, path: string): void { rememberShell(this.requireIdentity(sessionId), path) }

  /**
   * Save a close intent and release the tab immediately; cleanup outlives DOM unmount and reload.
   * @param sessionId - owning Session.
   * @param key - sidebar occurrence key, including an inactive restored tab.
   * @param contentId - globally unique content identity whose binding is removed.
   * @param terminalId - restored identity if the tab has no model yet.
   */
  close(sessionId: SessionId, key: string, contentId: string, terminalId?: WebTerminalId): void {
    this.requireIdentity(sessionId)
    const views = this.views.get(sessionId)
    const view = views?.get(key)
    const id = view?.id ?? terminalId ?? this.bindings.get(sessionId, contentId)
    if (id === undefined) return
    const request: TerminalCloseRequest = { sessionId, id, title: view?.state.getSnapshot().title ?? key }
    this.closed.add(id)
    this.requests.save(request)
    this.recoveredCloses.add(request)
    this.bindings.delete(sessionId, contentId)
    views?.delete(key)
    if (views?.size === 0) this.views.delete(sessionId)
    this.cleanup(request, view)
    this.reconcileHolds()
  }

  /**
   * Reconcile this window's open terminal occurrences, including dormant saved Sessions.
   * @param tabs - terminal-kind membership supplied by the sidebar layout owner.
   */
  retainTabs(tabs: readonly { sessionId: SessionId; tabId: string; contentId: string }[]): void {
    this.reconcileIdentity()
    this.openTabs = tabs.filter((tab) => {
      const key = this.identity.key(tab.sessionId)
      if (key === undefined) return false
      this.identities.set(tab.sessionId, key)
      return true
    })
    this.reconcileViews()
    this.reconcileHolds()
  }

  /** Dispose views whose tab occurrence left the sidebar without a close handler. */
  private reconcileViews(): void {
    if (this.disposed) return
    for (const [sessionId, views] of this.views) {
      for (const [key, view] of views) {
        // A scope teardown drops tabs without running their close handlers;
        // keeping the model would mark its Host terminal held and suppress
        // recovery, and a re-minted key would inherit the stale model.
        if (this.openTabs.some(tab => tab.sessionId === sessionId && tab.tabId === key)) continue
        views.delete(key)
        const task = view.dispose().finally(() => { this.releasing.delete(task) })
        this.releasing.add(task)
        void task.catch((error: unknown) => { this.ctx.logger.warn('Terminal view disposal failed', error) })
      }
      if (views.size === 0) this.views.delete(sessionId)
    }
  }

  private hold(sessionId: SessionId, id: WebTerminalId): TerminalWindowHold {
    let holds = this.holds.get(sessionId)
    if (holds === undefined) { holds = new Map(); this.holds.set(sessionId, holds) }
    let hold = holds.get(id)
    if (hold === undefined || hold.failed) {
      if (hold !== undefined) this.release(hold)
      hold = new TerminalWindowHold(this.ctx.remote, this.remote, sessionId, id)
      holds.set(id, hold)
    }
    return hold
  }

  private reconcileHolds(): void {
    if (this.disposed) return
    const wanted = new Map<SessionId, Set<WebTerminalId>>()
    for (const tab of this.openTabs) {
      const id = this.bindings.get(tab.sessionId, tab.contentId)
      if (id === undefined || this.closed.has(id)) continue
      let ids = wanted.get(tab.sessionId)
      if (ids === undefined) { ids = new Set(); wanted.set(tab.sessionId, ids) }
      ids.add(id)
      const view = this.views.get(tab.sessionId)?.get(tab.tabId)
      if (view === undefined || view.state.getSnapshot().info !== undefined) {
        if (!this.holds.get(tab.sessionId)?.has(id)) this.hold(tab.sessionId, id)
      }
    }
    for (const [sessionId, holds] of this.holds) {
      for (const [id, hold] of holds) {
        if (!wanted.get(sessionId)?.has(id)) { holds.delete(id); this.release(hold) }
      }
      if (holds.size === 0) this.holds.delete(sessionId)
    }
  }

  private release(hold: TerminalWindowHold): void {
    const releasing = hold.dispose().finally(() => { this.releasing.delete(releasing) })
    this.releasing.add(releasing)
    void releasing.catch((error: unknown) => { this.ctx.logger.warn('Terminal hold release failed', error) })
  }

  /**
   * Query Host terminals without a live view or unfinished close.
   * @param sessionId - Session being displayed.
   * @returns terminals available for opening as recovered tabs.
   */
  async recover(sessionId: SessionId): Promise<WebTerminalInfo[]> {
    const identity = this.requireIdentity(sessionId)
    const result = await this.remote.list(sessionId)
    if (this.disposed || this.identity.key(sessionId) !== identity) throw new Error('Terminal ownership changed')
    if (!result.ok) {
      // Background restoration stays quiet when the caller has no terminal qualification.
      if (result.error.code === 'terminal/forbidden') return []
      throw new Error(result.error.message)
    }
    const held = new Set([...(this.views.get(sessionId)?.values() ?? [])].map(view => view.id))
    const closing = new Set(this.requests.pending().map(request => request.id))
    return result.value.filter(info => !held.has(info.id) && !closing.has(info.id) && !this.closed.has(info.id))
  }

  /**
   * Retry a saved close request without reopening its tab.
   * @param id - failed terminal identity.
   */
  retryClose(id: WebTerminalId): void {
    const record = this.requests.pending().find(item => item.id === id)
    if (record !== undefined) this.cleanup(record)
  }

  private requireIdentity(sessionId: SessionId): string {
    if (this.disposed) throw new Error('Terminal ownership is not verified')
    const current = this.identity.key(sessionId)
    if (current === undefined) throw new Error('Terminal ownership is not verified')
    this.reconcileIdentity()
    this.identities.set(sessionId, current)
    return current
  }

  private reconcileIdentity(): void {
    if (this.disposed) return
    let changed = false
    for (const [sessionId, key] of this.identities) {
      if (this.identity.key(sessionId) === key) continue
      changed = true
      this.identities.delete(sessionId)
      for (const view of this.views.get(sessionId)?.values() ?? []) {
        const task = view.dispose().finally(() => { this.releasing.delete(task) })
        this.releasing.add(task)
        void task.catch((error: unknown) => { this.ctx.logger.warn('Terminal view disposal failed', error) })
      }
      this.views.delete(sessionId)
      for (const hold of this.holds.get(sessionId)?.values() ?? []) this.release(hold)
      this.holds.delete(sessionId)
      this.openTabs = this.openTabs.filter(tab => tab.sessionId !== sessionId)
    }
    if (changed) { this.bindings.clear(); this.closed.clear(); this.closeFailures.set([]) }
    this.requests.refresh()
    for (const request of this.requests.pending()) {
      this.identities.set(request.sessionId, this.identity.key(request.sessionId) as string)
      this.closed.add(request.id)
      if (!this.recoveredCloses.has(request)) { this.recoveredCloses.add(request); this.cleanup(request) }
    }
    this.reconcileHolds()
  }

  private cleanup(record: TerminalCloseRequest, view?: TerminalView): void {
    const address = this.requests.address(record)
    if (address === undefined || this.closing.has(address) || this.disposed || !this.requests.owns(record)) return
    this.closeFailures.set(this.closeFailures.getSnapshot().filter(failure => failure.id !== record.id))
    const pending = (async () => {
      if (view !== undefined) await view.close()
      else {
        const result = await this.remote.close(record.sessionId, record.id)
        if (!result.ok) throw result.error
      }
      this.requests.remove(record)
    })().catch((error: unknown) => {
      if (remoteErrorOf(error)?.code === 'session-not-found') {
        this.requests.remove(record)
        return
      }
      if (!this.disposed && this.requests.owns(record)) this.closeFailures.set([...this.closeFailures.getSnapshot(), {
        id: record.id, title: record.title,
        message: error instanceof Error ? error.message : String(error),
      }])
    }).then(async () => {
      await view?.dispose()
      this.closing.delete(address)
    })
    this.closing.set(address, pending)
  }
}

/** Required Client transport and terminal namespace. */
export const inject = ['remote', 'sessions', 'connection', 'projectUiPolicy']

/**
 * Remote namespaces this plugin self-mounts through `ctx.remote.$mount`. The
 * generated contribution exists only in built `lib/`; test assemblies stand in
 * by providing `remote.terminal` before this row activates, and apply then
 * takes the provided namespace instead of mounting its own.
 */
export const remoteNamespaces = ['terminal'] as const

/**
 * Install the Client terminal models, self-mounting the generated terminal
 * Remote contribution unless the assembly already provides `remote.terminal`.
 * @param ctx - Client root Context.
 */
export async function apply(ctx: Context): Promise<void> {
  const ready = Promise.withResolvers<void>()
  ctx.effect(function* () {
    const namespace = ctx.get('remote.terminal') === undefined ? ctx.inject(['remote'], async (scope) => {
      const { default: terminalRemote } = await import('@deepseek-ai/dsh-api-terminal-controller/remote')
      return await scope.remote.$mount(terminalRemote)
    }) : undefined
    if (namespace !== undefined) yield namespace.dispose
    const views = ctx.inject(['remote.terminal'], (scope) => {
      const connection = ctx.get('connection') as ConnectionHandle
      new ClientTerminals(scope, scope.get('remote.terminal') as TerminalRemote, {
        key: sessionId => sessionPersistenceKey(ctx.sessions, sessionId,
          connection.hostDescription.getSnapshot()?.executionAuthorityRequired, ctx.projectUiPolicy.getSnapshot().verifiedAccountId),
        subscribe: (listener) => {
          const disposers = [ctx.sessions.list.subscribe(listener), connection.hostDescription.subscribe(listener),
            ctx.projectUiPolicy.subscribe(listener)]
          return () => { for (const dispose of disposers) dispose() }
        },
      }, target => openWebSocketTerminalInputChannel(
        { ...target, sessionId: parseClientSessionKey(target.sessionId)?.sessionId ?? target.sessionId },
        value => (connection.forSession?.(target.sessionId) ?? connection).privateResourceUrl?.(value) ?? value,
      ))
    })
    yield views.dispose
    ready.resolve(Promise.resolve(namespace?.await()).then(async () => { await views.await() }))
  }, 'terminal-controller.client')
  await ready.promise
}
