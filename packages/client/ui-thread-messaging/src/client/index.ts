import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { parseClientSessionKey, type ClientContext, type SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { MessagingSettings, type MessagingSettingsInjected } from './MessagingSettings.tsx'
import { createActivityLookup, ThreadDetail, ThreadRow } from './ThreadActivity.tsx'
import { en, zh, type MessagingKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Account collaboration permissions. */
    threadMessaging: MessagingKey
  }
}

type Request = ClientRemote['threadMessages']['request']
/** Host-confirmed choices for this environment. */
export type MessageReply = Extract<Awaited<ReturnType<Request>>, { ok: true }>['value']

const NS = 'threadMessaging'

/** Services used by the account settings section. */
export const inject = ['slots', 'locale', 'remote', 'remote.threadMessages']

/**
 * Resolve missing partner names on demand and read the policy when the user opens settings.
 * @param ctx - browser plugin context for this account.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-thread-messaging: dictionaries')
  const t = ctx.locale.bind(NS)

  const lookup = createActivityLookup()
  // The pane, compact badge and hover card can mount together. Share only the pending read.
  const pending = new Map<string, Promise<string | undefined>>()
  function resolveTitle(id: SessionId, peer: string) {
    const key = JSON.stringify([id, peer])
    const current = pending.get(key)
    if (current) return current
    const sessionId = parseClientSessionKey(id)?.sessionId ?? id
    const result = request({ action: 'peerTitle', sessionId, peer })
      .then(value => value.peerTitle, () => undefined)
      .finally(() => pending.delete(key))
    pending.set(key, result)
    return result
  }
  ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
    name: 'sidebar.session.row.trailing', id: 'thread-activity', order: -15,
    locale: NS, inject: () => ({ lookup }),
  }, ThreadRow))
  ctx.slots.inject('sidebar.session.row.hover', () => ctx.slots.register({
    name: 'sidebar.session.row.hover', id: 'thread-activity-hover', order: -15,
    locale: NS, inject: () => ({ lookup, resolveTitle, placement: 'hover' as const }),
  }, ThreadDetail))
  ctx.slots.inject('conversation.session.header.titleMeta', () => ctx.slots.register({
    name: 'conversation.session.header.titleMeta', id: 'thread-activity-header', order: -30,
    locale: NS, inject: () => ({ lookup, resolveTitle, placement: 'header' as const }),
  }, ThreadDetail))
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'thread-activity-compact', order: -10,
    locale: NS, inject: () => ({ lookup, resolveTitle, placement: 'compact' as const }),
  }, ThreadDetail))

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
      read: () => request({ action: 'settings' }),
      save: request,
    }),
  }, MessagingSettings))
}
