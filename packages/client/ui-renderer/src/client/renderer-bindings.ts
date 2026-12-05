/** Identity-stable bindings shared by outlets of one installed renderer and host. */
import type { ReactNode } from 'react'
import type {
  ChainRenderOpts, HostObservable, KeyedStandardSource, LocaleFace, MaybeSnapshotSelectorHook, RenderFactorySlot,
  RenderOpts, SessionMaybeProvideInfo, SessionProvideInfo, SlotRendererHost, SnapshotSelectorHook, StoredEntry,
  StoredFactory, Translate,
} from '@deepseek-ai/dsh-client-ui-slots'
import { bindSnapshotSelector } from './bind.ts'

/** Renderer props after resolving a registration and its declared scope. */
export type InjectedProps = Record<string, unknown>

/** Builds a selector hook for a dispatcher-owned occurrence. */
export type SlotHookFactory = (standard: InjectedProps, hookContext: unknown) => unknown
/** Hook factories indexed by their declared name. */
export type SlotHookFactories = Readonly<Record<string, SlotHookFactory>>

/** Dispatcher props and Hook factories that still need the occurrence context. */
export interface BoundSlotInject {
  readonly props: InjectedProps
  readonly slotHookFactories?: SlotHookFactories | undefined
}

/** Authorized child-slot renderer captured by its declaring registration. */
export type RenderSlotBinding = (key: string, owner: object, opts?: RenderOpts) => ReactNode

/** Authorized elected-chain renderer captured by its declaring registration. */
export type RenderSlotChainBinding = (key: string, owner: object, opts?: ChainRenderOpts) => ReactNode

/** Registration that supplies a Factory occurrence or its local component. */
export type FactoryRenderOwner = StoredEntry | StoredFactory

interface StandardPropsCache {
  readonly revision: number
  readonly root: InjectedProps
  readonly session: WeakMap<SessionMaybeProvideInfo, InjectedProps>
  readonly sessionMaybe: WeakMap<SessionMaybeProvideInfo, InjectedProps>
}

/** Erased open-key selector Hook synthesized from one keyed source family. */
export type KeyedSnapshotHook = (
  key: string,
  selector?: (value: unknown) => unknown,
  equal?: (left: unknown, right: unknown) => boolean,
) => unknown

const absentSource: HostObservable<undefined> = {
  getSnapshot: () => undefined,
  subscribe: () => () => {},
}

/** Allocate stable selector hooks for one renderer's fixed, keyed and Session sources.
 * @returns hook binders sharing this renderer's source identities.
 */
function createObservableBindings() {
  const hookCache = new WeakMap<object, unknown>()
  const keyedHookCache = new WeakMap<KeyedStandardSource, KeyedSnapshotHook>()
  const projectionHookCache = new WeakMap<SessionMaybeProvideInfo, KeyedSnapshotHook>()

  function observableHook<T>(source: HostObservable<T>): SnapshotSelectorHook<T> {
    let hook = hookCache.get(source)
    if (hook === undefined) {
      hook = bindSnapshotSelector(source)
      hookCache.set(source, hook)
    }
    return hook as SnapshotSelectorHook<T>
  }

  function keyedObservableHook(source: KeyedStandardSource): KeyedSnapshotHook {
    let hook = keyedHookCache.get(source)
    if (hook === undefined) {
      hook = (key, selector, equal) => {
        const useValue = observableHook(source(key) ?? absentSource)
        return useValue(selector ?? (value => value), equal)
      }
      keyedHookCache.set(source, hook)
    }
    return hook
  }

  function maybeObservableHook<T>(source: HostObservable<T> | undefined): MaybeSnapshotSelectorHook<T> {
    if (source !== undefined) return observableHook(source)
    return useAbsentSnapshot
  }

  function useAbsentSnapshot<S>(_selector: (snapshot: never) => S, _equal?: (a: S, b: S) => boolean): S | undefined {
    // The uSES subscription must still run (hook-order stability); the absent
    // source always snapshots undefined, returned explicitly.
    observableHook(absentSource)(() => undefined)
    return undefined
  }

  function projectionHook(info: SessionMaybeProvideInfo): KeyedSnapshotHook {
    let hook = projectionHookCache.get(info)
    if (hook === undefined) {
      hook = (key, selector, eq) => {
        // The no-session (faceless) branch binds the shared absent source so
        // the caller's selector still runs over `undefined` (absence flows
        // through the selector) and the uSES call count stays constant.
        const useValue = observableHook(info.projections?.faceOf(key) ?? absentSource)
        // Whole values are finished wire payloads (reference changes only when
        // a frame or baseline lands), so the identity selector needs no
        // equality function.
        return useValue(selector ?? (value => value), eq)
      }
      projectionHookCache.set(info, hook)
    }
    return hook
  }

  return { observableHook, keyedObservableHook, maybeObservableHook, projectionHook }
}

/** Bind one independently mounted keyed source family.
 * @param source - source resolver for the consumer.
 * @returns its selector Hook, stable across calls with different keys.
 */
export function keyedObservableHook(source: KeyedStandardSource): KeyedSnapshotHook {
  return createObservableBindings().keyedObservableHook(source)
}

/** Registrations, sources, localization and React keys belong to one renderer-host pair. */
export class RendererBindings {
  /** Selector hooks shared by entries and Factory occurrences for this Host. */
  readonly hooks = createObservableBindings()
  /** Root standard props and Session variants synthesized at one root contribution revision. */
  standard?: StandardPropsCache
  /** Next unused React key for a registration within this renderer tree. */
  nextEntryKey = 0

  /** Child outlet renderers authorized by an entry’s current declaration. */
  readonly renderSlotCache = new WeakMap<StoredEntry, RenderSlotBinding>()
  /** Chain outlet renderers authorized by an entry’s current declaration. */
  readonly renderSlotChainCache = new WeakMap<StoredEntry, RenderSlotChainBinding>()
  /** Named Factory renderers carrying the caller’s entry or Factory identity. */
  readonly factoryRenderCache = new WeakMap<FactoryRenderOwner, RenderFactorySlot>()
  /** Ordinary child outlet renderers authorized by a Factory definition. */
  readonly factoryRenderSlotCache = new WeakMap<StoredFactory, RenderSlotBinding>()
  /** Chain outlet renderers authorized by a Factory definition. */
  readonly factoryRenderSlotChainCache = new WeakMap<StoredFactory, RenderSlotChainBinding>()
  /** Root entry injection results for the lifetime of a registration. */
  readonly rootInjectCache = new WeakMap<StoredEntry, InjectedProps>()
  /** Strict Session injection results for each registration and retained Session bundle. */
  readonly sessionInjectCache = new WeakMap<StoredEntry, WeakMap<SessionProvideInfo, InjectedProps>>()
  /** Optional Session injection results, including each registration’s unselected bundle. */
  readonly sessionMaybeInjectCache = new WeakMap<StoredEntry, WeakMap<SessionMaybeProvideInfo, InjectedProps>>()
  /** Bound props for a dispatcher-owned inject object shared across its occurrences. */
  readonly slotInjectCache = new WeakMap<object, BoundSlotInject>()
  /** Translations bound to a namespace for the current revision of a locale provider. */
  readonly localeSeatCache = new WeakMap<LocaleFace, Map<string, { revision: number; t: Translate }>>()
  /** Stable React subscription and snapshot callbacks for each locale provider. */
  readonly localeSubscriptionCache = new WeakMap<LocaleFace, {
    subscribe: (fn: () => void) => () => void
    getRevision: () => number
  }>()
  /** React keys that remount an entry’s error boundary when its elected registration changes. */
  readonly entryKeys = new WeakMap<StoredEntry, number>()

  /** @param host - registry served by this renderer tree. */
  constructor(readonly host: SlotRendererHost) {}
}
