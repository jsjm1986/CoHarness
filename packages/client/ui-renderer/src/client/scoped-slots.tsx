/**
 * React renderer for declarative slots. Per-entry bindings enforce child
 * authorization, and entry boundaries contain registrant failures.
 */
import {
  Component, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore,
  type FC, type ReactNode,
} from 'react'
import {
  SlotOwnershipError, StaleAuthorizationError, standardHookPropName,
  type ChainRenderOpts, type HostObservable, type KeyedStandardSource, type LocaleFace, type RenderFactorySlot,
  type RenderOpts, type SessionMaybeProvideInfo, type SessionProvideInfo, type SlotRenderer, type SlotRendererHost,
  type SlotScope, type StoredEntry, type StoredFactory, type Translate,
} from '@deepseek-ai/dsh-client-ui-slots'
import {
  HostContext, SessionMaybeProvider, SessionProvider, SlotAssemblyError, useRenderer, useSessionMaybeProvideInfo,
} from './session-provider.tsx'
import { RendererBindings, type BoundSlotInject, type FactoryRenderOwner, type InjectedProps,
  type RenderSlotBinding, type RenderSlotChainBinding, type SlotHookFactories, type SlotHookFactory } from './renderer-bindings.ts'

/**
 * Per-entry renderSlot bindings. The binding is identity-stable per entry
 * (memoized components must not resubscribe on unrelated re-renders) and dies
 * with the entry: a retained closure calling after the entry's disposal hits
 * the in-ledger check and throws.
 */
function boundRenderSlot(renderer: RendererBindings, entry: StoredEntry): RenderSlotBinding {
  const { host } = renderer
  let binding = renderer.renderSlotCache.get(entry)
  if (!binding) {
    binding = (key, owner, opts) => {
      if (!host.isLive(entry)) {
        throw new StaleAuthorizationError(`renderSlot('${key}') from a disposed registration`)
      }
      // Plain-JS backstop; typed callers are narrowed to the declared keys.
      const declared = entry.children?.[key]
      if (declared === undefined) {
        throw new SlotOwnershipError(`slot '${key}' is not declared by this entry's children`)
      }
      if (declared.kind === 'chain') {
        throw new SlotOwnershipError(`slot '${key}' is declared 'chain' — use renderSlotChain`)
      }
      return <SlotOutlet slotKey={key} ownerProps={owner} opts={opts} />
    }
    renderer.renderSlotCache.set(entry, binding)
  }
  return binding
}

/**
 * Per-entry renderSlotChain bindings: identity-stable per entry (same cache
 * axis as renderSlot — a per-frame dispatch must not rebuild the binding) and
 * dead with the entry. The chain-kind check is the plain-JS backstop twin of
 * the declaration check; typed callers are narrowed to chain keys.
 */
function boundRenderSlotChain(renderer: RendererBindings, entry: StoredEntry): RenderSlotChainBinding {
  const { host } = renderer
  let binding = renderer.renderSlotChainCache.get(entry)
  if (!binding) {
    binding = (key, owner, opts) => {
      if (!host.isLive(entry)) {
        throw new StaleAuthorizationError(`renderSlotChain('${key}') from a disposed registration`)
      }
      const declared = entry.children?.[key]
      if (declared === undefined) {
        throw new SlotOwnershipError(`slot '${key}' is not declared by this entry's children`)
      }
      if (declared.kind !== 'chain') {
        throw new SlotOwnershipError(`slot '${key}' is declared '${declared.kind}', not 'chain' — use renderSlot`)
      }
      return <SlotOutlet slotKey={key} ownerProps={owner} opts={opts} />
    }
    renderer.renderSlotChainCache.set(entry, binding)
  }
  return binding
}

/** Per-owner renderFactorySlot binding: identity-stable per registration and dead with it. */
function boundRenderFactorySlot(renderer: RendererBindings, caller: FactoryRenderOwner): RenderFactorySlot {
  let render = renderer.factoryRenderCache.get(caller)
  if (render !== undefined) return render
  render = ((name: string, props: object, options?: {
    slots?: Readonly<Record<string, FC<InjectedProps>>>
    fallback?: ReactNode
  }) => (
    <FactoryOutlet
      name={name}
      inputProps={props}
      slots={options?.slots}
      fallback={options?.fallback}
      caller={caller}
    />
  )) as RenderFactorySlot
  renderer.factoryRenderCache.set(caller, render)
  return render
}

function boundFactoryRenderSlot(renderer: RendererBindings, definition: StoredFactory): RenderSlotBinding {
  const { host } = renderer
  let binding = renderer.factoryRenderSlotCache.get(definition)
  if (binding !== undefined) return binding
  binding = (key, owner, opts) => {
    if (!host.isFactoryLive(definition)) {
      throw new StaleAuthorizationError(`renderSlot('${key}') from a disposed Factory`)
    }
    const declared = definition.children?.[key]
    if (declared === undefined) throw new SlotOwnershipError(`slot '${key}' is not declared by this Factory`)
    if (declared.kind === 'chain') throw new SlotOwnershipError(`slot '${key}' is declared 'chain' — use renderSlotChain`)
    return <SlotOutlet slotKey={key} ownerProps={owner} opts={opts} />
  }
  renderer.factoryRenderSlotCache.set(definition, binding)
  return binding
}

function boundFactoryRenderSlotChain(renderer: RendererBindings, definition: StoredFactory): RenderSlotChainBinding {
  const { host } = renderer
  let binding = renderer.factoryRenderSlotChainCache.get(definition)
  if (binding !== undefined) return binding
  binding = (key, owner, opts) => {
    if (!host.isFactoryLive(definition)) {
      throw new StaleAuthorizationError(`renderSlotChain('${key}') from a disposed Factory`)
    }
    const declared = definition.children?.[key]
    if (declared === undefined) throw new SlotOwnershipError(`slot '${key}' is not declared by this Factory`)
    if (declared.kind !== 'chain') {
      throw new SlotOwnershipError(`slot '${key}' is declared '${declared.kind}', not 'chain' — use renderSlot`)
    }
    return <SlotOutlet slotKey={key} ownerProps={owner} opts={opts} />
  }
  renderer.factoryRenderSlotChainCache.set(definition, binding)
  return binding
}

/**
 * Inject results cache: root entries per entry, session entries per
 * (entry x provide bundle). WeakMap keys are entry/info objects (both
 * identity-stable per registration/session scope), so cache lifetime rides
 * the same axes as the values it memoizes.
 */

const EMPTY_INJECTED_PROPS: InjectedProps = {}
const RootRevisionContext = createContext(0)

function runInject(
  renderer: RendererBindings,
  entry: Pick<StoredEntry, 'inject'>,
  info: SessionMaybeProvideInfo | undefined,
  actions: object | undefined,
): InjectedProps {
  const inject = entry.inject
  if (!inject) return EMPTY_INJECTED_PROPS
  // Declaration-derived positional arguments: sessionId for session scope,
  // baked actions when a store is declared.
  const args: unknown[] = []
  if (info !== undefined) args.push(info.sessionId)
  if (actions !== undefined) args.push(actions)
  return bindInjectSources(renderer, (inject as (...args: unknown[]) => InjectedProps)(...args))
}

/** Bind one entry-owned inject face on its existing cache axis. */
function bindInjectSources(renderer: RendererBindings, face: InjectedProps): InjectedProps {
  const sources = face['hooks']
  const keyedSources = face['keyedHooks']
  if (sources === undefined && keyedSources === undefined) return face
  const { hooks: _hooks, keyedHooks: _keyedHooks, ...rest } = face
  const bound: InjectedProps = rest
  for (const [name, source] of Object.entries(
    (sources ?? {}) as Record<string, HostObservable<unknown>>,
  )) {
    const hookName = standardHookPropName(name)
    bound[hookName] = renderer.hooks.observableHook(source)
  }
  for (const [name, source] of Object.entries(
    (keyedSources ?? {}) as Record<string, KeyedStandardSource>,
  )) {
    const hookName = standardHookPropName(name)
    bound[hookName] = renderer.hooks.keyedObservableHook(source)
  }
  return bound
}

const EMPTY_SLOT_INJECT: BoundSlotInject = { props: EMPTY_INJECTED_PROPS }

/** Normalize one dispatcher-owned inject face by its stable object identity. */
function cachedSlotInject(renderer: RendererBindings, face: object | undefined): BoundSlotInject {
  if (face === undefined) return EMPTY_SLOT_INJECT
  let bound = renderer.slotInjectCache.get(face)
  if (bound !== undefined) return bound
  const definitions = (face as InjectedProps)['hooks']
  if (definitions === undefined) {
    bound = { props: face as InjectedProps }
    renderer.slotInjectCache.set(face, bound)
    return bound
  }
  const { hooks: _hooks, ...rest } = face as InjectedProps
  const props: InjectedProps = rest
  let factories: Record<string, SlotHookFactory> | undefined
  for (const [name, definition] of Object.entries(definitions as Record<string, unknown>)) {
    const hookName = `use${name[0]?.toUpperCase() ?? ''}${name.slice(1)}`
    if (typeof definition === 'function') {
      factories ??= {}
      factories[name] = definition as SlotHookFactory
    } else {
      props[hookName] = renderer.hooks.observableHook(definition as HostObservable<unknown>)
    }
  }
  bound = factories === undefined
    ? { props }
    : { props, slotHookFactories: factories }
  renderer.slotInjectCache.set(face, bound)
  return bound
}

/** Bind deferred slot-level factories for one stable renderSlot occurrence. */
function bindSlotHookFactories(
  factories: SlotHookFactories,
  standard: InjectedProps,
  hookContext: unknown,
): InjectedProps {
  const hooks: InjectedProps = {}
  for (const [name, factory] of Object.entries(factories)) {
    const hookName = `use${name[0]?.toUpperCase() ?? ''}${name.slice(1)}`
    hooks[hookName] = factory(standard, hookContext)
  }
  return hooks
}

function cachedRootInject(renderer: RendererBindings, entry: StoredEntry, actions: object | undefined): InjectedProps {
  let props = renderer.rootInjectCache.get(entry)
  if (!props) {
    props = runInject(renderer, entry, undefined, actions)
    renderer.rootInjectCache.set(entry, props)
  }
  return props
}

function cachedSessionInject(
  renderer: RendererBindings, entry: StoredEntry, info: SessionProvideInfo, actions: object | undefined,
): InjectedProps {
  let perInfo = renderer.sessionInjectCache.get(entry)
  if (!perInfo) {
    perInfo = new WeakMap()
    renderer.sessionInjectCache.set(entry, perInfo)
  }
  let props = perInfo.get(info)
  if (!props) {
    props = runInject(renderer, entry, info, actions)
    perInfo.set(info, props)
  }
  return props
}

function cachedSessionMaybeInject(
  renderer: RendererBindings,
  entry: StoredEntry,
  info: SessionMaybeProvideInfo,
  actions: object | undefined,
): InjectedProps {
  let perInfo = renderer.sessionMaybeInjectCache.get(entry)
  if (!perInfo) {
    perInfo = new WeakMap()
    renderer.sessionMaybeInjectCache.set(entry, perInfo)
  }
  let props = perInfo.get(info)
  if (!props) {
    props = runInject(renderer, entry, info, actions)
    perInfo.set(info, props)
  }
  return props
}

/**
 * Locale `t` seat bindings, cached per (face, namespace, revision). The
 * revision is part of the cache key ON PURPOSE: a locale switch mints a NEW
 * function reference per namespace, so `React.memo` components taking `t`
 * re-render through ordinary shallow comparison — freshness rides identity,
 * no extra invalidation channel. Within one revision the reference is stable
 * (memoized children do not churn on unrelated re-renders).
 */
function localeSeat(renderer: RendererBindings, face: LocaleFace, ns: string): Translate {
  let perNs = renderer.localeSeatCache.get(face)
  if (!perNs) {
    perNs = new Map()
    renderer.localeSeatCache.set(face, perNs)
  }
  const revision = face.getSnapshot().revision
  const cached = perNs.get(ns)
  if (cached && cached.revision === revision) return cached.t
  const bound = face.bind(ns)
  // Fresh wrapper per revision: bind() itself may return a stable reference.
  const t: Translate = (key, params) => bound(key, params)
  perNs.set(ns, { revision, t })
  return t
}

const noopSubscribe = (): (() => void) => () => {}
const zeroRevision = (): number => 0

/**
 * Per-face subscribe/getSnapshot closure pair. Cached by face identity: the
 * face is one global source shared by every outlet, and uSES resubscribes
 * whenever the subscribe reference changes — fresh closures per render would
 * churn one unsubscribe/resubscribe pair per outlet per render.
 */
function localeSubscription(renderer: RendererBindings, face: LocaleFace): {
  subscribe: (fn: () => void) => () => void
  getRevision: () => number
} {
  let cached = renderer.localeSubscriptionCache.get(face)
  if (!cached) {
    cached = {
      subscribe: fn => face.subscribe(fn),
      getRevision: () => face.getSnapshot().revision,
    }
    renderer.localeSubscriptionCache.set(face, cached)
  }
  return cached
}

/**
 * Subscribe an outlet to the installed locale face's revision (0 while none
 * is installed — exactly one uSES call either way, keeping hook order
 * stable). Every outlet re-renders on a locale switch; entry bodies then
 * re-derive their `t` seat at the new revision. The face must be installed
 * before the first render that needs it — a face appearing later has no
 * notification channel to already-mounted outlets.
 */
function useLocaleRevision(renderer: RendererBindings, face: LocaleFace | undefined): number {
  const subscription = face !== undefined ? localeSubscription(renderer, face) : undefined
  return useSyncExternalStore(
    subscription?.subscribe ?? noopSubscribe,
    subscription?.getRevision ?? zeroRevision,
  )
}

/**
 * Entry-identity React keys for entry boundaries. An outlet renders one
 * winner per position (single/keyed/list cell head, chain election) through
 * an error boundary; without a key, a boundary that failed on entry A would
 * survive a winner change (re-election, shadowing fallback after an
 * abdication, HMR re-registration) and keep a healthy entry B blacked out.
 * Keying by entry identity remounts the boundary fresh whenever the winner
 * changes (entries are identity-stable per registration, so the key is
 * stable while the same entry stays the winner).
 */
function entryKeyOf(renderer: RendererBindings, entry: StoredEntry): number {
  let key = renderer.entryKeys.get(entry)
  if (key === undefined) {
    key = renderer.nextEntryKey++
    renderer.entryKeys.set(entry, key)
  }
  return key
}

/**
 * Per-entry isolation: one registrant crashing (component render or inject
 * factory) must not take down siblings. Assembly errors (missing providers)
 * rethrow — a miswired shell must fail loud, not degrade into fallbacks.
 * Every catch reports through `onEntryError` (the ledger's supervision
 * seam); for shadowing kinds the report abdicates the entry, the outlet
 * re-renders onto the cell's next survivor, and this boundary's crash face
 * only shows until that re-render lands (permanently once the cell is dry —
 * the outlet then owns the crash face).
 */
class SlotErrorBoundary extends Component<
  { slotKey: string; onEntryError: (error: unknown) => void; children: ReactNode }, { failed: boolean }
> {
  override state = { failed: false }
  static getDerivedStateFromError(error: unknown): { failed: boolean } {
    if (error instanceof SlotAssemblyError) throw error
    return { failed: true }
  }
  override componentDidCatch(error: unknown, info: { componentStack?: string }): void {
    console.error(`slot entry crashed in '${this.props.slotKey}':`, error, info.componentStack ?? '')
    this.props.onEntryError(error)
  }
  override render(): ReactNode {
    if (this.state.failed) return <div data-slot-error={this.props.slotKey} />
    return this.props.children
  }
}

/** Contain one Factory occurrence without retiring the shared definition. */
/* jscpd:ignore-start */
class FactoryErrorBoundary extends Component<
  { name: string; onEntryError: (error: unknown) => void; children: ReactNode }, { failed: boolean }
> {
  override state = { failed: false }
  static getDerivedStateFromError(error: unknown): { failed: boolean } {
    if (error instanceof SlotAssemblyError) throw error
    return { failed: true }
  }
  override componentDidCatch(error: unknown): void {
    console.error(`slot factory occurrence crashed in '${this.props.name}':`, error)
    this.props.onEntryError(error)
  }
  override render(): ReactNode {
    if (this.state.failed) return <div data-factory-error={this.props.name} />
    return this.props.children
  }
}
/* jscpd:ignore-end */

/**
 * Root-scope standard kit: the framework's session/workspace hooks plus one
 * `use<Name>` selector hook per contributed root source (slots.provideRoot).
 * Rebuilt on the host's roster revision; hook identity per source is the
 * observableHook cache, so an unchanged contribution never resubscribes.
 */
function buildRootStandard(renderer: RendererBindings): InjectedProps {
  const { host } = renderer
  const root: InjectedProps = {
    useSessions: renderer.hooks.observableHook(host.sessions.list),
    useWorkspaces: renderer.hooks.observableHook(host.workspaces.list),
  }
  const roster = host.rootSources()
  for (const [name, source] of Object.entries(roster.hooks)) {
    root[standardHookPropName(name)] = renderer.hooks.observableHook(source)
  }
  for (const [name, source] of Object.entries(roster.keyedHooks)) {
    root[standardHookPropName(name)] = renderer.hooks.keyedObservableHook(source)
  }
  Object.assign(root, roster.props)
  return root
}

/** Stable official-props object used by contextual Hook factories. */
function standardProps(
  renderer: RendererBindings,
  scope: SlotScope,
  info: SessionMaybeProvideInfo | undefined,
): InjectedProps {
  const { host } = renderer
  const revision = host.getRootRevision()
  let cache = renderer.standard
  if (cache?.revision !== revision) {
    cache = { revision, root: buildRootStandard(renderer), session: new WeakMap(), sessionMaybe: new WeakMap() }
    renderer.standard = cache
  }
  if (scope === 'root') return cache.root
  if (info === undefined) throw new SlotAssemblyError(`scope '${scope}' rendered without session provide info`)
  const byInfo = scope === 'session' ? cache.session : cache.sessionMaybe
  let standard = byInfo.get(info)
  if (standard !== undefined) return standard
  standard = { ...cache.root }
  for (const [name, source] of Object.entries(info.hooks)) {
    const hookName = `use${name[0]?.toUpperCase() ?? ''}${name.slice(1)}`
    if (scope === 'session-maybe') {
      standard[hookName] = renderer.hooks.maybeObservableHook(source)
    } else {
      if (source === undefined) throw new SlotAssemblyError(`strict session hook '${name}' has no source`)
      standard[hookName] = renderer.hooks.observableHook(source)
    }
  }
  Object.assign(standard, info.props)
  standard['sessionId'] = info.sessionId
  standard['useProjection'] = renderer.hooks.projectionHook(info)
  byInfo.set(info, standard)
  return standard
}

/**
 * Standard-kit synthesis shared by both scope branches: the global
 * useSessions/useWorkspaces hooks, the per-session provide bundle (every
 * `hooks` source becomes a `use<Name>` selector hook — useSession is the
 * runtime's own 'session' contribution, no special case — and `props` spread
 * verbatim), the store pair when declared, the renderSlot binding when
 * children are declared, and the SessionProvider seat when the children
 * declare a session-scope slot. Hosts hand out BARE observable sources
 * (hooks never cross the host contract); every hook is bound HERE, cached
 * per source (observableHook), so spreading a fresh kit object per render
 * never churns child subscriptions.
 */
function standardKit(
  renderer: RendererBindings,
  entry: StoredEntry,
  scope: SlotScope,
  info: SessionMaybeProvideInfo | undefined,
): {
  kit: InjectedProps
  standard: InjectedProps
  actions: object | undefined
} {
  const { host } = renderer
  const standard = standardProps(renderer, scope, info)
  const kit: InjectedProps = { ...standard, renderFactorySlot: boundRenderFactorySlot(renderer, entry) }
  if (entry.locale !== undefined) {
    const face = host.locale
    // Loud assembly failure: locale is immediately-tier infrastructure; a
    // declared namespace with no installed face is a miswired composition.
    if (face === undefined) {
      throw new SlotAssemblyError(
        `entry declares locale namespace '${entry.locale}' but no locale face is installed (locale plugin missing from the composition?)`)
    }
    kit['t'] = localeSeat(renderer, face, entry.locale)
  }
  const store = scope === 'session-maybe' && info?.sessionId === undefined
    ? undefined
    : host.storeOf(entry, info?.sessionId)
  if (store !== undefined) {
    // The instance IS an observable snapshot source (contract getSnapshot/
    // subscribe); the useStore hook binds here, cached per instance.
    kit['useStore'] = renderer.hooks.observableHook(store)
    kit['actions'] = store.actions
  }
  if (entry.children !== undefined) {
    kit['renderSlot'] = boundRenderSlot(renderer, entry)
    // renderSlotChain rides the same declaration source: only entries whose
    // children include a chain-kind slot receive the chain dispatch seat.
    if (Object.values(entry.children).some(spec => spec.kind === 'chain')) {
      kit['renderSlotChain'] = boundRenderSlotChain(renderer, entry)
    }
    // SessionProvider standard seat: entries declaring a session-scope child
    // render the session area, so the framework hands them the self-wired
    // provider (module-level component = stable reference; no value import).
    if (Object.values(entry.children).some(spec => spec.scope !== 'root')) {
      kit['SessionProvider'] = SessionProvider
    }
  }
  return { kit, standard, actions: store?.actions }
}

/**
 * One rendered entry: standard kit + cached entry inject + common slot inject
 * + owner props (owner wins). The shares are erased at this render boundary;
 * the registration and renderSlot seams already proved their contracts.
 */
function ContextualEntry({
  slotKey, Comp, kit, standard, injected, slotInjected, ownerProps, hookContext, hasHookContext,
}: {
  slotKey: string
  Comp: FC<InjectedProps>
  kit: InjectedProps
  standard: InjectedProps
  injected: InjectedProps
  slotInjected: BoundSlotInject & { readonly slotHookFactories: SlotHookFactories }
  ownerProps: object
  hookContext: unknown
  hasHookContext: boolean
}) {
  const contextual = useMemo(
    () => {
      if (!hasHookContext) {
        throw new SlotAssemblyError(`slot '${slotKey}' has contextual injected Hooks but no hookContext`)
      }
      return bindSlotHookFactories(slotInjected.slotHookFactories, standard, hookContext)
    },
    [hasHookContext, hookContext, slotInjected.slotHookFactories, slotKey, standard],
  )
  return <Comp {...kit} {...injected} {...slotInjected.props} {...contextual} {...ownerProps} />
}

function renderEntry(
  slotKey: string,
  Comp: FC<InjectedProps>,
  kit: InjectedProps,
  standard: InjectedProps,
  injected: InjectedProps,
  slotInjected: BoundSlotInject,
  ownerProps: object,
  hookContext: unknown,
  hasHookContext: boolean,
): ReactNode {
  if (slotInjected.slotHookFactories === undefined) {
    return <Comp {...kit} {...injected} {...slotInjected.props} {...ownerProps} />
  }
  return (
    <ContextualEntry
      slotKey={slotKey}
      Comp={Comp}
      kit={kit}
      standard={standard}
      injected={injected}
      slotInjected={slotInjected as BoundSlotInject & { readonly slotHookFactories: SlotHookFactories }}
      ownerProps={ownerProps}
      hookContext={hookContext}
      hasHookContext={hasHookContext}
    />
  )
}

function SessionEntry({ entry, ownerProps, info, slotKey, slotInjected, hookContext, hasHookContext }: {
  entry: StoredEntry
  ownerProps: object
  info: SessionProvideInfo
  slotKey: string
  slotInjected: BoundSlotInject
  hookContext: unknown
  hasHookContext: boolean
}) {
  const renderer = useRenderer()
  const Comp = entry.component as FC<InjectedProps>
  const { kit, standard, actions } = standardKit(renderer, entry, 'session', info)
  const injected = cachedSessionInject(renderer, entry, info, actions)
  return renderEntry(slotKey, Comp, kit, standard, injected, slotInjected, ownerProps, hookContext, hasHookContext)
}

function SessionMaybeEntryBody({ entry, ownerProps, info, slotKey, slotInjected, hookContext, hasHookContext }: {
  entry: StoredEntry
  ownerProps: object
  info: SessionMaybeProvideInfo
  slotKey: string
  slotInjected: BoundSlotInject
  hookContext: unknown
  hasHookContext: boolean
}) {
  const renderer = useRenderer()
  const Comp = entry.component as FC<InjectedProps>
  const { kit, standard, actions } = standardKit(renderer, entry, 'session-maybe', info)
  const injected = cachedSessionMaybeInject(renderer, entry, info, actions)
  return renderEntry(slotKey, Comp, kit, standard, injected, slotInjected, ownerProps, hookContext, hasHookContext)
}

/**
 * Session-maybe identity: adoption — the ONLY behavior (there is no
 * hold-identity-forever mode). An incarnation born session-less ADOPTS the
 * first session that arrives: identity holds across that one transition
 * (undefined → first id), so a blank shell's DOM survives the moment a
 * session appears. From then on the entry behaves exactly like a strict
 * session entry: switching to a DIFFERENT session remounts (component-local
 * state must not leak between sessions), and dropping back to no-session
 * remounts into a fresh blank incarnation, which will adopt again.
 * Component-local per-session state therefore clears by construction; state
 * that must SURVIVE a switch belongs in session-bound sources (machine,
 * store, hooks) — the existing layering rule, now load-bearing.
 */
function SessionMaybeEntry({ entry, ownerProps, slotKey, slotInjected, hookContext, hasHookContext }: {
  entry: StoredEntry
  ownerProps: object
  slotKey: string
  slotInjected: BoundSlotInject
  hookContext: unknown
  hasHookContext: boolean
}) {
  const info = useSessionMaybeProvideInfo()
  const epoch = useMaybeIncarnation(info)
  return (
    <SessionMaybeEntryBody
      key={epoch}
      entry={entry}
      ownerProps={ownerProps}
      info={info}
      slotKey={slotKey}
      slotInjected={slotInjected}
      hookContext={hookContext}
      hasHookContext={hasHookContext}
    />
  )
}

/** Adoption bookkeeping of one session-maybe outlet (see SessionMaybeEntry). */
interface MaybeIncarnation {
  /** Session this incarnation adopted; undefined while born blank and unadopted. */
  readonly adopted: string | undefined
  /** Incarnation counter — the child key; bumps exactly when an incarnation dies. */
  readonly epoch: number
}

const FIRST_INCARNATION: MaybeIncarnation = { adopted: undefined, epoch: 0 }

/**
 * Incarnation counter of one session-maybe render site (see SessionMaybeEntry):
 * adoption keeps the key constant across undefined → first id. Bookkeeping
 * lives in this stable (unkeyed) call via the render-phase setState form
 * (React's sanctioned derived-state pattern: setState during render of the
 * same component re-renders once before children mount, and the guard
 * conditions make it convergent — StrictMode-safe).
 */
function useMaybeIncarnation(info: SessionMaybeProvideInfo): number {
  const [state, setState] = useState<MaybeIncarnation>(FIRST_INCARNATION)
  let { adopted, epoch } = state
  if (info.sessionId !== undefined && adopted === undefined) {
    // Adoption: same epoch — no remount.
    adopted = info.sessionId
    setState({ adopted, epoch })
  } else if (adopted !== undefined && info.sessionId !== undefined && info.sessionId !== adopted) {
    // Post-adoption session switch: next incarnation, born already adopted.
    adopted = info.sessionId
    epoch += 1
    setState({ adopted, epoch })
  } else if (adopted !== undefined && info.sessionId === undefined) {
    // Back to no-session: next incarnation, born blank (adopts anew later).
    adopted = undefined
    epoch += 1
    setState({ adopted, epoch })
  }
  return epoch
}

function RootEntry({ entry, ownerProps, slotKey, slotInjected, hookContext, hasHookContext }: {
  entry: StoredEntry
  ownerProps: object
  slotKey: string
  slotInjected: BoundSlotInject
  hookContext: unknown
  hasHookContext: boolean
}) {
  const renderer = useRenderer()
  const Comp = entry.component as FC<InjectedProps>
  const { kit, standard, actions } = standardKit(renderer, entry, 'root', undefined)
  const injected = cachedRootInject(renderer, entry, actions)
  return renderEntry(slotKey, Comp, kit, standard, injected, slotInjected, ownerProps, hookContext, hasHookContext)
}

interface FactoryOccurrenceValue {
  readonly renderer: RendererBindings
  readonly definition: StoredFactory
  readonly selected: Readonly<Record<string, FC<InjectedProps>>>
  readonly registrationKit: InjectedProps
  readonly caller: FactoryRenderOwner
}

const FactoryOccurrenceContext = createContext<FactoryOccurrenceValue | null>(null)
const FactoryAncestryContext = createContext<ReadonlySet<string>>(new Set())
const EMPTY_FACTORY_SELECTION: Readonly<Record<string, FC<InjectedProps>>> = {}

function useFactorySlotRuntime(name: string, fallback: FC<InjectedProps>): FC<InjectedProps> {
  const occurrence = useContext(FactoryOccurrenceContext)
  if (occurrence === null) throw new SlotAssemblyError('useFactorySlot() called outside a Factory occurrence')
  if (!occurrence.renderer.host.isFactoryLive(occurrence.definition)) {
    throw new StaleAuthorizationError(`useFactorySlot('${name}') from a disposed Factory`)
  }
  const declared = occurrence.definition.slots?.[name]
  if (declared === undefined) {
    throw new SlotOwnershipError(`local slot '${name}' is not declared by factory '${occurrence.definition.name}'`)
  }
  const selected = occurrence.selected[name]
  const Selected = selected ?? fallback
  const usesFallback = selected === undefined
  const { definition, renderer } = occurrence
  const { host } = renderer
  return useMemo(function bindFactoryLocalComponent() {
    return function BoundFactoryLocalComponent(localProps: InjectedProps): ReactNode {
      useContext(RootRevisionContext)
      const current = useContext(FactoryOccurrenceContext)
      const localInfo = useSessionMaybeProvideInfo()
      const localMaybeEpoch = useMaybeIncarnation(localInfo)
      if (!host.isFactoryLive(definition)) {
        throw new StaleAuthorizationError(`local slot '${name}' from a disposed Factory`)
      }
      if (current === null || current.definition !== definition) {
        throw new SlotOwnershipError(`local slot '${name}' rendered outside factory '${definition.name}'`)
      }
      if (declared.scope === 'session' && localInfo.sessionId === undefined) {
        throw new SlotAssemblyError(
          `strict session local slot '${name}' from factory '${definition.name}' rendered without a scope binding`)
      }
      const localOwner = usesFallback ? definition : current.caller
      const localScopeIdentity = declared.scope === 'root'
        ? 'root'
        : declared.scope === 'session'
          ? `session:${(localInfo as SessionProvideInfo).sessionId}`
          : `session-maybe:${localMaybeEpoch}`
      const localStandard = standardProps(renderer, declared.scope, localInfo)
      const localRegistrationKit = {
        ...current.registrationKit,
        renderFactorySlot: boundRenderFactorySlot(renderer, localOwner),
      }
      assertNoPropOverlap(`factory '${definition.name}' local slot '${name}'`, localRegistrationKit, localStandard)
      const provided = { ...localRegistrationKit, ...localStandard }
      assertNoPropOverlap(`factory '${definition.name}' local slot '${name}'`, provided, localProps)
      return (
        <FactoryErrorBoundary
          key={`${definition.name}:${name}:${localScopeIdentity}`}
          name={`${definition.name}:${name}`}
          onEntryError={(error) => { host.reportFactoryError(definition.name, localOwner, error) }}
        >
          {usesFallback
            ? <Selected {...provided} {...localProps} />
            : <div data-slot-factory-children={`${definition.name}:${name}`} style={ANCHOR_STYLE}>
              <Selected {...provided} {...localProps} />
            </div>}
        </FactoryErrorBoundary>
      )
    }
  }, [Selected, declared.scope, definition, host, name, renderer, usesFallback])
}

function assertNoPropOverlap(owner: string, provided: InjectedProps, received: object): void {
  for (const name of Object.keys(received)) {
    if (Object.hasOwn(provided, name)) {
      throw new SlotAssemblyError(`${owner} received duplicate prop '${name}'`)
    }
  }
}

function factoryKit(
  renderer: RendererBindings,
  definition: StoredFactory,
  info: SessionMaybeProvideInfo | undefined,
  occurrence: object,
): { kit: InjectedProps; registrationKit: InjectedProps; actions: object | undefined } {
  const { host } = renderer
  const standard = standardProps(renderer, definition.scope, info)
  const registrationKit: InjectedProps = { renderFactorySlot: boundRenderFactorySlot(renderer, definition) }
  if (definition.locale !== undefined) {
    const face = host.locale
    if (face === undefined) {
      throw new SlotAssemblyError(
        `factory declares locale namespace '${definition.locale}' but no locale face is installed`)
    }
    registrationKit['t'] = localeSeat(renderer, face, definition.locale)
  }
  const store = host.factoryStoreOf(definition, info?.sessionId, occurrence)
  if (store !== undefined) {
    registrationKit['useStore'] = renderer.hooks.observableHook(store)
    registrationKit['actions'] = store.actions
  }
  if (definition.children !== undefined) {
    registrationKit['renderSlot'] = boundFactoryRenderSlot(renderer, definition)
    if (Object.values(definition.children).some(spec => spec.kind === 'chain')) {
      registrationKit['renderSlotChain'] = boundFactoryRenderSlotChain(renderer, definition)
    }
    if (Object.values(definition.children).some(spec => spec.scope !== 'root')) {
      registrationKit['SessionProvider'] = SessionProvider
    }
  }
  return { kit: { ...standard, ...registrationKit }, registrationKit, actions: store?.actions }
}

interface FactoryOccurrenceProps {
  definition: StoredFactory
  inputProps: object
  selected: Readonly<Record<string, FC<InjectedProps>>>
  caller: FactoryRenderOwner
}

function FactoryOccurrence({ definition, inputProps, selected, caller, info, maybeEpoch }: FactoryOccurrenceProps & {
  info: SessionMaybeProvideInfo
  maybeEpoch: number
}) {
  if (definition.scope === 'root') {
    return <FactoryOccurrenceBody definition={definition} inputProps={inputProps} selected={selected} caller={caller} />
  }
  if (definition.scope === 'session') {
    if (info.sessionId === undefined) {
      throw new SlotAssemblyError(`strict session factory '${definition.name}' rendered without a scope binding`)
    }
    return (
      <FactoryOccurrenceBody
        key={info.sessionId}
        definition={definition}
        inputProps={inputProps}
        selected={selected}
        caller={caller}
        info={info}
      />
    )
  }
  return (
    <FactoryOccurrenceBody
      key={maybeEpoch}
      definition={definition}
      inputProps={inputProps}
      selected={selected}
      caller={caller}
      info={info}
    />
  )
}

function FactoryOccurrenceBody({
  definition, inputProps, selected, caller, info,
}: FactoryOccurrenceProps & { info?: SessionMaybeProvideInfo | undefined }) {
  const renderer = useRenderer()
  const { host } = renderer
  const occurrence = useRef<object>({}).current
  const rootRevision = useContext(RootRevisionContext)
  const localeRevision = useLocaleRevision(renderer, host.locale)
  useEffect(
    () => host.retainFactoryOccurrence(definition, occurrence),
    [definition, host, occurrence],
  )
  const { kit, registrationKit, actions } = useMemo(
    () => factoryKit(renderer, definition, info, occurrence),
    [definition, renderer, localeRevision, occurrence, info, rootRevision],
  )
  const injected = useMemo(
    () => runInject(renderer, definition, info, actions),
    [actions, definition, info, renderer],
  )
  assertNoPropOverlap(`factory '${definition.name}' inject`, kit, injected)
  const provided = { ...kit, ...injected, useFactorySlot: useFactorySlotRuntime }
  assertNoPropOverlap(`factory '${definition.name}' occurrence`, provided, inputProps)
  const context = useMemo<FactoryOccurrenceValue>(() => ({
    renderer,
    definition,
    selected,
    registrationKit: { ...registrationKit, ...injected },
    caller,
  }), [caller, definition, renderer, injected, registrationKit, selected])
  const Comp = definition.component as FC<InjectedProps>
  return (
    <FactoryOccurrenceContext.Provider value={context}>
      <div data-slot-factory={definition.name} style={ANCHOR_STYLE}>
        <Comp {...provided} {...inputProps} />
      </div>
    </FactoryOccurrenceContext.Provider>
  )
}

function FactoryOutlet({ name, inputProps, slots: selected = EMPTY_FACTORY_SELECTION, fallback, caller }: {
  name: string
  inputProps: object
  slots?: Readonly<Record<string, FC<InjectedProps>>> | undefined
  fallback?: ReactNode
  caller: FactoryRenderOwner
}) {
  const renderer = useRenderer()
  const { host } = renderer
  const ancestors = useContext(FactoryAncestryContext)
  const info = useSessionMaybeProvideInfo()
  const maybeEpoch = useMaybeIncarnation(info)
  const version = useSyncExternalStore(
    useCallback(listener => host.subscribeFactory(name, listener), [host, name]),
    () => host.getFactoryVersion(name),
  )
  const definition = host.factoryOf(name)
  if (definition === undefined) return <>{fallback ?? null}</>
  if (ancestors.has(name)) throw new SlotOwnershipError(`recursive render of factory '${name}'`)
  for (const localName of Object.keys(selected)) {
    if (definition.slots?.[localName] === undefined) {
      throw new SlotOwnershipError(`local slot '${localName}' is not declared by factory '${name}'`)
    }
  }
  const nextAncestors = new Set(ancestors).add(name)
  const scopeIdentity = definition.scope === 'root'
    ? 'root'
    : definition.scope === 'session'
      ? info.sessionId === undefined
        ? 'session:absent'
        : `session:${info.sessionId}`
      : `session-maybe:${maybeEpoch}`
  return (
    <FactoryErrorBoundary
      key={`${name}:${version}:${scopeIdentity}`}
      name={name}
      onEntryError={(error) => { host.reportFactoryError(name, definition, error) }}
    >
      <FactoryAncestryContext.Provider value={nextAncestors}>
        <FactoryOccurrence
          definition={definition}
          inputProps={inputProps}
          selected={selected}
          caller={caller}
          info={info}
          maybeEpoch={maybeEpoch}
        />
      </FactoryAncestryContext.Provider>
    </FactoryErrorBoundary>
  )
}

function StrictSessionEntry({ slotKey, entry, ownerProps, slotInjected, hookContext, hasHookContext, onEntryError }: {
  slotKey: string
  entry: StoredEntry
  ownerProps: object
  slotInjected: BoundSlotInject
  hookContext: unknown
  hasHookContext: boolean
  onEntryError: (error: unknown) => void
}) {
  const info = useSessionMaybeProvideInfo()
  if (info.sessionId === undefined) return null
  // Per-session remount rides this key; per-entry remount rides the outer
  // element's entry-identity key (the outlet's guarded() call).
  return (
    <SlotErrorBoundary slotKey={slotKey} key={info.sessionId} onEntryError={onEntryError}>
      <SessionEntry
        entry={entry}
        ownerProps={ownerProps}
        info={info as SessionProvideInfo}
        slotKey={slotKey}
        slotInjected={slotInjected}
        hookContext={hookContext}
        hasHookContext={hasHookContext}
      />
    </SlotErrorBoundary>
  )
}

/**
 * Anchor style shared by every outlet wrapper: `display:contents` keeps the
 * wrapper out of layout (grid/flex parents see the slot's own children), so
 * the anchor is purely addressable surface. Module-level constant — a stable
 * reference so the wrapper never diffs its style prop.
 */
const ANCHOR_STYLE = { display: 'contents' } as const

function SlotOutlet({ slotKey, ownerProps, opts }: {
  slotKey: string
  ownerProps: object
  opts?: (RenderOpts & ChainRenderOpts) | undefined
}) {
  const renderer = useRenderer()
  const { host } = renderer
  useContext(RootRevisionContext)
  // Version tick drives entries() re-read; the host batches per microtask.
  useSyncExternalStore(
    useCallback(fn => host.subscribe(slotKey, fn), [host, slotKey]),
    () => host.getVersion(slotKey),
  )
  // Locale revision tick: a locale switch re-renders every outlet, and entry
  // bodies re-derive their `t` seat at the new revision (fresh identity).
  useLocaleRevision(renderer, host.locale)
  const sessionInfo = useSessionMaybeProvideInfo()
  // Anchor contract: every slot render site exposes a stable
  // `[data-slot="<key>"]` wrapper — the addressable seam dynamic styles
  // target — and `display:contents` keeps it layout-neutral. The wrapper
  // rides the outlet, not the dispatch outcome: fallback, crash-face, and
  // undeclared-empty states all render inside it, so the anchor's presence
  // never flickers with registration churn.
  return (
    <div data-slot={slotKey} style={ANCHOR_STYLE}>
      {renderOutletContent(renderer, slotKey, ownerProps, opts, sessionInfo)}
    </div>
  )
}

/** Kind dispatch behind the outlet anchor (single/keyed/list/chain, fallbacks, crash faces). */
function renderOutletContent(
  renderer: RendererBindings,
  slotKey: string,
  ownerProps: object,
  opts: (RenderOpts & ChainRenderOpts) | undefined,
  sessionInfo: SessionMaybeProvideInfo,
): ReactNode {
  const { host } = renderer
  const spec = host.specOf(slotKey)
  // Undeclared (or no-longer-declared) keys render empty: a declaring entry's
  // unload returns the slot to the undeclared state while retained elements
  // may still be mounted — natural empty, not an ownership failure.
  if (!spec) return null
  const strictSessionAbsent = spec.scope === 'session' && sessionInfo.sessionId === undefined
  if (strictSessionAbsent && (spec.kind !== 'chain' || !opts?.overlay)) {
    return <>{opts?.fallback ?? null}</>
  }
  // An absent strict overlay chain follows its ordinary empty-election path,
  // preserving the Fragment/fallback-wrapper shape across session arrival.
  const entries = strictSessionAbsent ? [] : host.entriesOf(slotKey)
  const slotInjected = cachedSlotInject(renderer, spec.inject)

  // The boundary must wrap the Entry ELEMENT, not live inside it: inject
  // factories and kit synthesis run in the Entry body and must land in the
  // per-entry fallback rather than escaping to the tree above.
  const guarded = (entry: StoredEntry, key?: string | number, owner: object = ownerProps) => {
    const hasHookContext = opts !== undefined && Object.hasOwn(opts, 'hookContext')
    const hookContext = opts?.hookContext
    // Shadowing kinds abdicate on crash (the cell falls to its next
    // survivor); chain reports without abdicating — election alternatives
    // resolve at select time, and retiring a crashed elected entry would
    // change the static crash face.
    const onEntryError = (error: unknown) => {
      host.reportEntryError(slotKey, entry, error, { abdicate: spec.kind !== 'chain' })
    }
    return spec.scope === 'session'
      ? (
        <StrictSessionEntry
          slotKey={slotKey}
          entry={entry}
          ownerProps={owner}
          slotInjected={slotInjected}
          hookContext={hookContext}
          hasHookContext={hasHookContext}
          onEntryError={onEntryError}
          key={key}
        />
      )
      : (
        <SlotErrorBoundary slotKey={slotKey} key={key} onEntryError={onEntryError}>
          {spec.scope === 'session-maybe'
            ? (
              <SessionMaybeEntry
                entry={entry}
                ownerProps={owner}
                slotKey={slotKey}
                slotInjected={slotInjected}
                hookContext={hookContext}
                hasHookContext={hasHookContext}
              />
            )
            : (
              <RootEntry
                entry={entry}
                ownerProps={owner}
                slotKey={slotKey}
                slotInjected={slotInjected}
                hookContext={hookContext}
                hasHookContext={hasHookContext}
              />
            )}
        </SlotErrorBoundary>
      )
  }
  // A cell whose every registration abdicated keeps the crash face: the
  // shadowing collapse ran out of survivors, which is a failure state, not
  // the owner's natural-empty fallback.
  const deadCell = () => <div data-slot-error={slotKey} />

  if (spec.kind === 'single') {
    const entry = host.entriesOfSlot(slotKey)[0]
    if (!entry) return entries.length > 0 ? deadCell() : <>{opts?.fallback ?? null}</>
    return guarded(entry, entryKeyOf(renderer, entry))
  }
  if (spec.kind === 'keyed') {
    const entry = host.entriesOfSlot(slotKey).find(e => e.options.key === opts?.entryKey)
    if (!entry) {
      const occupied = entries.some(e => e.options.key === opts?.entryKey)
      return occupied ? deadCell() : <>{opts?.fallback ?? null}</>
    }
    return guarded(entry, entryKeyOf(renderer, entry))
  }
  if (spec.kind === 'chain') {
    // Entries arrive priority-sorted from the ledger (the core orders at
    // register, ties keep registration sequence). Selectors are pure
    // functions of the owner props (register-face contract), so the routing
    // pass runs per render with zero mount side effects: the first non-null
    // election renders, decliners never mount.
    let elected: ReactNode = null
    for (const entry of entries) {
      let matched: unknown
      try {
        // Chain entries always carry select (SlotCore register validation).
        matched = (entry.select as (owner: object) => unknown)(ownerProps)
      } catch (error) {
        // A throwing selector is a registrant contract breach (select MUST be
        // pure and total), but it runs before the entry's SlotErrorBoundary
        // exists — uncontained it would black out the whole owner region. So
        // it degrades to a decline: the chain and the fallback stay intact,
        // and the breach is reported like a crashed entry.
        console.error(
          `chain selector crashed in '${slotKey}' (${entry.registrant ?? 'unknown registrant'}), treating as declined:`,
          error)
        continue
      }
      if (matched !== null) {
        elected = guarded(entry, entryKeyOf(renderer, entry), { ...ownerProps, matched })
        break
      }
    }
    if (opts?.overlay) {
      // Overlay chain (ChainRenderOpts.overlay): the fallback stays mounted
      // through elections — hidden via inline display:none (decisive over any
      // author CSS), shown via display:contents so the wrapper never affects
      // the owner's layout. The wrapper's tree position is constant, so React
      // reconciles instead of remounting and fallback state survives takeover.
      return (
        <>
          <div
            data-chain-overlay-fallback={slotKey}
            style={{ display: elected === null ? 'contents' : 'none' }}
          >
            {opts.fallback ?? null}
          </div>
          {elected}
        </>
      )
    }
    return elected ?? <>{opts?.fallback ?? null}</>
  }
  // list: one row per id cell — the cell's shadowing winner, or the crash
  // face once every entry of the cell abdicated (a dry cell must not
  // silently drop its row). Row sequence: registration order refined by
  // explicit order, optional id filter, as before shadowing existed.
  const winners = host.entriesOfSlot(slotKey)
  const rows: { entry: StoredEntry | undefined; id: string | undefined; order: number }[] = winners.map(entry => ({
    entry,
    id: entry.options.id,
    order: entry.options.order ?? 0,
  }))
  const rowIds = new Set(rows.map(row => row.id))
  for (const entry of entries) {
    if (rowIds.has(entry.options.id)) continue
    rowIds.add(entry.options.id)
    // Dry cells anchor their row at the cell head's declared order.
    rows.push({ entry: undefined, id: entry.options.id, order: entry.options.order ?? 0 })
  }
  let list = [...rows].sort((a, b) => a.order - b.order)
  if (opts?.only !== undefined) list = list.filter(item => item.id === opts.only)
  if (list.length === 0) return <>{opts?.fallback ?? null}</>
  // Winner rows key by entry identity (see entryKeyOf); dry-cell rows key by
  // id — the disjoint prefixes keep the two namespaces from colliding.
  return (
    <>
      {list.map((item, i) => item.entry !== undefined
        ? <div data-slot-item="" style={ANCHOR_STYLE} key={`e${entryKeyOf(renderer, item.entry)}`}>{guarded(item.entry)}</div>
        : <div data-slot-error={slotKey} key={`x${item.id ?? i}`} />)}
    </>
  )
}

/** Root outlet: the shell's single ctx-level render entry — an unregistered 'root' is a boot-order failure, never a silent blank. */
function RootOutlet({ ownerProps }: { ownerProps: object }) {
  const renderer = useRenderer()
  const { host } = renderer
  useSyncExternalStore(
    useCallback(fn => host.subscribe('root', fn), [host]),
    () => host.getVersion('root'),
  )
  // Root-contribution roster: a provideRoot install/dispose must reach entries
  // rendered under every scope, so the tick re-renders the outlet and the next
  // standardProps() call rebuilds the kits.
  const rootRevision = useSyncExternalStore(
    useCallback(fn => host.subscribeRootRevision(fn), [host]),
    () => host.getRootRevision(),
  )
  useLocaleRevision(renderer, host.locale)
  const entry = host.entriesOfSlot('root')[0]
  if (!entry) {
    // Registrations exist but every one abdicated: the shadowing collapse ran
    // dry, so the crash face replaces the tree (registered-but-broken is a
    // crash, not the boot-order assembly failure below).
    if (host.entriesOf('root').length > 0) return <div data-slot-error="root" />
    throw new SlotAssemblyError("renderSlot('root') before any 'root' registration (boot order)")
  }
  // Same anchor contract as SlotOutlet: 'root' is a slot like any other, and
  // display:contents keeps the wrapper out of the shell's layout.
  return (
    <RootRevisionContext.Provider value={rootRevision}>
      <div data-slot="root" style={ANCHOR_STYLE}>
        <SlotErrorBoundary
          slotKey="root"
          key={entryKeyOf(renderer, entry)}
          onEntryError={(error) => { host.reportEntryError('root', entry, error, { abdicate: true }) }}
        >
          <RootEntry
            entry={entry}
            ownerProps={ownerProps}
            slotKey="root"
            slotInjected={EMPTY_SLOT_INJECT}
            hookContext={undefined}
            hasHookContext={false}
          />
        </SlotErrorBoundary>
      </div>
    </RootRevisionContext.Provider>
  )
}

/**
 * Build the renderer the shell installs into the runtime SlotRegistry
 * (ctx.slots.install(createSlotRenderer()) at boot; the service owns the
 * install/renderSlot contract and the double-install/not-installed throws).
 * @returns the renderer.
 */
export function createSlotRenderer(): SlotRenderer {
  const hosts = new WeakMap<SlotRendererHost, RendererBindings>()
  return {
    renderRoot(host, ownerProps) {
      let bindings = hosts.get(host)
      if (bindings === undefined) {
        bindings = new RendererBindings(host)
        hosts.set(host, bindings)
      }
      return (
        <HostContext.Provider value={bindings}>
          <SessionMaybeProvider>
            <RootOutlet ownerProps={ownerProps} />
          </SessionMaybeProvider>
        </HostContext.Provider>
      )
    },
  }
}
