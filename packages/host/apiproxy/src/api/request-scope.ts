/**
 * Server-only request scope for the admitted Connection's interaction mode.
 * The Connection carrier binds the scope inside its `connection/request`
 * waterfall (the same propagation point Gateway Runtime uses for request
 * principals); API handlers read it synchronously. Unbound dispatch —
 * in-process callers and internal work — reports `'answer'`, the historical
 * full-participation behavior.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { Context } from '@deepseek-ai/cordis'
import type { ConnectionInteractions } from './interactions.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Interaction mode propagated only within this Host's asynchronous dispatches. */
    requestInteractionScope: AsyncLocalStorage<ConnectionInteractions>
  }
}

/**
 * Bind one request's interaction mode for the duration of its dispatch.
 * @param ctx - Connection context sharing the target Host's root.
 * @param scope - the admitted connection's interaction mode.
 * @param next - the downstream dispatch.
 * @returns the next callback's completion.
 */
export function bindRequestInteractions<T>(
  ctx: Context,
  scope: ConnectionInteractions,
  next: () => Promise<T>,
): Promise<T> {
  const root = ctx[Context.root]
  const existing = root.get('requestInteractionScope')
  if (existing !== undefined) return existing.run(scope, next)
  const storage = new AsyncLocalStorage<ConnectionInteractions>()
  root.effect(function* () {
    yield root.provide('requestInteractionScope', storage)
    yield () => { storage.disable() }
  }, 'Host request interaction mode')
  return storage.run(scope, next)
}

/**
 * Read the interaction mode bound to this Host's current request.
 * @param ctx - context of the local API handler.
 * @returns the bound mode, or `'answer'` outside this Host's request.
 */
export function requestInteractions(ctx: Context): ConnectionInteractions {
  return ctx[Context.root].get('requestInteractionScope')?.getStore() ?? 'answer'
}
