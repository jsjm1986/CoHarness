/** The unlisted application must fail before any native process can start. */
import * as provider from '@deepseek-ai/dsh-experimental-cua-window'

export const name = 'window-provider-fixture'
export const inject = ['computerUse', 'tools', 'systemPrompt', 'subprocess']

export async function apply(ctx) {
  await ctx.plugin(provider, {
    enabled: true,
    helperPath: process.execPath,
    helperSha256: '0'.repeat(64),
    applications: [{ alias: 'allowed', selector: 'Test', identity: 'a'.repeat(64) }],
  })
}
