/** Inject two terminal-close failures into the persistent PowerShell replay. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-terminal'

export const inject = ['terminals']

/** Install the transient close fault on this example's terminal service.
 * @param ctx - ACP example context with the real terminal service.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => {
    const terminals = ctx.terminals
    const original = Object.getOwnPropertyDescriptor(terminals, 'kill')
    const close = terminals.kill.bind(terminals)
    let failures = 2
    terminals.kill = async (...args) => {
      if (failures > 0) {
        failures--
        throw new Error('Terminal backend could not confirm shell close')
      }
      return close(...args)
    }
    return () => {
      if (original === undefined) Reflect.deleteProperty(terminals, 'kill')
      else Object.defineProperty(terminals, 'kill', original)
    }
  }, 'PowerShell terminal close fault')
}
