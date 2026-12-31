/** Office and PDF previews share the existing authorized Workspace resource lifetime. */
import { Suspense, useEffect, useMemo } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkspaceResourceOpenRequest } from '@deepseek-ai/dsh-client-runtime/client'
import { FontNotice } from '../contract/office/FontNotice.tsx'
import { InitialOfficeRead } from '../contract/office/initial-office-read.ts'
import type {} from '../office/locales.ts'
import type {} from '../pdf/locales.ts'
import { ZoomViewport, zoomSurfaceClass } from '../contract/zoom/ZoomViewport.tsx'
import type { PdfViewState } from '../contract/pdf-preview.ts'
import { useWorkspacePreviewRead } from '../contract/preview/use-preview-read.ts'
import { usePreviewViewer } from '../contract/preview/use-preview-viewer.ts'
import { workspaceFileBytes } from '../contract/html/read-relative.ts'
import type { WorkspacePreviewActionLabels, WorkspacePreviewResource } from '../contract/preview/use-preview-read.ts'
import { WorkspacePreviewChrome } from './WorkspacePreviewChrome.tsx'
import css from './Workbench.module.css'

const loadPdfBody = async () => ({ default: (await import('../pdf/pdf.tsx')).PdfBody })

/** One complete authorized result; bytes remain local to this mounted preview. */
export interface WorkspaceDocumentBytes { bytes: string; version: string; missingFonts: string[] }
/** Read an exact revision, or prepare an initial Office conversion on its owning runtime. */
export type ReadWorkspaceDocument = (
  request: { resource: WorkspaceResourceOpenRequest; version?: string; bytes: number | undefined }, signal: AbortSignal,
) => Promise<WorkspaceDocumentBytes>

/** @param path - workspace-relative filename. @returns whether the PDF or Office conversion renderer handles its content. */
export function isWorkspaceDocument(path: string): boolean { return /\.(?:pdf|docx?|pptx?)$/iu.test(path) }

/** The version and source byte estimate one document read runs under. */
interface DocumentRead { version: string; bytes: number | undefined }

/** Render a versioned document without adding a second resource subscription or cache.
 * @param props - preview metadata/callbacks, runtime reader, and localized actions.
 * @returns source changes, failures, missing fonts, and the lazy PDF viewer.
 */
export function WorkspaceDocumentPreview({
  request, resource, read, pdfT, officeT, close, onDownload, onShare, onSaveToDocuments, labels, view,
}: {
  request: WorkspaceResourceOpenRequest
  resource: WorkspacePreviewResource
  read: ReadWorkspaceDocument
  pdfT: PropsLocale<'sidebarPdf'>['t']
  officeT: PropsLocale<'sidebarOffice'>['t']
  close: () => void
  onDownload?: (() => Promise<boolean>) | undefined
  onShare?: (() => void) | undefined
  onSaveToDocuments?: (() => void) | undefined
  view: PdfViewState
  labels: WorkspacePreviewActionLabels & { changed: string }
}) {
  const office = !request.path.toLowerCase().endsWith('.pdf')
  const initial = useMemo(() => new InitialOfficeRead<WorkspaceDocumentBytes>(
    (version, bytes, signal) => read({ resource: request, ...(version === undefined ? {} : { version }), bytes }, signal),
    resource.revoke,
  ), [read, request, resource.revoke])
  const input = useMemo((): DocumentRead | undefined => {
    const value = resource.metadata.value
    return value?.version === undefined ? undefined : { version: value.version, bytes: value.bytes }
  }, [resource.metadata.value?.version, resource.metadata.value?.bytes])
  const readDocument = useMemo(() => (next: DocumentRead, signal: AbortSignal) => office
    ? initial.read(next.version, next.bytes, signal)
    : read({ resource: request, version: next.version, bytes: next.bytes }, signal), [initial, office, read, request])
  const state = useWorkspacePreviewRead({ request, resource, input, read: readDocument })
  const { result, error, denied, lifetime } = state
  useEffect(() => () => { initial.discard() }, [initial, lifetime])
  useEffect(() => {
    const metadata = resource.metadata
    if (denied || metadata.status === 'failed') { initial.discard(); return }
    if (office && metadata.value === undefined && (metadata.status === 'none' || metadata.status === 'loading')) {
      initial.prepare(lifetime.signal)
    }
  }, [denied, initial, lifetime, office, resource.metadata])
  const PdfBody = usePreviewViewer(loadPdfBody, !denied, pdfT('viewerUnavailable'), pdfT('retry'))
  const bytes = result?.bytes
  const data = useMemo(() => bytes === undefined ? undefined : workspaceFileBytes(bytes), [bytes])
  const code = (error as { code?: unknown } | undefined)?.code
  const failure = error === undefined ? resource.metadata.error : { message: error.message, code: typeof code === 'string' ? code : undefined }
  const message = failure === undefined ? undefined : describeFailure(failure, officeT)
  return <WorkspacePreviewChrome request={request} resource={resource} state={state}
    className={`${css.filePreview} ${css.filePreviewZoom}`} message={message} hasContent={result !== undefined}
    close={close} onDownload={onDownload} onShare={onShare} onSaveToDocuments={onSaveToDocuments} labels={{ ...labels, loading: officeT('loading') }}>
    {!denied && data !== undefined && result !== undefined && (
      <Suspense fallback={<p role="status">{pdfT('loading')}</p>}>
        <PdfBody data={data} signal={lifetime.signal} t={pdfT} view={view}
          notice={<FontNotice resourceAddress={request.address} sourceVersion={result.version}
            fonts={result.missingFonts} t={officeT} />}
          ZoomViewport={ZoomViewport} zoomSurfaceClass={zoomSurfaceClass} />
      </Suspense>
    )}
  </WorkspacePreviewChrome>
}

function describeFailure(error: { message: string; code?: string | undefined }, t: PropsLocale<'sidebarOffice'>['t']): string {
  switch (error.code) {
    case 'office/unavailable': return t('unavailable')
    case 'office/input-too-large': case 'office/output-too-large': return t('tooLarge')
    case 'office/invalid-document': case 'office/unsupported-format': return t('invalid')
    case 'office/timeout': return t('timeout')
    case 'office/busy': return t('busy')
    case 'office/source-changed': return t('changed')
    case 'office/failed': case 'office/invalid-output': return t('failed')
    default: return error.message
  }
}
