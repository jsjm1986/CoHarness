/** The independent maintenance profile owns local sign-in and the optional online address. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import { mountRescueLogin } from './rescue-login.ts'

/** Browser entry and optional online administration origin for a node-owned Host. */
export interface Config {
  /** Enable the local rescue sign-in on an independent maintenance Host. */
  independentSteward?: boolean
  /** Optional credential-free HTTPS origin for online administration in the independent profile. */
  managementUrl?: string
}

/** Ordinary Web profiles publish no maintenance entry. */
export const Config: z<Config> = z.object({
  independentSteward: z.boolean().default(false),
  managementUrl: z.string(),
})

/** Web services whose availability determines when this entry can activate. */
export const inject = ['webServer', 'connection']

/**
 * Make the browser aware of the independent profile without contacting a Gateway.
 * @param ctx - Web profile context.
 * @param config - optional operator-supplied Gateway address.
 * @returns Resolves immediately for ordinary Web or after the local sign-in routes are mounted.
 * @throws If the management URL is invalid or local sign-in cannot be initialized.
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  if (config.managementUrl !== undefined) {
    const url = new URL(config.managementUrl)
    if (!config.independentSteward || url.protocol !== 'https:' || url.href !== url.origin + '/') {
      throw new Error('Independent maintenance requires a credential-free HTTPS management root')
    }
  }
  if (!config.independentSteward) return
  await mountRescueLogin(ctx, config.managementUrl)
  ctx.on('webserver/index-inject', (table) => {
    table.push({ kind: 'global', name: '__DSH_INDEPENDENT_STEWARD__', value: { managementUrl: config.managementUrl } })
  })
}
