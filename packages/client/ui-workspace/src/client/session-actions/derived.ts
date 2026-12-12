/** Derived observable sources for the row actions' injected hooks. */
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'

/**
 * Project one observable into another, recomputing only when the source
 * snapshot changes identity, so consumers that select from the projection
 * (a Set lookup per row) never rebuild it per read.
 * @param source - the observable to project.
 * @param project - pure projection of one source snapshot.
 * @returns the projected observable, subscribing through the source.
 */
export function derive<S, T>(source: HostObservable<S>, project: (snapshot: S) => T): HostObservable<T> {
  let cached: { snapshot: S; value: T } | undefined
  return {
    getSnapshot: () => {
      const snapshot = source.getSnapshot()
      if (cached === undefined || !Object.is(snapshot, cached.snapshot)) {
        cached = { snapshot, value: project(snapshot) }
      }
      return cached.value
    },
    subscribe: listener => source.subscribe(listener),
  }
}

/**
 * Project two observables into one, recomputing only when either source
 * snapshot changes identity — the same projection contract as {@link derive}
 * over a pair.
 * @param first - first observable.
 * @param second - second observable.
 * @param project - pure projection of both snapshots.
 * @returns the projected observable, subscribing through both sources.
 */
export function derivePair<A, B, T>(
  first: HostObservable<A>,
  second: HostObservable<B>,
  project: (firstSnapshot: A, secondSnapshot: B) => T,
): HostObservable<T> {
  let cached: { first: A; second: B; value: T } | undefined
  return {
    getSnapshot: () => {
      const firstSnapshot = first.getSnapshot()
      const secondSnapshot = second.getSnapshot()
      if (cached === undefined || !Object.is(firstSnapshot, cached.first) || !Object.is(secondSnapshot, cached.second)) {
        cached = { first: firstSnapshot, second: secondSnapshot, value: project(firstSnapshot, secondSnapshot) }
      }
      return cached.value
    },
    subscribe: (listener) => {
      const offFirst = first.subscribe(listener)
      const offSecond = second.subscribe(listener)
      return () => { offFirst(); offSecond() }
    },
  }
}
