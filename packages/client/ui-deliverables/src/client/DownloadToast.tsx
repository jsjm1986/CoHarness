import { IconWarningOutline16, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS } from './locales.ts'

export interface DownloadFeedback {
  readonly id: number
  readonly message: 'download.started' | 'download.denied' | 'download.missing' | 'download.failed'
}

export interface DownloadInjected {
  hooks: { download: HostObservable<DownloadFeedback | null> }
  dismiss: () => void
}

/** Report the handoff even after the delivery menu or review tab closes.
 * @param props - current transfer result, dismissal and localized copy.
 * @returns one transient notice or nothing while idle.
 */
export function DownloadToast({ useDownload, dismiss, t }: PropsRuntime<'shell.overlay'> & PropsLocale<typeof NS> & InjectFace<DownloadInjected>) {
  const notice = useDownload(value => value)
  if (notice === null) return null
  return <Toast key={notice.id} text={t(notice.message)} onDone={dismiss}
    {...(notice.message === 'download.started' ? { tone: 'success' as const } : { icon: <IconWarningOutline16 /> })} />
}
