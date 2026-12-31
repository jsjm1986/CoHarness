/** Complete HTML rendered in a script-enabled opaque iframe over the authorized resource lifetime. */
import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { Button, IconRightUpOutline16 } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkspaceResourceOpenRequest } from '@deepseek-ai/dsh-client-runtime/client'
import { workspaceFileBytes } from '../contract/html/read-relative.ts'
import type { ReadWorkspaceFileData } from '../contract/html/read-relative.ts'
import { MAX_TOTAL_BYTES } from '../contract/html/pack.ts'
import type {} from '../html/locales.ts'
import { useWorkspacePreviewRead } from '../contract/preview/use-preview-read.ts'
import type { WorkspacePreviewActionLabels, WorkspacePreviewResource } from '../contract/preview/use-preview-read.ts'
import { WorkspacePreviewChrome } from './WorkspacePreviewChrome.tsx'
import css from './Workbench.module.css'

/** @param path - workspace-relative filename. @returns whether the HTML renderer handles its content. */
export function isWorkspaceHtml(path: string): boolean { return /\.html?$/iu.test(path) }

/** Pack one file and its in-workspace relative resources into a standalone HTML document. */
export type RenderWorkspaceHtml = (
  data: Uint8Array<ArrayBuffer>, read: ReadWorkspaceFileData,
  request: WorkspaceResourceOpenRequest, lifetime: AbortSignal, signal: AbortSignal,
) => Promise<string>

/** One mounted file owns its root Blob; replacing content also replaces the browsing context. */
function HtmlFrame({ data, read, request, lifetime, renderHtml, t, onFrameUrl }: {
  data: Uint8Array<ArrayBuffer>
  read: ReadWorkspaceFileData
  request: WorkspaceResourceOpenRequest
  lifetime: AbortSignal
  renderHtml: RenderWorkspaceHtml
  t: PropsLocale<'sidebarHtml'>['t']
  onFrameUrl?: ((url: string | undefined) => void) | undefined
}): ReactNode {
  const [frame, setFrame] = useState<{ data: Uint8Array<ArrayBuffer>; url: string | undefined }>()
  useEffect(() => {
    const controller = new AbortController()
    let url: string | undefined
    onFrameUrl?.(undefined)
    void (async () => {
      try {
        const html = await renderHtml(data, read, request, lifetime, controller.signal)
        controller.signal.throwIfAborted()
        url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
        setFrame({ data, url })
        onFrameUrl?.(url)
      } catch {
        if (!controller.signal.aborted) {
          setFrame({ data, url: undefined })
          onFrameUrl?.(undefined)
        }
      }
    })()
    return () => {
      controller.abort()
      onFrameUrl?.(undefined)
      if (url !== undefined) URL.revokeObjectURL(url)
    }
  }, [data, read, request, lifetime, renderHtml, onFrameUrl])

  if (frame?.data !== data) return <p className={css.previewStatus} role="status">{t('loading')}</p>
  if (frame.url === undefined) return <p className={css.previewStatus} role="alert">{t('failed')}</p>
  return <iframe key={frame.url} className={css.htmlFrame} src={frame.url} sandbox="allow-scripts" title={t('frame')} data-workspace-html-preview />
}

/** Render a versioned HTML document without adding a second resource subscription or cache.
 * @param props - preview metadata/callbacks, authorized complete-file reader, and localized actions.
 * @returns source changes, failures, and the isolated HTML document.
 */
export function WorkspaceHtmlPreview({
  request, resource, read, htmlT, renderHtml, close, onDownload, onShare, onSaveToDocuments, labels,
}: {
  request: WorkspaceResourceOpenRequest
  resource: WorkspacePreviewResource
  read: ReadWorkspaceFileData
  renderHtml: RenderWorkspaceHtml
  htmlT: PropsLocale<'sidebarHtml'>['t']
  close: () => void
  onDownload?: (() => Promise<boolean>) | undefined
  onShare?: (() => void) | undefined
  onSaveToDocuments?: (() => void) | undefined
  labels: WorkspacePreviewActionLabels & { changed: string; openNewTab?: string }
}) {
  const [frameUrl, setFrameUrl] = useState<string | undefined>()
  const input = useMemo(() => resource.metadata.value?.version, [resource.metadata.value?.version])
  const readFile = useMemo(() => (version: string, signal: AbortSignal) =>
    read({ resource: request, version, maxBytes: MAX_TOTAL_BYTES }, signal), [read, request])
  const state = useWorkspacePreviewRead({ request, resource, input, read: readFile })
  const { result, error, denied, lifetime } = state
  const data = useMemo(() => result === undefined ? undefined : workspaceFileBytes(result.bytes), [result])
  const failure = error ?? resource.metadata.error
  const openNewTabButton = !denied && frameUrl !== undefined && labels.openNewTab !== undefined ? (
    <Button size="sm" onClick={() => { window.open(frameUrl, '_blank', 'noopener,noreferrer') }}>
      <IconRightUpOutline16 size={14} />
      {labels.openNewTab}
    </Button>
  ) : undefined
  return <WorkspacePreviewChrome request={request} resource={resource} state={state}
    className={css.filePreview} message={failure?.message} hasContent={data !== undefined}
    close={close} onDownload={onDownload} onShare={onShare} onSaveToDocuments={onSaveToDocuments} toolbarActions={openNewTabButton}
    labels={{ ...labels, loading: htmlT('loading') }}>
    {!denied && data !== undefined && (
      <HtmlFrame
        key={request.address} data={data} read={read} request={request}
        lifetime={lifetime.signal} renderHtml={renderHtml} t={htmlT} onFrameUrl={setFrameUrl}
      />
    )}
  </WorkspacePreviewChrome>
}
