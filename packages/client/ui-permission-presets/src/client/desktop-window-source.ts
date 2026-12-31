/** Per-conversation desktop phase and window picture, refreshed when the Host announces a change. */
import { parseClientSessionKey } from '@deepseek-ai/dsh-client-runtime/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { DesktopConfirmation, SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'

type DesktopApi = ConnectionHandle['api']['desktop']
/** One picture of the window that the Agent last observed. */
export type DesktopFrameView = NonNullable<NonNullable<DesktopConfirmation['preview']>['frame']>

/** Rendered state; no `status` means that this conversation neither requests nor holds the desktop. */
export interface DesktopWindowState {
  readonly status?: DesktopConfirmation
  readonly frame?: DesktopFrameView
  /** The person reduced the window to its title; no pictures are requested. */
  readonly collapsed: boolean
  /** A decision is being saved. */
  readonly busy: boolean
  /** The last decision was not saved. */
  readonly failed: boolean
}

/** Live inputs for one conversation. */
export interface DesktopWindowDeps {
  readonly sessionId: SessionId
  readonly session: HostObservable<{ readonly running: boolean }>
  readonly status: DesktopApi['status']
  /** Save the viewer's application or its withdrawal for the displayed target. */
  readonly confirm: (target: DesktopConfirmation, confirmed: boolean, signal: AbortSignal) => ReturnType<DesktopApi['confirm']>
  /** Whether this Runtime can have a managed desktop. */
  readonly available: () => boolean
  readonly subscribeActivity: (listener: (root: SessionId) => void) => () => void
  readonly subscribeReset: (listener: () => void) => () => void
  /** Whether the page is on screen; hidden pages request no pictures. */
  readonly visible: HostObservable<boolean>
}

/** Stable source and the operations of its window. */
export interface DesktopWindowSource extends HostObservable<DesktopWindowState> {
  /** Apply for the desktop, or decline and withdraw. */
  decide(confirmed: boolean): Promise<void>
  collapse(collapsed: boolean): void
}

const IDLE: DesktopWindowState = { collapsed: false, busy: false, failed: false }

/**
 * Create the source of one pane. It reads and subscribes only while a component observes it.
 * @param deps - exact pane, transport and page visibility.
 * @returns observable state with the pane's decisions.
 */
export function createDesktopWindowSource(deps: DesktopWindowDeps): DesktopWindowSource {
  let state = IDLE
  let observers = 0
  let disposers: readonly (() => void)[] = []
  let reading: AbortController | undefined
  let saving: AbortController | undefined
  let again = false
  let retryFactor = 1
  let timer: ReturnType<typeof setTimeout> | undefined
  // A subagent pane learns its root from the first read; events always name the root.
  let root = parseClientSessionKey(deps.sessionId)?.sessionId ?? deps.sessionId
  let rootKnown = false
  const listeners = new Set<() => void>()

  const publish = (next: DesktopWindowState): void => {
    state = next
    for (const listener of listeners) listener()
  }
  const watching = (): boolean => state.status?.activity?.phase === 'held' && state.status.preview !== undefined
    && !state.collapsed && deps.visible.getSnapshot()

  const accept = (status: DesktopConfirmation | undefined): void => {
    retryFactor = 1
    if (status !== undefined) { root = status.rootSessionId; rootKnown = true }
    if (status?.activity === undefined) {
      if (state.status !== undefined || state.failed) publish({ ...IDLE, busy: state.busy })
      return
    }
    const held = status.activity.phase === 'held' && status.preview !== undefined
    const frame = held ? status.preview?.frame ?? state.frame : undefined
    const { frame: _previous, ...rest } = state
    publish({ ...rest, status, ...(frame === undefined ? {} : { frame }) })
  }

  const read = async (): Promise<void> => {
    if (reading !== undefined) { again = true; return }
    if (!deps.available()) { accept(undefined); return }
    const request = reading = new AbortController(), pictured = watching()
    again = false
    clearTimeout(timer)
    let interval: number | undefined
    try {
      const { result } = await deps.status({ sessionId: deps.sessionId, ...(pictured
        ? { capturePreview: true as const, ...(state.frame === undefined ? {} : { afterFrame: state.frame.id }) } : {}) }, request.signal, 'low')
      if (request.signal.aborted) return
      const value = result.ok ? result.value : null
      accept(value === null || 'unavailableReason' in value ? undefined : value)
      again ||= !pictured && watching()
      interval = value !== null && !('unavailableReason' in value) ? value.preview?.intervalMs : undefined
    } catch (error) {
      if (request.signal.aborted) return
      console.warn('[ui-permission] desktop status read failed:', error)
      const cadence = state.status?.preview?.intervalMs
      if (cadence !== undefined && watching()) {
        interval = cadence * retryFactor
        retryFactor = Math.min(8, retryFactor * 2)
      }
    } finally {
      if (reading === request) {
        reading = undefined
        if (again) void read()
        else if (interval !== undefined && watching()) timer = setTimeout(() => { if (watching()) void read() }, interval)
      }
    }
  }

  const stop = (): void => {
    for (const dispose of disposers) dispose()
    disposers = []
    clearTimeout(timer)
    retryFactor = 1
    reading?.abort()
    saving?.abort()
    reading = saving = undefined
    again = false
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener)
      if (observers++ === 0) {
        let { running } = deps.session.getSnapshot()
        disposers = [
          deps.subscribeActivity((changed) => { if (changed === root) void read() }),
          deps.subscribeReset(() => {
            const active = state.status !== undefined || running
            reading?.abort()
            reading = undefined
            accept(undefined)
            if (active) void read()
          }),
          deps.visible.subscribe(() => { if (watching()) void read() }),
          deps.session.subscribe(() => {
            const next = deps.session.getSnapshot().running
            if (next === running) return
            running = next
            if (running && !rootKnown) void read()
          }),
        ]
        if (running) void read()
      }
      return () => {
        listeners.delete(listener)
        if (--observers === 0) { stop(); state = IDLE }
      }
    },
    async decide(confirmed) {
      const target = state.status
      if (target === undefined || state.busy) return
      const request = saving = new AbortController()
      publish({ ...state, busy: true, failed: false })
      try {
        const { result } = await deps.confirm(target, confirmed, request.signal)
        if (request.signal.aborted) return
        publish({ ...state, busy: false, failed: !result.ok })
        if (result.ok) accept(result.value)
      } catch (error) {
        if (request.signal.aborted) return
        console.warn('[ui-permission] desktop decision was not saved:', error)
        publish({ ...state, busy: false, failed: true })
      } finally {
        if (saving === request) saving = undefined
      }
    },
    collapse(collapsed) {
      publish({ ...state, collapsed })
      if (watching()) void read()
    },
  }
}
