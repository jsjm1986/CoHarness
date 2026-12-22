/** Read-only Markdown viewer for logged plans and temporary review documents. */
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  FileTypeIcon,
  IconBrowseOutline16,
  IconCheckOutline16,
  IconCopyOutline16,
  IconDownloadOutline16,
  MarkdownText,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { downloadTextFile, type ObservableSnapshot } from '@deepseek-ai/dsh-client-runtime/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { PlanRead } from './plan-resource.ts'
import { isReviewPreviewAddress } from './review-preview.ts'
import { planFailureLine } from './failure-line.ts'
import css from './PlanPreview.module.css'

/** Build a safe `.md` filename from a plan heading. */
export function planMarkdownFileName(title: string): string {
  const cleaned = title.trim().replaceAll(/[/\\:*?"<>|\u0000-\u001f\u007f]+/gu, '-').replace(/^-+|-+$/gu, '')
  const base = cleaned || 'plan'
  return base.toLowerCase().endsWith('.md') ? base : `${base}.md`
}

/** Plan-read states and the read requester one Sidebar session injects. */
export interface PlanPreviewInjected {
  hooks: {
    /** Read states keyed by plan resource address. */
    planDocument: ObservableSnapshot<Record<string, PlanRead | undefined>>
  }
  /**
   * Request the logged plan behind one address; resolves after the read settles.
   * @param address - the tab's plan resource address.
   * @returns after the published state stands.
   */
  loadPlan: (address: string) => Promise<void>
  /** Open the global Save to My Documents dialog for this plan, when `ui-documents` is mounted. */
  savePlanToDocuments?: (plan: { title: string; markdown: string }) => void
}

type PlanPreviewProps = PropsRuntime<'sidebar.right.pane.tab'> & InjectFace<PlanPreviewInjected> & PropsLocale<'plan'>

/**
 * Render the submitted plan with its complete Markdown and export toolbar.
 * @param props - Framework-bound tab identity, plan reader, and copy.
 * @returns the plan document or a localized loading/failure state.
 */
export function PlanPreview({ useTabInfo, usePlanDocument, loadPlan, savePlanToDocuments, t }: PlanPreviewProps) {
  const { tab } = useTabInfo()
  const address = tab.navigation.address
  const temporary = isReviewPreviewAddress(address)
  const params = tab.navigation.params
  const read = usePlanDocument(map => (temporary ? undefined : map[address]))
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => { clearTimeout(copiedTimer.current) }, [])
  useEffect(() => {
    if (!temporary && tab.visible && read === undefined) void loadPlan(address)
  }, [temporary, tab.visible, read, address, loadPlan])
  const plan = temporary
    ? (params !== undefined && 'planReview' in params ? params.planReview : undefined)
    : read?.status === 'ready' ? read.plan : undefined
  const labels = useMemo(() => ({
    code: {
      copyLabel: t('copy'), copiedLabel: t('copied'),
      toolbarLabels: { codeLabel: t('codeBlock.title'), wrapLabel: t('codeBlock.wrap'), unwrapLabel: t('codeBlock.unwrap') },
    },
    footnotes: t('markdown.footnotes'),
  }), [t])
  if (plan === undefined) return (
    <div className={css.message} role="status">
      {temporary ? t('preview.expired')
        : read?.status !== 'failed' ? t('preview.loading')
          : <>
            {t('preview.failed')}
            <p>{planFailureLine(t, read.failure)}</p>
            {read.failure.code !== 'plan/invalid-address' && (
              <Button type="button" variant="outline" onClick={() => { void loadPlan(address) }}>{t('preview.retry')}</Button>
            )}
          </>}
    </div>
  )
  const handleCopy = (): void => {
    void writeClipboard(plan.markdown).then((ok) => {
      if (!ok) return
      setCopied(true)
      clearTimeout(copiedTimer.current)
      copiedTimer.current = setTimeout(() => { setCopied(false) }, 1800)
    })
  }
  const handleDownload = (): void => {
    downloadTextFile(plan.markdown, planMarkdownFileName(plan.title), 'text/markdown; charset=utf-8')
  }
  return (
    <section className={css.preview} data-plan-preview={'callId' in plan ? plan.callId : address} aria-label={plan.title}>
      <div className={css.toolbar} data-plan-toolbar>
        <Button type="button" variant="outline" size="sm" onClick={handleCopy}>
          {copied ? <IconCheckOutline16 size={14} /> : <IconCopyOutline16 size={14} />}
          {t(copied ? 'preview.copied' : 'preview.copy')}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={handleDownload}>
          <IconDownloadOutline16 size={14} />
          {t('preview.download')}
        </Button>
        {savePlanToDocuments !== undefined && (
          <Button type="button" variant="outline" size="sm" onClick={() => { savePlanToDocuments(plan) }}>
            <IconBrowseOutline16 size={14} />
            {t('preview.saveToDocuments')}
          </Button>
        )}
      </div>
      <div className={css.document}><MarkdownText text={plan.markdown} labels={labels} /></div>
    </section>
  )
}

/**
 * Display a plain file icon and the recovered plan heading in its tab.
 * @param props - Framework-bound tab identity and plan reader.
 * @returns a decorative file icon followed by the recovered title or the registry's label.
 */
export function PlanTitle({ useTabInfo, usePlanDocument, loadPlan }:
  PropsRuntime<'sidebar.right.pane.tab.title'> & InjectFace<PlanPreviewInjected>) {
  const { tab } = useTabInfo()
  const address = tab.navigation.address
  const temporary = isReviewPreviewAddress(address)
  const params = tab.navigation.params
  const read = usePlanDocument(map => (temporary ? undefined : map[address]))
  useEffect(() => {
    if (!temporary && tab.visible && read === undefined) void loadPlan(address)
  }, [temporary, tab.visible, read, address, loadPlan])
  const plan = temporary
    ? (params !== undefined && 'planReview' in params ? params.planReview : undefined)
    : read?.status === 'ready' ? read.plan : undefined
  return <><FileTypeIcon kind="other" size={16} className={css.titleIcon} /><span>{plan?.title ?? tab.title}</span></>
}
