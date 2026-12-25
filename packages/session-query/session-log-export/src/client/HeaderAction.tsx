import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  IconBrowseOutline16, IconChevronDownOutline14, IconDownloadOutline16, Menu, type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { SessionLogDownloadDialog, type SessionLogDownloadDialogProps } from './Dialog.tsx'
import css from './HeaderAction.module.css'

/**
 * Render the Session Header export capsule, optional format menu, and shared result dialog.
 * A two-step confirmation guards against accidental ZIP downloads: the first
 * click arms the button (`Confirm download?`), the second within the
 * confirmation window triggers the actual export.
 * @param props - Session runtime, download controller, and localized dialog copy.
 * @returns the persistent Header action and Session-scoped dialog.
 */
export function SessionLogDownloadHeaderAction(props: SessionLogDownloadDialogProps): ReactNode {
  return props.compact ? null : <DesktopHeaderAction key={props.sessionId} {...props} />
}

function DesktopHeaderAction(props: SessionLogDownloadDialogProps): ReactNode {
  const {
    sessionId, useSessionLogDownload, useCanSaveToDocuments, request,
    downloadMarkdown, saveMarkdownToDocuments, saveZipToDocuments, t,
  } = props
  const entry = useSessionLogDownload(state => state.bySession[String(sessionId)])
  const canSave = useCanSaveToDocuments?.(value => value) ?? (saveMarkdownToDocuments !== undefined)
  const busy = entry?.status === 'downloading'
  const [confirming, setConfirming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timerRef.current !== null) clearTimeout(timerRef.current) }, [])

  const arm = (): void => {
    setConfirming(true)
    timerRef.current = setTimeout(() => { setConfirming(false) }, 4_000)
  }
  const trigger = (): void => {
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    setConfirming(false)
    void request(sessionId)
  }
  const click = (): void => {
    if (confirming) trigger()
    else arm()
  }

  const menuItems: MenuEntry[] = []
  if (downloadMarkdown !== undefined) {
    menuItems.push({ id: 'download-md', label: t('menu.downloadMarkdown'), icon: <IconDownloadOutline16 size={14} /> })
  }
  if (canSave && saveMarkdownToDocuments !== undefined) {
    menuItems.push({ id: 'save-md', label: t('menu.saveMarkdown'), icon: <IconBrowseOutline16 size={14} /> })
  }
  if (menuItems.length > 0) {
    menuItems.push({ id: 'download-zip', label: t('menu.downloadZip'), icon: <IconDownloadOutline16 size={14} /> })
    if (canSave && saveZipToDocuments !== undefined) {
      menuItems.push({ id: 'save-zip', label: t('menu.saveZip'), icon: <IconBrowseOutline16 size={14} /> })
    }
  }

  const onMenuSelect = (id: string): void => {
    setMenuOpen(false)
    if (id === 'download-md') downloadMarkdown?.(sessionId)
    else if (id === 'save-md') saveMarkdownToDocuments?.(sessionId)
    else if (id === 'download-zip') void request(sessionId)
    else if (id === 'save-zip') void saveZipToDocuments?.(sessionId)
  }

  return (
    <>
      <div className={css.actionGroup}>
        <button
          type="button"
          className={confirming ? `${css.sessionLogButton} ${css.sessionLogConfirming}` : css.sessionLogButton}
          disabled={busy}
          aria-busy={busy}
          aria-label={confirming ? t('button.confirmDownload') : t('button.desktop')}
          title={confirming ? t('button.confirmDownload') : t('button.desktop')}
          onClick={click}
        >
          <span>{confirming ? t('button.confirmDownload') : t('button.desktop')}</span>
          <IconDownloadOutline16 size={14} />
        </button>
        {menuItems.length > 0 && (
          <Menu
            open={menuOpen}
            portal
            align="end"
            anchor={(
              <button
                type="button"
                className={css.menuTrigger}
                disabled={busy}
                aria-label={t('menu.trigger')}
                title={t('menu.trigger')}
                onClick={() => { setMenuOpen(open => !open) }}
              >
                <IconChevronDownOutline14 size={14} />
              </button>
            )}
            items={menuItems}
            onSelect={onMenuSelect}
            onClose={() => { setMenuOpen(false) }}
          />
        )}
      </div>
      <SessionLogDownloadDialog {...props} />
    </>
  )
}
