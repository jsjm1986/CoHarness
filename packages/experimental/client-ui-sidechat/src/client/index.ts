import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-commands/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-subagent/client'
import { IconQueueOutline14 } from '@deepseek-ai/dsh-client-ui-primitives'
import { createSidechat } from './control.ts'
import { NS, zh, en } from './locales.ts'
import { SidePanel, QuoteSideReply } from './Panel.tsx'

/** Side conversations reuse the Session controller and the right sidebar's authorized Session view. */
export const inject = ['sessions', 'slots', 'locale', 'shortcuts', 'commandUi', 'uiWorkspace', 'sessionPanelActivities', 'conversation']

/**
 * Mount the header, command, shortcut and activity section together.
 * @param ctx - optional browser plugin lifetime.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'sidechat: labels')
  const t = ctx.locale.bind(NS)
  const control = createSidechat(ctx)
  ctx.effect(() => ctx.commandUi.register({
    name: 'side', label: () => t('command'), description: () => t('description'), icon: IconQueueOutline14,
    available: () => true,
    ui: { kind: 'action', run: (session) => { void control.fork(session.sessionId) } },
  }), 'sidechat: /side command')
  ctx.effect(() => ctx.sessionPanelActivities.register({
    id: 'sidechat', title: () => t('title'), observe: control.observe,
  }), 'sidechat: session activity')
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'sidechat', order: 19, locale: NS, inject: () => control,
  }, SidePanel))
  ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
    name: 'conversation.chat.assistant-actions', id: 'sidechat.quote', locale: NS,
    inject: () => ({ hooks: control.hooks, canQuote: control.canQuote, quote: control.quote }),
  }, QuoteSideReply))
  const defaultShortcut = { code: 'KeyS', modifiers: ['primary', 'alt'] } as const
  ctx.effect(() => ctx.shortcuts.register({
    id: 'sidechat.new' as ShortcutCommandId,
    label: () => t('title'),
    aliases: ['side conversation', 'sidechat', 'side'],
    regions: ['page', 'editable', 'terminal'],
    modals: [],
    // `dsh-client-shortcuts` restricts `web:linux` defaults to its three-combination browser set, so Linux Web leaves it unbound.
    defaults: {
      'desktop:macos': defaultShortcut,
      'desktop:windows': defaultShortcut,
      'desktop:linux': defaultShortcut,
      'web:macos': defaultShortcut,
      'web:windows': defaultShortcut,
    },
    resolve: ({ target: element }) => {
      if (element instanceof Element && element.closest('[data-sidebar-chat]')) {
        return { status: 'blocked', reason: t('noSession') }
      }
      const target = ctx.sessions.list.getSnapshot().current
      if (target === undefined || !control.eligible(target)) return { status: 'blocked', reason: t('noSession') }
      return { status: 'handled', run: () => { void control.fork(target) } }
    },
  }), 'sidechat: shortcut')
}
