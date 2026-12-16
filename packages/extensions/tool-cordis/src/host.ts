/** Host-plane registration of the first-party Cordis inspect providers. */
import type { Context } from '@deepseek-ai/cordis'
import { hostInspectProviders } from '@deepseek-ai/dsh-cordis-host-runner'

export const name = 'cordis-inspect-providers'
/** Required services: the Host inspect registry and the Tool registry the `Tool` provider reads. */
export const inject = ['cordisInspect', 'tools']

/**
 * Support earlier profiles that still mount this row. The Host runner already
 * supplies the providers. A separately mounted registry still needs this row.
 * @param ctx Host composition context.
 */
export function apply(ctx: Context): void {
  if (ctx.get('dynamicCordisRunner') !== undefined) return
  for (const provider of hostInspectProviders(ctx)) {
    ctx.effect(() => ctx.cordisInspect.register(provider), `cordis-inspect-providers: ${provider.manifest.id}`)
  }
}
