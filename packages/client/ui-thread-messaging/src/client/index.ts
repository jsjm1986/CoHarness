import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { MessagingSettings, type MessagingSettingsInjected } from './MessagingSettings.tsx'
import { en, zh, type MessagingKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Account collaboration permissions. */
    threadMessaging: MessagingKey
  }
}

type Request = ClientRemote['threadMessages']['request']
/** Host-confirmed account switches. */
export type MessageReply = Extract<Awaited<ReturnType<Request>>, { ok: true }>['value']

const NS = 'threadMessaging'

/** Services used by the account settings section. */
export const inject = ['slots', 'locale', 'remote', 'remote.threadMessages']

/**
 * Read the account policy only when the user opens the settings section.
 * @param ctx - browser plugin context for this account.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-thread-messaging: dictionaries')
  const t = ctx.locale.bind(NS)

  async function request(input: Parameters<Request>[0]): Promise<MessageReply> {
    const result = await ctx.remote.threadMessages.request(input)
    if (!result.ok) throw result.error
    return result.value
  }

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'thread-messaging',
    order: 22,
    label: () => t('nav'),
    locale: NS,
    inject: (): MessagingSettingsInjected => ({
      read: async () => (await request({ action: 'settings' })).settings,
      save: async (field, value) => (await request({ action: 'configure', field, value })).settings,
    }),
  }, MessagingSettings))
}
