/**
 * The file-actions chooser shared by delivery cards and the change review:
 * native apps when local, plus web download, Save to My Documents, and copy path.
 */
import { useState } from 'react'
import type { ReactNode } from 'react'
import {
  Menu,
  IconBrowseOutline16, IconShareOutline16,
  IconCopyOutline16,
  IconDownloadOutline16,
  IconFolderOpenOutline16,
  IconRightUpOutline16,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { PresentedAction, PresentedHost } from '../presented.ts'
import type { PresentedAppState } from './present-open.ts'
import type { NS } from './locales.ts'
import css from './Deliverables.module.css'

/** One application image with a per-image fallback to the generic opener glyph. */
function ApplicationIcon({ source }: { source: string | null }): ReactNode {
  const [failed, setFailed] = useState(false)
  return source === null || failed
    ? <IconRightUpOutline16 size={16} className={css.menuActionIcon} />
    : <img src={source} width={16} height={16} className={css.appIcon} alt="" draggable={false} onError={() => { setFailed(true) }} />
}

/**
 * Render the anchored file-action menu: native desktop launchers when the Host
 * supports local opening, alongside browser Download, Save to My Documents,
 * and Copy workspace path actions that work in both local and remote Web modes.
 * @param props.open - whether the list is showing.
 * @param props.anchor - the trigger element rendered in place.
 * @param props.apps - the file's current association read, when loaded.
 * @param props.host - the serving Host's desktop facts, naming the file manager.
 * @param props.align - list alignment against the anchor.
 * @param props.className - optional class on the Menu's anchor wrapper.
 * @param props.onClose - invoked on outside click or Escape.
 * @param props.onAction - emit the decoded native action for the owning surface.
 * @param props.onDownload - optional browser download callback.
 * @param props.onShare - optional file-only sharing action.
 * @param props.onSaveToDocuments - optional Save to My Documents callback.
 * @param props.onCopyPath - optional copy-workspace-path callback.
 * @param props.t - localized copy.
 * @returns the anchor wrapper with the conditional menu.
 */
export function NativeOpenMenu({
  open, anchor, apps, host, align = 'end', className, onClose, onAction,
  onDownload, onShare, onSaveToDocuments, onCopyPath, t,
}: {
  open: boolean
  anchor: ReactNode
  apps: PresentedAppState | undefined
  host: PresentedHost | null
  align?: 'start' | 'end' | undefined
  className?: string | undefined
  onClose: () => void
  onAction: (action: PresentedAction, application?: string) => void
  onDownload?: (() => void) | undefined
  onShare?: (() => void) | undefined
  onSaveToDocuments?: (() => void) | undefined
  onCopyPath?: (() => void) | undefined
} & PropsLocale<typeof NS>): ReactNode {
  const hasNative = host !== null && host.available
  const reveal = host?.fileManager ?? 'directory'
  const nativeItems: MenuEntry[] = hasNative
    ? [
      { id: 'open', icon: <IconRightUpOutline16 size={16} className={css.menuActionIcon} />,
        label: t('presented.defaultApp') },
      ...(apps?.loading === true ? [{ id: 'apps:loading', label: t('presented.appsLoading'), disabled: true }] : []),
      ...(apps?.failed === true ? [{ id: 'apps:error', label: t('presented.appsError'), disabled: true }] : []),
      ...(apps?.applications.map(app => ({
        id: `app:${app.id}`,
        icon: <ApplicationIcon source={app.icon} />,
        label: t(app.default ? 'presented.appDefault' : 'presented.application', { app: app.name }),
      })) ?? []),
    ]
    : []
  const webItems: MenuEntry[] = [
    ...(onDownload === undefined ? [] : [{ id: 'web:download', icon: <IconDownloadOutline16 size={16} className={css.menuActionIcon} />, label: t('presented.download') }]),
    ...(onShare === undefined ? [] : [{ id: 'web:share', icon: <IconShareOutline16 size={16} className={css.menuActionIcon} />, label: t('presented.share') }]),
    ...(onSaveToDocuments === undefined ? [] : [{ id: 'web:save', icon: <IconBrowseOutline16 size={16} className={css.menuActionIcon} />, label: t('presented.saveToDocuments') }]),
    ...(onCopyPath === undefined ? [] : [{ id: 'web:copy', icon: <IconCopyOutline16 size={16} className={css.menuActionIcon} />, label: t('presented.copyPath') }]),
  ]
  const items: MenuEntry[] = [
    ...nativeItems,
    ...(nativeItems.length > 0 && webItems.length > 0 ? [{ type: 'separator' as const, id: 'web:sep' }] : []),
    ...webItems,
  ]
  const footer = hasNative
    ? [{ id: 'reveal', icon: <IconFolderOpenOutline16 />, label: t(`presented.${reveal}`) }]
    : undefined
  return <Menu className={className} open={open} autoFocus portal align={align} onClose={onClose}
    anchor={anchor}
    items={items}
    {...(footer === undefined ? {} : { footer })}
    onSelect={(id) => {
      if (id === 'web:download') { onClose(); onDownload?.() }
      else if (id === 'web:share') { onClose(); onShare?.() }
      else if (id === 'web:save') { onClose(); onSaveToDocuments?.() }
      else if (id === 'web:copy') { onClose(); onCopyPath?.() }
      else if (id === 'reveal') onAction('reveal')
      else if (id.startsWith('app:')) onAction('open', id.slice(4))
      else onAction('open')
    }} />
}
