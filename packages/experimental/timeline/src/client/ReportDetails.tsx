import { useCallback, useState } from 'react'
import type { ReactNode } from 'react'
import { downloadTextFile, safeDownloadFilename, type SaveToDocumentsSource } from '@deepseek-ai/dsh-client-runtime/client'
import {
  Button, IconBrowseOutline16, IconCheckOutline16, IconChevronRightOutline14, IconCopyOutline16,
  IconDownloadOutline16, IconListPenOutline16, writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { IntervalReport, TimelineView } from '../records.ts'
import { formatDuration, formatPeriod, savedPeriod } from '../periods.ts'
import { DetailHeader } from './DetailHeader.tsx'
import { AnnotationEditor, Annotations, useAnnotationDraft } from './Annotations.tsx'
import type { AnnotationDraftControl } from './store.ts'
import type { AnnotationRequest } from './actions.ts'

interface ReportDetailsProps extends PropsLocale<'timeline'> {
  view: TimelineView
  locale?: string
  reportId: IntervalReport['id'] | null
  openReport: (id: IntervalReport['id']) => void
  back: () => void
  annotate: (request: AnnotationRequest) => Promise<{ notified: boolean }>
  annotationDraft?: AnnotationDraftControl | undefined
  canSaveToDocuments?: boolean | undefined
  saveToDocuments?: ((source: SaveToDocumentsSource) => void) | undefined
}

/**
 * Render one timeline report and its annotations as standalone UTF-8 Markdown.
 * @param report - target interval report.
 * @param annotations - annotations bound to that report.
 * @param locale - active locale tag for timestamps.
 * @param t - localized timeline translator.
 * @returns formatted Markdown document.
 */
export function formatReportMarkdown(
  report: IntervalReport,
  annotations: TimelineView['annotations'],
  locale: string,
  t: PropsLocale<'timeline'>['t'],
): string {
  const title = `${t('rollup')} · ${t('level')} ${report.level + 1}`
  const lines: string[] = [
    `# ${title}`,
    '',
    `${new Date(report.start).toLocaleString(locale)} – ${new Date(report.end).toLocaleString(locale)} (${formatDuration(report.end - report.start)})`,
    '',
  ]
  for (const key of ['progress', 'uncertainties', 'userActions'] as const) {
    const items = report.summary[key]
    if (items.length === 0) continue
    lines.push(`## ${t(key === 'progress' ? 'reportProgress' : key)}`, '')
    for (const item of items) lines.push(`- ${item}`)
    lines.push('')
  }
  if (annotations.length > 0) {
    lines.push(`## ${t('annotations')}`, '')
    for (const annotation of annotations) {
      lines.push(`- **${t('annotationUser')}**: ${annotation.text}`)
      if (annotation.reply !== null) lines.push(`  - **${t('annotationAgent')}**: ${annotation.reply.text}`)
    }
    lines.push('')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

/** Short report content, with actual duration and links to the included reports. */
export function ReportDetails({
  view,
  locale = 'en',
  reportId,
  openReport,
  back,
  annotate,
  annotationDraft,
  canSaveToDocuments = false,
  saveToDocuments,
  t,
}: ReportDetailsProps): ReactNode {
  const draft = useAnnotationDraft(annotationDraft)
  const noteOpen = draft.draft.open
  const [copied, setCopied] = useState(false)
  const report = view.reports.find(item => item.id === reportId)
  const period = report === undefined ? undefined : savedPeriod(report)
  const reportAnnotations = report === undefined
    ? []
    : view.annotations.filter(annotation => annotation.target.kind === 'report' && annotation.target.report === report.id)
  const toggleNote = useCallback(() => {
    draft.update({ open: !noteOpen })
  }, [draft, noteOpen])
  const markdown = report === undefined ? '' : formatReportMarkdown(report, reportAnnotations, locale, t)
  const fileName = report === undefined
    ? 'report.md'
    : safeDownloadFilename(`timeline-report-L${report.level + 1}-${new Date(report.start).toISOString().slice(0, 16)}`, 'timeline-report', 'md')
  return (
    <section
      className="timeline-details timeline-summary timeline-detail-layout"
      data-level={report?.level}
      aria-label={t('details')}
    >
      {report === undefined && (
        <>
          <DetailHeader title={t('details')} back={back} t={t} />
          <p className="timeline-muted">{t('selectReport')}</p>
        </>
      )}
      {report !== undefined && (
        <>
          <DetailHeader title={`${t('rollup')} · ${t('level')} ${report.level + 1}`} back={back} t={t}>
            <span className="timeline-muted">{formatDuration(report.end - report.start)}</span>
          </DetailHeader>
          <div className="timeline-detail-scroll">
            <p className="timeline-muted">
              <time dateTime={new Date(report.start).toISOString()}>
                {new Date(report.start).toLocaleString(locale)}
              </time>{' '}
              –{' '}
              <time dateTime={new Date(report.end).toISOString()}>
                {new Date(report.end).toLocaleString(locale)}
              </time>
            </p>
            <p className="timeline-report-meta">
              {report.toolCount} {t('toolCalls')}
              {period === undefined ? null : ` · ${t('savedPeriod')}: ${formatPeriod(period)}`}
              {report.workMs === undefined || report.workMs === period
                ? null
                : ` · ${t('coveredWork')}: ${formatDuration(report.workMs)}`}
            </p>
            {(['progress', 'uncertainties', 'userActions'] as const).map(key =>
              report.summary[key].length === 0 ? null : (
                <section key={key} data-section={key}>
                  <h4>{t(key === 'progress' ? 'reportProgress' : key)}</h4>
                  <ul>
                    {report.summary[key].map(line => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </section>
              ),
            )}
            {report.children.length === 0 ? null : (
              <details className="timeline-report-children">
                <summary>
                  {t('children')} · {report.children.length}
                </summary>
                <div className="timeline-report-list">
                  {report.children.map((id) => {
                    const child = view.reports.find(item => item.id === id)
                    return child === undefined ? null : (
                      <button
                        className="timeline-report-link"
                        data-report-id={id}
                        key={id}
                        data-level={child.level}
                        onClick={() => { openReport(id) }}
                      >
                        <span className="timeline-level-dot" aria-hidden="true" />
                        <span className="timeline-report-link-copy">{child.summary.progress[0]}</span>
                        <time dateTime={`PT${Math.max(0, Math.floor((child.end - child.start) / 1000))}S`}>
                          {formatDuration(child.end - child.start)}
                        </time>
                        <IconChevronRightOutline14 size={14} />
                      </button>
                    )
                  })}
                </div>
              </details>
            )}
            <Annotations
              locale={locale}
              annotations={reportAnnotations}
              t={t}
            />
          </div>
          <footer className="timeline-detail-actions">
            <AnnotationEditor
              target={{ kind: 'report', report: report.id }}
              {...draft}
              save={annotate}
              t={t}
            />
            <Button
              className="timeline-task-action timeline-report-note"
              aria-pressed={noteOpen}
              aria-expanded={noteOpen}
              onClick={toggleNote}
            >
              <IconListPenOutline16 size={18} />
              <span>{t('addAnnotation')}</span>
            </Button>
            <Button
              className="timeline-task-action"
              onClick={() => {
                void writeClipboard(markdown).then((ok) => {
                  if (ok) setCopied(true)
                })
              }}
            >
              {copied ? <IconCheckOutline16 size={16} /> : <IconCopyOutline16 size={16} />}
              <span>{copied ? t('markdownCopied') : t('copyReport')}</span>
            </Button>
            <Button
              className="timeline-task-action"
              onClick={() => { downloadTextFile(markdown, fileName, 'text/markdown; charset=utf-8') }}
            >
              <IconDownloadOutline16 size={16} />
              <span>{t('exportReport')}</span>
            </Button>
            {canSaveToDocuments && saveToDocuments !== undefined && (
              <Button
                className="timeline-task-action"
                onClick={() => {
                  saveToDocuments({
                    kind: 'text',
                    fileName,
                    mediaType: 'text/markdown; charset=utf-8',
                    text: markdown,
                  })
                }}
              >
                <IconBrowseOutline16 size={16} />
                <span>{t('saveReportToDocuments')}</span>
              </Button>
            )}
          </footer>
        </>
      )}
    </section>
  )
}
