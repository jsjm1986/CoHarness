/** Session-list More menu item delegating to the shared Session export controller. */
import type { ReactNode } from 'react'
import { IconDownloadOutline16, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { SessionLogDownloadDialogInjected } from './Dialog.tsx'
import type { NS } from './locales.ts'

/** Props delivered by `sidebar.workspaces.session.menu.item` plus export callbacks. */
export interface WorkspaceExportMenuItemProps extends PropsLocale<typeof NS> {
  readonly sessionId: SessionId
  readonly useMenuOpenState: () => readonly [boolean, (open: boolean) => void]
  readonly request: SessionLogDownloadDialogInjected['request']
}

/**
 * Trigger Session log export directly from a Session row's More menu.
 * @param props - Session row identity, menu dismissal state, download trigger, and locale.
 * @returns one menu item for the workspace session list.
 */
export function SessionLogExportWorkspaceMenuItem({
  sessionId, useMenuOpenState, request, t,
}: WorkspaceExportMenuItemProps): ReactNode {
  const [, setMenuOpen] = useMenuOpenState()
  return (
    <MenuItemButton
      icon={<IconDownloadOutline16 size={14} />}
      onSelect={() => {
        setMenuOpen(false)
        void request(sessionId)
      }}
    >
      {t('button.mobile')}
    </MenuItemButton>
  )
}
