/** Copy the row's Session ID without opening its history. */
import { IconCopyOutline16, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ReadingSessionInjected, SessionIdInjected, SessionMenuItemProps } from '../contract/slots.ts'

/**
 * Copy the complete ID after dismissing the row menu.
 * @param props - Row identity, menu dismissal, clipboard action, and locale.
 * @returns The final built-in menu item.
 */
export function SessionIdMenuItem({ sessionId, useMenuOpenState, copySessionId, t }: SessionMenuItemProps<SessionIdInjected>) {
  const [, setMenuOpen] = useMenuOpenState()
  return (
    <MenuItemButton icon={<IconCopyOutline16 />} onSelect={() => {
      setMenuOpen(false)
      void copySessionId(sessionId)
    }}>
      {t('menu.sessionId')}
    </MenuItemButton>
  )
}

/**
 * Offer a local reading action only for idle, visible, non-archived rows.
 * @param props - session identity, scoped reminder changes and menu dismissal.
 * @returns one action, or null when the row is unavailable.
 */
export function ReadingSessionMenuItem(props: SessionMenuItemProps<ReadingSessionInjected>) {
  const { sessionId, useMenuOpenState, markUnread, t } = props
  const [, setMenuOpen] = useMenuOpenState()
  const row = props.useReading(state => state.byId[sessionId])
  const archived = props.useArchived(state => state.has(sessionId))
  if (archived || row === undefined || row.running || row.blank || row.pendingInteraction !== undefined) return null
  return (
    <MenuItemButton onSelect={() => {
      setMenuOpen(false)
      markUnread(sessionId, row.completed !== true)
    }}>
      {row.completed ? t('menu.markRead') : t('menu.markUnread')}
    </MenuItemButton>
  )
}
