/** Internal React bindings for the renderer host and current or explicit Session bundles. */
import { createContext, useContext, type ReactNode } from 'react'
import type {
  SessionMaybeProvideInfo, SessionProvideInfo,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { RendererBindings } from './renderer-bindings.ts'
export { keyedObservableHook, type KeyedSnapshotHook } from './renderer-bindings.ts'

/**
 * A missing-provider assembly error: the shell wired the tree wrong. The slot
 * error boundary rethrows this class so misassembly stays fail-loud while
 * registrant errors (inject factories, entry components) are contained
 * per entry.
 */
export class SlotAssemblyError extends Error {}

/** In-package renderer host context. */
export const HostContext = createContext<RendererBindings | null>(null)

/**
 * Read the installed renderer host; throws outside the rendered root tree
 * (framework components must not render detached from the renderer).
 * @returns bindings for the active renderer and host.
 */
export function useRenderer(): RendererBindings {
  const renderer = useContext(HostContext)
  if (!renderer) throw new SlotAssemblyError('slot machinery rendered outside the installed renderer tree')
  return renderer
}

const BindingContext = createContext<SessionMaybeProvideInfo | null>(null)

/** Read the current-session-optional bundle supplied at the root. */
export function useSessionMaybeProvideInfo(): SessionMaybeProvideInfo {
  const info = useContext(BindingContext)
  if (!info) throw new SlotAssemblyError('session-aware slot rendered outside the root binding provider')
  return info
}

/**
 * Read the enclosing session provide bundle; throws outside a SessionProvider
 * subtree (session slots must not render without a session).
 * @returns the enclosing bundle.
 */
export function useSessionProvideInfo(): SessionProvideInfo {
  const info = useSessionMaybeProvideInfo()
  if (info.sessionId === undefined) throw new SlotAssemblyError('strict session slot rendered without a session')
  return info as SessionProvideInfo
}

/**
 * Root-level binding provider. It follows current selection without a key;
 * per-entry identity is the outlet's adoption bookkeeping (SessionMaybeEntry):
 * a blank-born incarnation adopts the first session without remounting, and
 * every later transition (switch or loss) remounts like a strict entry.
 */
export function SessionMaybeProvider({ children }: { children: ReactNode }) {
  const { host, hooks: { observableHook } } = useRenderer()
  const info = observableHook(host.sessions.provideInfo)(s => s)
  return (
    <BindingContext.Provider value={info}>
      {children}
    </BindingContext.Provider>
  )
}

/** SessionProvider API: render-prop body plus the no-session branch. */
export interface SessionProviderProps {
  /** Optional explicit Session id for a mounted multi-pane surface. */
  sessionId?: string
  /** No-session body (also covers a current id whose session cannot be resolved). */
  empty?: (() => ReactNode) | undefined
  /** Session body; remounted per session via key={sessionId}. */
  children: (sessionId: string) => ReactNode
}

/**
 * Bind current selection or an explicit Session's bundle lifecycle and remount
 * the body under `key={sessionId}` when its identity changes. Explicit bindings
 * use the lifecycle revision when supplied, otherwise current-bundle notifications.
 * This layer uses plain string ids; `PropsRuntime` applies the branded type.
 */
export function SessionProvider({ empty, children, sessionId }: SessionProviderProps) {
  const { host, hooks: { observableHook } } = useRenderer()
  const currentInfo = observableHook(host.sessions.provideInfo)(info => sessionId === undefined ? info : undefined)
  const explicitInfo = observableHook<unknown>(host.sessions.provideInfoRevision ?? host.sessions.provideInfo)(
    () => sessionId === undefined ? undefined : host.sessions.provideInfoFor?.(sessionId),
  )
  const info = sessionId === undefined ? currentInfo : explicitInfo
  if (info?.sessionId === undefined) return <>{empty?.() ?? null}</>
  const id = info.sessionId
  return (
    <BindingContext.Provider value={info} key={id}>
      {children(id)}
    </BindingContext.Provider>
  )
}
