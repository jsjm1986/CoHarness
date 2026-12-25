// ProducedFiles: the produced-file row a finished turn ends with. The paths
// come from the mutation tools' follow-along locations, never from the
// closing prose. Clicking one goes through the same openFile the tool rows
// use — the Host's own opener, on the Host machine.

import type { HostDescriptionSource } from '@deepseek-ai/dsh-client-connection/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-runtime/client'
import { LinkIcon, classifyLinkPath } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { TurnTailOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { basename, changesForClosing, presentedForClosing, selectProducedFiles } from './turn-deliverables.ts'
import type { NS } from './locales.ts'
import css from './ProducedFiles.module.css'

/** Maximum number of file chips rendered before the remainder counter. */
const SHOWN_LIMIT = 6

/** Host capabilities and visibility of the changed-files card. */
export interface ProducedFilesInjected {
  /** Whether the browser itself is connected over loopback. */
  isLoopback: boolean
  /** Open the Session's right-sidebar file tree when native folder reveal is unavailable. */
  openWorkspaceFiles?: () => void
  hooks: {
    /** Current generation's Host description, bound by the slot renderer. */
    hostDescription: HostDescriptionSource
    /** Shared developer-tool preference for code comparisons. */
    showCodeDiff: ObservableSnapshot<boolean>
  }
}

/** Matched paths plus the opener, locale, and injected Host capability. */
export type ProducedFilesProps = TurnTailOwnerProps & PropsLocale<typeof NS> & InjectFace<ProducedFilesInjected>

function moreLabel(t: ProducedFilesProps['t'], count: number): string {
  return count === 1 ? t('produced.moreOne') : t('produced.more', { count: String(count) })
}

/**
 * Render one turn's produced files as openable chips.
 * @param owner - closing turn, file opener, display preferences, and locale.
 * @returns File chips unless explicit deliveries or an enabled comparison take precedence.
 */
export function ProducedFiles(owner: ProducedFilesProps) {
  const { openFile, isLoopback, openWorkspaceFiles, useHostDescription, useShowCodeDiff, t } = owner
  const showCodeDiff = useShowCodeDiff(value => value)
  const paths = (!showCodeDiff || changesForClosing(owner) === null) && presentedForClosing(owner).length === 0
    ? selectProducedFiles(owner)
    : null
  const hostCanOpenPath = useHostDescription(description =>
    description?.canOpenPath === true && description.executionAuthorityRequired !== true)
  const canOpenPath = isLoopback && hostCanOpenPath
  if (paths === null) return null
  const shown = paths.slice(0, SHOWN_LIMIT)
  return (
    <div className={css.root}>
      <span className={css.label}>{t('produced.label')}</span>
      <div className={css.lane}>
        <div className={css.row} data-produced-files-row>
          {shown.map(path => (
            <button
              key={path}
              type="button"
              className={css.file}
              // The full path is the disambiguator when two turns produce files
              // that share a basename; the chip itself stays short.
              title={path}
              aria-label={t('produced.open', { name: path })}
              onClick={() => { openFile(path) }}
            >
              <LinkIcon kind={classifyLinkPath(path)} className={css.fileIcon} />
              <span className={css.fileName}>{basename(path)}</span>
            </button>
          ))}
          {shown.map((_, index) => {
            const shownCount = index + 1
            const remainder = paths.length - shownCount
            if (remainder <= 0) return null
            return (
              <span key={shownCount} className={css.more} data-shown={shownCount}>
                {moreLabel(t, remainder)}
              </span>
            )
          })}
        </div>
        {paths.length > 1 && (canOpenPath || openWorkspaceFiles !== undefined) && (
          <button
            type="button"
            className={css.showFolder}
            onClick={() => {
              if (canOpenPath) openFile('.')
              else openWorkspaceFiles?.()
            }}
          >
            <LinkIcon kind="folder" className={css.fileIcon} />
            {t(canOpenPath ? 'produced.showInFolder' : 'produced.viewInFiles')}
          </button>
        )}
      </div>
    </div>
  )
}
