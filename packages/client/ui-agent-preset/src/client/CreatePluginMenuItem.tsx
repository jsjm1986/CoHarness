/** Enter Creator from Plugins or a conversation without submitting the draft. */
import { useEffect, useState } from 'react'
import type { SessionId, SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { IconAgentPresetOutline16, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AgentPresetSettingsState } from './settings-store.ts'
import css from './CreatePluginMenuItem.module.css'

/** Roster and navigation supplied by the preset plugin. */
export interface CreatePluginMenuItemInjected {
  hooks: {
    agentPresets: SnapshotStore<AgentPresetSettingsState>
  }
  load: () => Promise<void>
  startCreatorDraft: () => void
}

type CreatePluginMenuItemProps = PropsRuntime<'plugins.add.actions'>
  & PropsLocale<'settings.agentPreset'> & InjectFace<CreatePluginMenuItemInjected>

type FromChatProps = PropsRuntime<'sidebar.workspaces.session.menu.item'> & PropsLocale<'settings.agentPreset'>
  & { createDraft: (id: SessionId) => Promise<void | 'unavailable'> }

/**
 * Prepare a new Creator draft from the chosen ordinary conversation.
 * @param props - source row, menu lifetime and draft preparation.
 * @returns one menu action while the source can supply a reference.
 */
export function PluginFromChat({ t, sessionId, useSessions, useMenuOpenState, createDraft }: FromChatProps) {
  const [, setOpen] = useMenuOpenState()
  const [status, setStatus] = useState<'pluginFromChat' | 'creating' | 'pluginDraftFailed' | 'pluginDraftUnavailable'>('pluginFromChat')
  const source = useSessions(state => state.byId[sessionId])
  if (!source || source.blank || source.origin === 'subagent' || source.executionRestriction) return null
  return (
    <MenuItemButton icon={<IconAgentPresetOutline16 />} disabled={status === 'creating' || status === 'pluginDraftUnavailable'} onSelect={() => {
      setStatus('creating')
      void createDraft(sessionId).then((result) => {
        if (result === 'unavailable') setStatus('pluginDraftUnavailable')
        else setOpen(false)
      }, () => { setStatus('pluginDraftFailed') })
    }}>
      {t(status)}
    </MenuItemButton>
  )
}

/**
 * Close the Add plugin menu before opening Creator without sending a message.
 * @param props - locale, roster, dismissal and navigation callbacks.
 * @returns a stable menu item that explains why Creator is unavailable.
 */
export function CreatePluginMenuItem({
  t, useAgentPresets, load, onDismiss, startCreatorDraft,
}: CreatePluginMenuItemProps) {
  const roster = useAgentPresets(state => state)
  const enabled = roster.status === 'ready' && roster.options.some(option => option.id === 'cordis')
  useEffect(() => { void load() }, [load])

  let description = t('createPluginDescription')
  if (roster.status === 'idle' || roster.status === 'loading' || roster.status === 'saving') description = t('createPluginChecking')
  else if (roster.status === 'error' || roster.status === 'unavailable') description = t('createPluginUnavailable')
  else if (!enabled) description = t('createPluginMissing')

  return (
    <MenuItemButton icon={<IconAgentPresetOutline16 size={14} />} disabled={!enabled} onSelect={() => {
      onDismiss()
      startCreatorDraft()
    }}>
      <span className={css.copy}>
        <span>{t('createPlugin')}</span>
        <span className={css.description} title={description}>{description}</span>
      </span>
    </MenuItemButton>
  )
}
