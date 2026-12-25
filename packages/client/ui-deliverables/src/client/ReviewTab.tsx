/**
 * The review tab: one turn's changed files behind a file selector, with the
 * selected file's turn-start and turn-end comparison drawn unified or side by
 * side, wrapped or scrolling, and controls to open the file itself.
 */
import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import {
  Button, IconBrowseOutline16, IconChevronDownOutline14, IconCodeOutline16, IconDownloadOutline16,
  IconPanelLeftOutline16, IconRightUpOutline16, IconShareOutline16, IconWrapLinesOutline16,
  Menu, PathLabel, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots'
import { downloadTextFile, type ObservableSnapshot } from '@deepseek-ai/dsh-client-runtime/client'
import { workspacePathForResource, workspaceResourceAddress } from '@deepseek-ai/dsh-client-runtime/client'
import type { WorkspaceChangedFile } from '@deepseek-ai/dsh-workspace-changes/types'
import { changedFileUrl, changesDiffUrl, changesSummaryUrl, parseChangesReviewAddress } from '../changes.ts'
import type { ChangesDiffStore } from './changes-diff.ts'
import type { ChangesSummaryStore } from './changes-summary.ts'
import { NativeOpenMenu } from './NativeOpenMenu.tsx'
import type { PresentedOpenController } from './present-open.ts'
import type { ChangesReviewParams } from './review-definition.ts'
import type { createReviewStore } from './review-store.ts'
import type { NS } from './locales.ts'
import { FileDiff } from './FileDiff.tsx'
import diffCss from './FileDiff.module.css'
import css from './ReviewTab.module.css'

const GROUPED = new Intl.NumberFormat('en-US')

/** Summary and comparison reads, desktop metadata, and the native open supplied by the plugin. */
export interface ReviewInjected {
  hooks: {
    changesSummary: ObservableSnapshot<ReturnType<ChangesSummaryStore['state']['getSnapshot']>>
    changesDiff: ObservableSnapshot<ReturnType<ChangesDiffStore['state']['getSnapshot']>>
    presentedOpen: ObservableSnapshot<ReturnType<PresentedOpenController['state']['getSnapshot']>>
    presentedHost: ObservableSnapshot<ReturnType<PresentedOpenController['host']['getSnapshot']>>
    presentedApps: ObservableSnapshot<ReturnType<PresentedOpenController['apps']['getSnapshot']>>
  }
  loadChangesSummary: ChangesSummaryStore['load']
  loadChangesDiff: ChangesDiffStore['load']
  reloadPresentedHost: PresentedOpenController['loadHost']
  loadPresentedApps: PresentedOpenController['loadApplications']
  openChanged: PresentedOpenController['openChanged']
  /** Download the reviewed file from the Session workspace. */
  downloadChanged?: (path: string) => void
  /** Open the global Save to My Documents dialog for the reviewed file. */
  saveChangedToDocuments?: (path: string) => void
}

function formatUnifiedPatch(path: string, diff: Extract<import('../changes.ts').ChangesDiff, { kind: 'text' }>): string {
  const header = [`--- a/${path}`, `+++ b/${path}`]
  for (const hunk of diff.hunks) {
    header.push(`@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(hunk.newStart)},${String(hunk.newLines)} @@`)
    header.push(...hunk.lines)
  }
  return `${header.join('\n')}\n`
}

/** The body's composed props: the tab it draws, its store, its injected face, and its copy. */
export type ReviewTabProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsStore<ReturnType<typeof createReviewStore>>
  & InjectFace<ReviewInjected> & PropsLocale<typeof NS>


/** The file index a navigation names, when it names one. */
function navigatedIndex(params: unknown): number | undefined {
  const index = (params as ChangesReviewParams | undefined)?.index
  return typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 ? index : undefined
}

/** Added and deleted line counts in the card's colors. */
function Counts({ file, t }: { file: WorkspaceChangedFile } & PropsLocale<typeof NS>): ReactNode {
  if (file.binary === true) return <span className={css.label}>{t('changes.binary')}</span>
  if (file.oversized === true) return <span className={css.label}>{t('changes.oversized')}</span>
  return <>
    <span className={css.added}>{t('changes.added', { count: GROUPED.format(file.added) })}</span>
    <span className={css.deleted}>{t('changes.deleted', { count: GROUPED.format(file.deleted) })}</span>
  </>
}

/**
 * The review type's body, registered under `sidebar.right.pane.tab` as `changes-review`.
 * @param props - composed slot props.
 * @returns the selected file's comparison behind the file selector, or the state that stands in for it.
 */
export function ReviewTab({
  useTabInfo, sessionId, useSessions, useStore, actions, useChangesSummary, useChangesDiff, usePresentedOpen, usePresentedHost,
  usePresentedApps, loadChangesSummary, loadChangesDiff, reloadPresentedHost, loadPresentedApps, openChanged,
  downloadChanged, saveChangedToDocuments, t,
}: ReviewTabProps): ReactNode {
  const { tab } = useTabInfo()
  const { navigation, signal } = tab
  const coordinates = useMemo(() => parseChangesReviewAddress(tab.contentId), [tab.contentId])
  if (coordinates === undefined || coordinates.sessionId !== sessionId) throw new Error(`ui-deliverables: not a review address "${tab.contentId}"`)
  const { seq } = coordinates
  const cwd = useSessions(sessions => sessions.byId[sessionId]?.cwd)
  const summary = useChangesSummary(value => value[changesSummaryUrl(sessionId, seq)])
  const state = useStore(store => store.byTab[tab.id])
  const host = usePresentedHost(value => value)
  // Every navigation to this tab applies its file index once; the first one seeds the tab's choices.
  useEffect(() => {
    if (state?.navigated === navigation.revision) return
    actions.navigated(tab.id, navigation.revision, navigatedIndex(navigation.params) ?? state?.index ?? 0)
  }, [state, navigation.revision, navigation.params, actions, tab.id])
  useEffect(() => {
    const forget = (): void => { actions.forget(tab.id) }
    signal.addEventListener('abort', forget, { once: true })
    return () => { signal.removeEventListener('abort', forget) }
  }, [signal, actions, tab.id])
  useEffect(() => {
    if (tab.visible && summary === undefined) void loadChangesSummary(sessionId, seq)
  }, [tab.visible, summary, sessionId, seq, loadChangesSummary])
  useEffect(() => {
    if (host === null) void reloadPresentedHost()
  }, [host, reloadPresentedHost])
  const files = typeof summary === 'object' ? summary.files : []
  // A navigated index the summary does not list falls back to the first file.
  const index = state !== undefined && files[state.index] !== undefined ? state.index : 0
  const file = files[index]
  const diffState = useChangesDiff(value => file === undefined ? undefined : value[changesDiffUrl(sessionId, seq, index)])
  useEffect(() => {
    if (tab.visible && file !== undefined && diffState === undefined) void loadChangesDiff(sessionId, seq, index)
  }, [tab.visible, file, diffState, sessionId, seq, index, loadChangesDiff])
  const phase = usePresentedOpen(value => file === undefined ? undefined : value[changedFileUrl(sessionId, seq, index)])
  const fileApps = usePresentedApps(value => file === undefined ? undefined : value[changedFileUrl(sessionId, seq, index)])
  const [menuOpen, setMenuOpen] = useState(false)
  const [nativeMenuOpen, setNativeMenuOpen] = useState(false)
  const split = state?.split === true
  const wrap = state?.wrap === true
  const nativePending = phase === 'opening' || phase === 'revealing'
  const native = host !== null && host !== 'error' && host.available && phase !== 'nativeUnavailable'
  const nativeMenuDisabled = !native || nativePending
  // An in-flight gesture or a revoked desktop takes its open chooser with it.
  if (nativeMenuDisabled && nativeMenuOpen) setNativeMenuOpen(false)
  const reveal = host !== null && host !== 'error' ? host.fileManager ?? 'directory' : 'directory'
  const nativeTip = phase === 'error' ? t('diff.openNativeError')
    : phase === 'revealError' ? t(reveal === 'directory' ? 'presented.directoryError' : 'presented.revealError')
      : t('diff.openNative')
  const summaryState = typeof summary === 'object' ? 'ready' : summary ?? 'loading'
  return (
    <div className={`${diffCss.root} ${css.root}`} data-changes-review data-review-state={summaryState}>
      <div className={diffCss.header}>
        {file === undefined
          ? <span className={css.selectorLabel}>{t('review.title', { turn: String(coordinates.turn) })}</span>
          : <Menu className={css.selector} open={menuOpen} autoFocus portal align="start" dense onClose={() => { setMenuOpen(false) }}
            anchor={<button type="button" className={css.selectorButton} aria-haspopup="menu" aria-expanded={menuOpen}
              aria-label={t('review.selectFile')} title={file.display} data-review-file={file.path}
              onClick={() => { setMenuOpen(value => !value) }}>
              <PathLabel path={file.display} />
              <IconChevronDownOutline14 size={12} />
            </button>}
            items={files.map((entry, at) => ({ id: String(at), label: <span className={css.item}>
              <span className={css.itemPath}>{entry.display}</span>
              <span className={css.itemCounts}><Counts file={entry} t={t} /></span>
            </span> }))}
            selectedId={String(index)}
            onSelect={(id) => { actions.selected(tab.id, Number(id)); setMenuOpen(false) }} />}
        {file !== undefined && <span className={css.counts}><Counts file={file} t={t} /></span>}
        <span className={css.tools}>
          <Tooltip label={t(split ? 'review.unified' : 'review.split')} side="bottom" delayMs={500}>
            <button type="button" className={css.tool} aria-pressed={split} aria-label={t('review.splitAria')} data-review-tool="split"
              onClick={() => { actions.toggledSplit(tab.id) }}><IconPanelLeftOutline16 /></button>
          </Tooltip>
          <Tooltip label={t(wrap ? 'review.nowrap' : 'review.wrap')} side="bottom" delayMs={500}>
            <button type="button" className={css.tool} aria-pressed={wrap} aria-label={t('review.wrapAria')} data-review-tool="wrap"
              onClick={() => { actions.toggledWrap(tab.id) }}><IconWrapLinesOutline16 /></button>
          </Tooltip>
          {file !== undefined && <Tooltip label={t('review.openFile')} side="bottom" delayMs={500}>
            <button type="button" className={css.tool} aria-label={t('review.openFileAria', { name: file.display })} data-review-tool="open-file"
              onClick={() => {
                tab.actions.openResource(workspaceResourceAddress(sessionId, workspacePathForResource(cwd, file.path)))
              }}><IconCodeOutline16 /></button>
          </Tooltip>}
          {file !== undefined && downloadChanged !== undefined && (
            <Tooltip label={t('review.downloadFile')} side="bottom" delayMs={500}>
              <button type="button" className={css.tool} aria-label={t('review.downloadFile')} data-review-tool="download-file"
                onClick={() => { downloadChanged(file.path) }}><IconDownloadOutline16 /></button>
            </Tooltip>
          )}
          {file !== undefined && saveChangedToDocuments !== undefined && (
            <Tooltip label={t('review.saveToDocuments')} side="bottom" delayMs={500}>
              <button type="button" className={css.tool} aria-label={t('review.saveToDocuments')} data-review-tool="save-file"
                onClick={() => { saveChangedToDocuments(file.path) }}><IconBrowseOutline16 /></button>
            </Tooltip>
          )}
          {file !== undefined && typeof diffState === 'object' && diffState.kind === 'text' && diffState.hunks.length > 0 && (
            <Tooltip label={t('review.downloadDiff')} side="bottom" delayMs={500}>
              <button type="button" className={css.tool} aria-label={t('review.downloadDiff')} data-review-tool="download-diff"
                onClick={() => {
                  const base = file.display.split('/').at(-1) ?? 'changes'
                  downloadTextFile(formatUnifiedPatch(file.display, diffState), `${base}.diff`, 'text/x-diff; charset=utf-8')
                }}><IconShareOutline16 /></button>
            </Tooltip>
          )}
          {file !== undefined && native && <>
            <Tooltip label={nativeTip} side="bottom" delayMs={500}>
              <button type="button" className={css.tool} disabled={nativePending} data-review-tool="open-native"
                aria-label={t('diff.openNativeAria', { name: file.display })}
                data-error={phase === 'error' || phase === 'revealError' || undefined}
                onClick={() => { void openChanged(sessionId, seq, index, 'open', file.path) }}><IconRightUpOutline16 /></button>
            </Tooltip>
            <NativeOpenMenu open={nativeMenuOpen && !nativeMenuDisabled} apps={fileApps} host={host} t={t}
              onClose={() => { setNativeMenuOpen(false) }}
              onAction={(action, application) => {
                setNativeMenuOpen(false)
                void openChanged(sessionId, seq, index, action, file.path, application)
              }}
              anchor={<Tooltip label={t('presented.more', { name: file.display })} side="bottom" delayMs={500}>
                <button type="button" className={css.tool} disabled={nativeMenuDisabled} data-review-tool="open-native-more"
                  aria-haspopup="menu" aria-expanded={nativeMenuOpen && !nativeMenuDisabled}
                  aria-label={t('presented.more', { name: file.display })}
                  onClick={() => {
                    if (!nativeMenuOpen) loadPresentedApps(changedFileUrl(sessionId, seq, index), file.path)
                    setNativeMenuOpen(value => !value)
                  }}>
                  <IconChevronDownOutline14 size={11} />
                </button>
              </Tooltip>} />
          </>}
        </span>
      </div>
      {summaryState === 'loading' && <p className={diffCss.status} role="status">{t('diff.loading')}</p>}
      {(summaryState === 'missing' || summaryState === 'error') && <div className={diffCss.status} role={summaryState === 'error' ? 'alert' : 'status'}>
        <span>{t(summaryState === 'missing' ? 'diff.missing' : 'diff.error')}</span>
        <Button size="sm" onClick={() => { void loadChangesSummary(sessionId, seq) }}>{t('presented.retry')}</Button>
      </div>}
      {file !== undefined && <FileDiff state={diffState} split={split} wrap={wrap} t={t}
        retry={() => { void loadChangesDiff(sessionId, seq, index) }} />}
    </div>
  )
}
