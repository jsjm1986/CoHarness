/** Workspace preview contributed to the shared auxiliary tab system. */
import { useMemo } from 'react'
import { isWorkspaceAccessFailure, parseWorkspaceResourceAddress, workspaceResourceAddress } from '@deepseek-ai/dsh-client-runtime/client'
import type { WorkspaceResourceSource, WorkspaceResourceState, WorkspaceResourceTarget, WorkspaceResourceOpenRequest } from '@deepseek-ai/dsh-client-runtime/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { WorkspaceFilePreview } from './WorkspaceFilePreview.tsx'
import type { ReadWorkspacePreview, ReadWorkspaceBytesPreview } from './WorkspaceFilePreview.tsx'
import { WorkspaceDocumentPreview, isWorkspaceDocument } from './WorkspaceDocumentPreview.tsx'
import type { ReadWorkspaceDocument } from './WorkspaceDocumentPreview.tsx'
import { WorkspaceMarkdownPreview, isWorkspaceMarkdown } from './WorkspaceMarkdownPreview.tsx'
import { WorkspaceHtmlPreview, isWorkspaceHtml } from './WorkspaceHtmlPreview.tsx'
import type { RenderWorkspaceHtml } from './WorkspaceHtmlPreview.tsx'
import { WorkspaceExcelPreview, isWorkspaceSpreadsheet } from './WorkspaceExcelPreview.tsx'
import type { ReadWorkspaceFileData } from '../contract/html/read-relative.ts'
import type { WorkspacePreviewResource } from '../contract/preview/use-preview-read.ts'
import type { ExcelLimits } from './excel/model.ts'
import type {} from './excel/locales.ts'
import type { NS } from '../locales.ts'
import type { ZoomLabels, ZoomPreference } from '../contract/zoom/types.ts'
import type { PdfViewState } from '../contract/pdf-preview.ts'

/** Readers and metadata belong to the existing authorized workspace service. */
export interface WorkspaceFileTabInjected {
  /** Resource sources keyed by tab address; the renderer binds `useWorkspaceResource`. */
  keyedHooks: {
    workspaceResource: (address: string) => WorkspaceResourceSource | undefined
  }
  runtimeTarget: () => WorkspaceResourceTarget
  /** Retain the PDF position for this open tab, address, and Runtime. */
  pdfViewFor: (lifetime: AbortSignal, request: WorkspaceResourceOpenRequest) => PdfViewState
  /** Reload the request's metadata; false leaves the failed source and its retained value visible. */
  reloadResource: (request: WorkspaceResourceOpenRequest) => Promise<boolean>
  /** Discard retained metadata and reads after an access failure. */
  revokeResource: (request: WorkspaceResourceOpenRequest, message: string) => void
  /**
   * Whether the serving Host can hand a path to a native desktop (base
   * loopback target that advertises `canOpenPath`). Evaluated at render time
   * like `filesAvailable`, so a capability arriving after first mount appears
   * on the next render pass.
   */
  nativeOpenAvailable: () => boolean
  /** Open a copy in the default application or locate the original through `host.openPath`. */
  openNativePath: (request: WorkspaceResourceOpenRequest, action: 'open' | 'reveal') => Promise<void>
  /** Preflight and trigger a browser download for the previewed Workspace file. */
  downloadFile?: (request: WorkspaceResourceOpenRequest) => Promise<boolean>
  /** Open the global Save to My Documents dialog for the previewed Workspace file. */
  shareArtifact?: (request: WorkspaceResourceOpenRequest) => void
  saveToDocuments?: (request: WorkspaceResourceOpenRequest) => void
  readDocument: ReadWorkspaceDocument
  pdfT: PropsLocale<'sidebarPdf'>['t']
  officeT: PropsLocale<'sidebarOffice'>['t']
  markdownT: PropsLocale<'sidebarMarkdown'>['t']
  htmlT: PropsLocale<'sidebarHtml'>['t']
  excelT: PropsLocale<'sidebarExcel'>['t']
  excelLimits: ExcelLimits
  readPreview: ReadWorkspacePreview
  readBytesPreview: ReadWorkspaceBytesPreview
  readFileBytes: ReadWorkspaceFileData
  renderHtml: RenderWorkspaceHtml
}

/** Project one source snapshot to the JSON-compatible metadata previews read. */
function selectPreviewMetadata(
  state: WorkspaceResourceState | undefined,
): WorkspacePreviewResource['metadata'] | undefined {
  if (state === undefined) return undefined
  const code = state.error !== undefined && 'code' in state.error && typeof state.error.code === 'string' ? state.error.code : undefined
  const failure = state.error === undefined ? undefined : {
    message: state.error.message,
    ...code === undefined ? {} : { code },
  }
  return {
    status: state.status,
    ...state.value === undefined ? {} : { value: state.value },
    ...failure === undefined ? {} : { error: failure },
    accessDenied: isWorkspaceAccessFailure(state.error),
  }
}

/** Referenced snapshots compare member-wise so an identical state never reselects. */
const samePreviewMetadata = (
  left: WorkspacePreviewResource['metadata'] | undefined,
  right: WorkspacePreviewResource['metadata'] | undefined,
): boolean =>
  left === right
  || (left !== undefined && right !== undefined
    && left.status === right.status
    && left.value === right.value
    && left.accessDenied === right.accessDenied
    && left.error?.message === right.error?.message
    && left.error?.code === right.error?.code)

/** Render only the visible occurrence, retaining metadata through the tab owner.
 * @param props - exact Session, navigation, authorized readers, and copy.
 * @returns the bounded file preview, or nothing while hidden.
 */
export function WorkspaceFileTab(props:
  PropsRuntime<'sidebar.right.pane.tab'> & PropsLocale<typeof NS> & InjectFace<WorkspaceFileTabInjected>) {
  const {
    sessionId, useTabInfo, runtimeTarget, useWorkspaceResource, reloadResource, revokeResource,
    nativeOpenAvailable, openNativePath, downloadFile, shareArtifact, saveToDocuments,
    readDocument, pdfT, officeT, markdownT, htmlT, excelT, excelLimits, t,
    readPreview, readBytesPreview, readFileBytes, renderHtml,
  } = props
  const { tab } = useTabInfo()
  const request = useMemo(() => {
    const parsed = parseWorkspaceResourceAddress(tab.navigation.address)
    if (parsed === undefined || parsed.sessionId !== sessionId) throw new Error('File tab does not belong to this Session')
    return { ...parsed, address: workspaceResourceAddress(sessionId, parsed.path), runtimeTarget: runtimeTarget() }
  }, [sessionId, tab.navigation.address, runtimeTarget])
  // The empty key resolves the absent source: a hidden tab holds no subscription.
  const metadata = useWorkspaceResource(tab.visible ? request.address : '', selectPreviewMetadata, samePreviewMetadata)
  // Callback identities stay stable across metadata publications: children dep
  // on them inside read effects, and a changed-file notice must not reread.
  const reload = useMemo(() => () => reloadResource(request), [reloadResource, request])
  const revoke = useMemo(() => (message: string) => { revokeResource(request, message) }, [revokeResource, request])
  const resource = useMemo<WorkspacePreviewResource>(() => ({
    metadata: metadata ?? { status: 'none', accessDenied: false },
    reload,
    revoke,
  }), [metadata, reload, revoke])
  const fileView = useMemo((): { zoom?: ZoomPreference } => ({}), [request])
  const zoomLabels = useMemo((): ZoomLabels => ({
    controls: t('zoomControls'), menu: t('zoomMenu'), out: t('zoomOut'), into: t('zoomIn'),
    fitWidth: t('zoomFitWidth'), value: percent => t('zoomValue', { percent }),
  }), [t])
  const params = tab.navigation.params
  const line = params !== undefined && 'line' in params ? params.line : undefined
  if (!tab.visible) return null
  const key = `${request.address}:${String(tab.navigation.revision)}`
  const onDownload = downloadFile === undefined ? undefined : () => downloadFile(request)
  const onShare = shareArtifact && (() => { shareArtifact(request) })
  const onSaveToDocuments = saveToDocuments === undefined ? undefined : () => { saveToDocuments(request) }
  const actions = { close: t('previewClose'), reload: t('previewReload'), reconnecting: t('previewReloadReconnecting'),
    reconnectingNotice: t('previewReconnectingNotice'),
    reloadFailed: t('previewReloadFailed'), requestFailed: t('previewRequestFailed'), requestFailedRetained: t('previewRequestFailedRetained'),
    download: t('previewDownload'), downloading: t('previewDownloading'), downloadFailed: t('previewDownloadFailed'),
    share: t('shareArtifact'),
    saveToDocuments: t('previewSaveToDocuments'),
    changed: t('previewChanged') }
  if (isWorkspaceSpreadsheet(request.path)) return <WorkspaceExcelPreview
    key={key} request={request} resource={resource} read={readFileBytes} excelT={excelT} limits={excelLimits}
    close={() => { tab.actions.close() }} onDownload={onDownload}
    onShare={onShare} onSaveToDocuments={onSaveToDocuments} labels={actions} />
  if (isWorkspaceDocument(request.path)) return <WorkspaceDocumentPreview
    key={key} request={request} resource={resource}
    read={readDocument} view={props.pdfViewFor(tab.signal, request)} pdfT={pdfT} officeT={officeT}
    close={() => { tab.actions.close() }} onDownload={onDownload} onShare={onShare} onSaveToDocuments={onSaveToDocuments}
    labels={actions} />
  if (isWorkspaceHtml(request.path)) return <WorkspaceHtmlPreview
    key={key} request={request} resource={resource} read={readFileBytes} renderHtml={renderHtml} htmlT={htmlT}
    close={() => { tab.actions.close() }} onDownload={onDownload} onShare={onShare} onSaveToDocuments={onSaveToDocuments}
    labels={{ ...actions, openNewTab: t('previewOpenNewTab') }} />
  // Rendered blocks need not occupy the same lines as the Markdown source.
  if (line === undefined && isWorkspaceMarkdown(request.path)) return <WorkspaceMarkdownPreview
    key={key} request={request} resource={resource} read={readPreview} markdownT={markdownT}
    close={() => { tab.actions.close() }} onDownload={onDownload} onShare={onShare} onSaveToDocuments={onSaveToDocuments}
    labels={{ ...actions, loading: t('previewLoading'), copyMarkdown: t('previewCopyMarkdown'), copied: t('previewCopied') }} />
  return <WorkspaceFilePreview key={key} request={request} initialLine={line} read={readPreview} readBytes={readBytesPreview}
    resource={resource} close={() => { tab.actions.close() }} onDownload={onDownload}
    onShare={onShare} onSaveToDocuments={onSaveToDocuments}
    zoomLabels={zoomLabels} view={fileView}
    nativeOpen={nativeOpenAvailable() ? action => openNativePath(request, action) : undefined}
    labels={{ ...actions, previous: t('previewPrevious'), next: t('previewNext'), loading: t('previewLoading'), binary: t('previewBinary'),
      openNative: t('previewOpenNative'), revealOriginal: t('previewLocateOriginal'), imageAlt: name => t('previewImage', { name }), imageFailed: t('previewImageFailed') }} />
}
