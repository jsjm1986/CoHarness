import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/session-controller'
import { initializeSide } from './fork.ts'
import { registerSidechatPrompt } from './policy.ts'
import { sideProjection } from './projection.ts'

export const name = 'sidechat'
export const inject = ['sessionProjections', 'systemPrompt']

/**
 * Supply the optional, pre-publication side conversation initializer.
 * @param ctx - plugin lifetime owning the projection and prompt contribution.
 */
export function apply(ctx: Context): void {
  ctx.sessionProjections.register(sideProjection)
  registerSidechatPrompt(ctx)
  ctx.on('session/fork-setup', () => {
    return (agent) => {
      if (ctx.fiber.uid === null) throw new Error('Side conversations were disabled during setup.')
      initializeSide(agent)
    }
  })
}
