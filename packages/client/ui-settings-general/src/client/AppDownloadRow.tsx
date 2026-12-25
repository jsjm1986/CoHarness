/** Desktop and mobile application download links in General Settings. */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './AppDownloadRow.module.css'

/**
 * Release page hosting the signed desktop and mobile builds for every deployment.
 * The query filter keeps server releases out of the list: the repository publishes
 * both coharness-v* server bundles and desktop-v* application builds, and the
 * desktop titles and tags are the ones containing the word desktop.
 */
const RELEASES_URL = 'https://github.com/jsjm1986/CoHarness/releases?q=desktop&expanded=true'

/**
 * Render the application-download row: desktop shells for macOS, Windows, and Linux,
 * plus the Android shell, are published on the shared releases page. Opening in a new
 * tab keeps the workspace document alive; inside the desktop shell the same click is
 * routed to the system browser by the shell's window-open policy.
 * @param props - runtime share and localized copy.
 * @returns the download row.
 */
export function AppDownloadRow({ t }: PropsRuntime<'settings.general.item'> & PropsLocale<'settings'>) {
  return <div className={css.row}>
    <div>
      <div className={css.title}>{t('general.appDownload.title')}</div>
      <div className={css.description}>{t('general.appDownload.description')}</div>
    </div>
    <a className={css.action} href={RELEASES_URL} target="_blank" rel="noopener noreferrer">
      {t('general.appDownload.action')}
    </a>
  </div>
}
