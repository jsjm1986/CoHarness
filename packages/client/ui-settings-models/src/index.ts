/** Optional model administration for the independently authenticated rescue profile. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import { createRescueAccess, RESCUE_PATH } from './rescue-access.ts'

/** Deployment-specific model administration. */
export interface Config {
  /** Allow signed-in HTTPS rescue browsers to manage the custom rescue providers on this node. */
  rescueModels?: boolean
}

/** Enable only in the standalone rescue overlay. */
export const Config: z<Config> = z.object({ rescueModels: z.boolean().default(false) })

/**
 * Mount the dedicated key editor behind the Host's browser authentication.
 * @param ctx - Web profile context.
 * @param config - Explicit rescue opt-in, absent on ordinary Web deployments.
 */
export function apply(ctx: Context, config?: Config): void {
  if (!config?.rescueModels) return
  ctx.inject(['connection', 'credentials', 'settings', 'webServer', 'llm'], (scope) => {
    const access = createRescueAccess(scope.credentials, scope.settings, scope.llm)
    scope.effect(() => {
      const remove = scope.connection.http.handlePrefix(RESCUE_PATH, access.handle, { authority: 'trusted-host' })
      return async () => {
        await remove()
        await access.dispose()
      }
    }, 'rescue: model credential access')
    scope.on('webserver/index-inject', (table) => {
      table.push({ kind: 'global', name: '__DSH_RESCUE_MODELS__', value: true })
    })
  })
}
