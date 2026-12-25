/** Observable source for the live Slot declaration tree. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { HostObservable, LiveCompositionNode } from '@deepseek-ai/dsh-client-ui-slots'

/**
 * Build the live Slot declaration source.
 * @param ctx - Client context that owns the slot service and event lifetime.
 * @returns A stable observable over the live declaration tree.
 */
export function createSlotTreeSource(ctx: Context): HostObservable<readonly LiveCompositionNode[]> {
  let snapshot = ctx.slots.snapshot()
  let dirty = false
  let state: 'idle' | 'scheduled' | 'disposed' = 'idle'
  const listeners = new Set<() => void>()
  const refresh = (): readonly LiveCompositionNode[] => {
    if (dirty) {
      snapshot = ctx.slots.snapshot()
      dirty = false
    }
    return snapshot
  }
  const schedule = (): void => {
    if (state === 'disposed') return
    dirty = true
    if (state !== 'idle') return
    state = 'scheduled'
    queueMicrotask(() => {
      if (state === 'disposed') return
      state = 'idle'
      refresh()
      for (const listener of [...listeners]) listener()
    })
  }
  ctx.effect(() => {
    const unsubscribe = ctx.on('slots/changed', schedule)
    return () => {
      state = 'disposed'
      unsubscribe()
      listeners.clear()
    }
  }, 'slot-inspector: tree source')
  return {
    getSnapshot: refresh,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
