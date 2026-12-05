/** A Connection transport remains available while retired consumers finish their cleanup. */
import { Context } from '@deepseek-ai/cordis'

/**
 * Track consumers that leave the registry before the service provider withdraws.
 * @param ctx - owner of the Connection service and its transport.
 * @returns disposer that drains these consumers before releasing the transport.
 */
export function retainConnectionConsumers(ctx: Context): () => Promise<void> {
  const pending = new Set<Promise<unknown>>()
  return ctx.effect(function* () {
    yield ctx.on('internal/plugin', (fiber) => {
      if (fiber.uid !== null || fiber === ctx.fiber || !('connection' in fiber.inject)
        || fiber.ctx[Context.isolate].connection !== ctx[Context.isolate].connection) return
      // The removal event runs before Cordis installs the fiber's disposal promise.
      const drain = Promise.resolve().then(() => fiber.await())
      pending.add(drain)
      const release = (): void => { pending.delete(drain) }
      void drain.then(release, release)
    })
    yield async () => {
      while (pending.size > 0) await Promise.allSettled([...pending])
    }
  }, 'connection: retiring consumers')
}
