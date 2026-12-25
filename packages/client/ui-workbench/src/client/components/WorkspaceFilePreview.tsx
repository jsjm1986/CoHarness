/** Bounded read-only Workspace text preview, retaining content only in its view. */
import { lazy, Suspense, useEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Button, IconBrowseOutline16, IconDownloadOutline16 } from '@deepseek-ai/dsh-client-ui-primitives'
import type { WorkspaceFileTextPage } from '@deepseek-ai/dsh-api-remotes/client'
import { isWorkspaceAccessFailure, supportsDesktopDocument } from '@deepseek-ai/dsh-client-runtime/client'
import type { WorkspaceResourceOpenRequest } from '@deepseek-ai/dsh-client-runtime/client'
import { ZoomViewport, zoomSurfaceClass } from '../contract/zoom/ZoomViewport.tsx'
import { FIT_WIDTH, type ZoomLabels, type ZoomPreference } from '../contract/zoom/types.ts'
import type { WorkspacePreviewActionLabels, WorkspacePreviewResource } from '../contract/preview/use-preview-read.ts'
import { WorkspacePreviewActions } from './WorkspacePreviewActions.tsx'
import css from './Workbench.module.css'

/** Read one versioned page from the resource's explicit runtime. */
export type ReadWorkspaceBytesPreview = (
  request: { resource: WorkspaceResourceOpenRequest; offset: number; length: number; version: string },
  signal: AbortSignal,
) => Promise<import('@deepseek-ai/dsh-api-remotes/client').WorkspaceFileByteWindow>

export type ReadWorkspacePreview = (
  request: { resource: WorkspaceResourceOpenRequest; offset: number; version: string },
  signal: AbortSignal,
) => Promise<WorkspaceFileTextPage>

const IMAGE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml',
}
function imageMime(path: string): string | undefined {
  const extension = path.split('.').pop()?.toLowerCase()
  /* v8 ignore next -- resource addresses reject empty paths before a preview mounts. */
  return extension === undefined ? undefined : IMAGE_MIME_BY_EXTENSION[extension]
}

const SourcePage = lazy(async () => {
  try {
    return await import('./source.tsx')
  } catch {
    // A disconnected client can still display the authorized page it already holds.
    return { default: ({ text }: { text: string }) => <pre className={css.filePreviewText} data-workspace-file-preview>{text}</pre> }
  }
})

/** Render one paginated file.
 * @param props - preview metadata/callbacks, readers, lifecycle, and labels.
 * @returns a read-only region with an inset text scrollport inside its resource tab.
 */
export function WorkspaceFilePreview({
  request, read, readBytes, resource, close, onDownload, onSaveToDocuments,
  labels, zoomLabels, view, initialLine, nativeOpen,
}: {
  request: WorkspaceResourceOpenRequest
  initialLine?: number | undefined
  read: ReadWorkspacePreview
  readBytes?: ReadWorkspaceBytesPreview | undefined
  resource: WorkspacePreviewResource
  close: () => void
  onDownload?: (() => Promise<boolean>) | undefined
  onSaveToDocuments?: (() => void) | undefined
  /**
   * Local desktop fallback for binary files and oversized previews. The Host
   * checks the path on each gesture. Remote and Gateway views omit this callback.
   */
  nativeOpen?: ((action: 'open' | 'reveal') => Promise<void>) | undefined
  labels: WorkspacePreviewActionLabels & {
    previous: string
    next: string
    loading: string
    changed: string
    binary: string
    /** Accessible name of the binary-fallback "open in the default application" action. */
    openNative: string
    revealOriginal: string
    /** Accessible name for the image preview of a decoded file name. */
    imageAlt: (name: string) => string
    /** Decode-failure copy for a supported image type. */
    imageFailed: string
  }
  zoomLabels: ZoomLabels
  /** Zoom preference belongs to the containing tab and survives a hidden preview. */
  view: { zoom?: ZoomPreference }
}) {
  const { metadata, revoke } = resource
  const [offset, setOffset] = useState(initialLine ?? 1)
  const [revision, setRevision] = useState(0)
  const [page, setPage] = useState<WorkspaceFileTextPage>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<Error>()
  const [nativeError, setNativeError] = useState<Error>()
  const [rawBytes, setRawBytes] = useState<string>()
  const [reloading, setReloading] = useState(false)
  const [source, setSource] = useState<{ version: string; bytes: number | undefined; revision: number }>()
  const settled = useRef<string | undefined>(undefined)
  const denied = metadata.accessDenied || isWorkspaceAccessFailure(error) || isWorkspaceAccessFailure(nativeError)
  // A retained page or binary read keeps its own source version and size
  // estimate while the resource reports a changed successor, so a revalidation
  // publication cannot re-read the already displayed content.
  const retained = metadata.value?.changed === true && source?.revision === revision
  const version = retained ? source.version : metadata.value?.version
  const byteEstimate = retained ? source.bytes : metadata.value?.bytes
  const imageType = imageMime(request.path)
  useEffect(() => {
    if (denied) { setPage(undefined); setRawBytes(undefined); setSource(undefined); settled.current = undefined; return }
    // The user's metadata reload owns this transition: while its stat is open,
    // the still-old snapshot cannot authorize a new content read.
    if (reloading || metadata.status !== 'live') { setPending(false); return }
    if (version === undefined) return
    const key = `${version}:${String(offset)}:${String(revision)}`
    if (settled.current === key) return
    const abort = new AbortController()
    const isCancelled = (): boolean => abort.signal.aborted
    setPending(true)
    setError(undefined)
    setNativeError(undefined)
    // Image extensions read bytes directly: a text-readable payload such as SVG
    // must still render as an image, not as source text.
    const loadBytes = async (): Promise<void> => {
      if (readBytes === undefined || byteEstimate === undefined) return
      try {
        const bytes = await readBytes({ resource: request, offset: 0, length: byteEstimate, version }, abort.signal)
        if (isCancelled()) return
        settled.current = key
        setRawBytes(bytes.bytes)
        setPage(undefined)
        setSource({ version, bytes: byteEstimate, revision })
        setError(undefined)
      } catch (byteCause: unknown) {
        if (isCancelled()) return
        const byteFailure = byteCause instanceof Error ? byteCause : new Error(String(byteCause))
        settled.current = key
        setError(byteFailure)
        if (isWorkspaceAccessFailure(byteFailure)) revoke(byteFailure.message)
      }
    }
    const finish = () => { if (!isCancelled()) setPending(false) }
    if (imageType !== undefined && readBytes !== undefined && byteEstimate !== undefined) {
      void loadBytes().finally(finish)
      return () => { abort.abort() }
    }
    void read({ resource: request, offset, version }, abort.signal).then((value) => {
      if (isCancelled()) return
      settled.current = key
      setRawBytes(undefined)
      setPage(value)
      setSource({ version, bytes: byteEstimate, revision })
    }, async (cause: unknown) => {
      if (isCancelled()) return
      const failure = cause instanceof Error ? cause : new Error(String(cause))
      const code = (failure as { code?: unknown }).code
      if (code === 'workspace-file/not-text' && readBytes !== undefined && byteEstimate !== undefined) {
        await loadBytes()
        return
      }
      settled.current = key
      setError(failure)
      if (isWorkspaceAccessFailure(failure)) revoke(failure.message)
    }).finally(finish)
    return () => { abort.abort() }
  }, [denied, version, request, offset, read, readBytes, revision, revoke, byteEstimate, reloading, imageType, metadata.status])
  const changePage = (next: number): void => {
    // Repeating a failed read needs a fresh key while the displayed page stays put.
    if (next === offset) setRevision(value => value + 1)
    else setOffset(next)
  }
  const reload = async (): Promise<void> => {
    setReloading(true)
    setError(undefined)
    setNativeError(undefined)
    try {
      if (!await resource.reload()) return
      setError(undefined)
      setRevision(value => value + 1)
    } finally {
      setReloading(false)
    }
  }
  const changed = metadata.value?.changed === true || (source !== undefined && source.version !== metadata.value?.version)
  /* v8 ignore next -- CSS modules always provide this generated class in a built client. */
  const previewClass = css.filePreview ?? ''
  const failure = nativeError ?? error ?? metadata.error
  const [, bumpZoom] = useReducer((version: number) => version + 1, 0)
  const preference = view.zoom ?? FIT_WIDTH
  const lifetime = useMemo(() => new AbortController(), [])
  useEffect(() => () => { lifetime.abort() }, [lifetime])
  const setZoomPreference = (next: ZoomPreference): void => {
    view.zoom = next
    bumpZoom()
  }
  const image = rawBytes !== undefined && imageType !== undefined && !denied
  const binary = rawBytes !== undefined && imageType === undefined && !denied
  const tooLarge = error !== undefined && 'code' in error && error.code === 'workspace-file/too-large'
  const nativeActions: readonly ('open' | 'reveal')[] = supportsDesktopDocument(request.path) ? ['open', 'reveal'] : ['reveal']
  const zoomSection = image ? ` ${css.filePreviewZoom ?? ''}` : ''
  return (
    <section aria-label={request.path} className={previewClass + zoomSection}>
      <WorkspacePreviewActions close={close} reload={reload} onDownload={onDownload} onSaveToDocuments={onSaveToDocuments}
        disabled={pending || metadata.status === 'loading' || denied || reloading} denied={denied}
        hasContent={page !== undefined || rawBytes !== undefined} failure={failure} message={failure?.message} labels={labels}>
        {page !== undefined && (
          <>
            <Button size="sm" disabled={pending || changed || denied || page.offset <= 1}
              onClick={() => { changePage(Math.max(1, page.offset - page.limit)) }}>
              {labels.previous}
            </Button>
            <Button size="sm" disabled={pending || changed || denied || page.eof}
              onClick={() => { changePage(page.offset + page.limit) }}>
              {labels.next}
            </Button>
          </>
        )}
      </WorkspacePreviewActions>
      {changed && !denied && <p role="status" data-workspace-file-changed>{labels.changed}</p>}
      {(pending || metadata.status === 'loading') && page === undefined && <p role="status">{labels.loading}</p>}
      {image && (
        <PreviewImage key={source?.version ?? version ?? ''} path={request.path} bytes={rawBytes} mediaType={imageType}
          preference={preference} onPreference={setZoomPreference} labels={zoomLabels}
          status={labels.loading} failure={labels.imageFailed} alt={labels.imageAlt}
          signal={lifetime.signal} />
      )}
      {!denied && metadata.status === 'live' && (binary || tooLarge) && (nativeOpen !== undefined || onDownload !== undefined || onSaveToDocuments !== undefined) && (
        <div className={css.filePreviewActions}>
          {onDownload !== undefined && labels.download !== undefined && (
            <Button size="sm" onClick={() => { void onDownload() }}>
              <IconDownloadOutline16 size={14} />
              {labels.download}
            </Button>
          )}
          {onSaveToDocuments !== undefined && labels.saveToDocuments !== undefined && (
            <Button size="sm" onClick={onSaveToDocuments}>
              <IconBrowseOutline16 size={14} />
              {labels.saveToDocuments}
            </Button>
          )}
          {nativeOpen !== undefined && nativeActions.map(action => <Button key={action} size="sm" onClick={() => {
            setNativeError(undefined)
            void nativeOpen(action).catch((cause: unknown) => {
              setNativeError(cause instanceof Error ? cause : new Error(String(cause)))
            })
          }}>{action === 'open' ? labels.openNative : labels.revealOriginal}</Button>)}
        </div>
      )}
      {binary && (
        <pre className={css.filePreviewText} data-workspace-file-bytes>
          {labels.binary}{'\n'}{rawBytes}
        </pre>
      )}
      {!denied && metadata.value !== undefined && page !== undefined && rawBytes === undefined && (
        /\.(?:[cm]?[jt]sx?|json|py|css)$/iu.test(request.path)
          ? <Suspense fallback={<pre className={css.filePreviewText} data-workspace-file-preview>{page.text}</pre>}>
            <SourcePage className={css.filePreviewText} path={request.path} text={page.text} offset={page.offset} />
          </Suspense>
          : <pre className={css.filePreviewText} data-workspace-file-preview>{page.text}</pre>
      )}
    </section>
  )
}

/** Decoded image bytes inside a shared zoom viewport at their intrinsic aspect ratio. */
function PreviewImage({ path, bytes, mediaType, preference, onPreference, labels, status, failure, alt, signal }: {
  readonly path: string
  readonly bytes: string
  readonly mediaType: string
  readonly preference: ZoomPreference
  readonly onPreference: (preference: ZoomPreference) => void
  readonly labels: ZoomLabels
  readonly status: string
  readonly failure: string
  readonly alt: (name: string) => string
  readonly signal: AbortSignal
}): ReactNode {
  const name = path.replaceAll('\\', '/').split('/').pop() ?? path
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [width, setWidth] = useState<number>()
  return <ZoomViewport preference={preference} intrinsicWidth={width} horizontalInset={24}
    labels={labels} signal={signal} onPreference={onPreference}>
    <div className={css.filePreviewImageFrame} data-image-preview>
      {state === 'loading' && <p role="status">{status}</p>}
      {state === 'failed' && <p role="alert">{failure}</p>}
      <div className={`${css.filePreviewImageSurface} ${zoomSurfaceClass}`} data-document-zoom-surface
        style={{ '--document-zoom-width': `${width ?? 0}px` } as CSSProperties}
        hidden={state !== 'ready'}>
        <img className={css.filePreviewImage} src={`data:${mediaType};base64,${bytes}`} alt={alt(name)}
          data-workspace-file-image decoding="async" draggable={false} referrerPolicy="no-referrer"
          onLoad={(event) => { setWidth(event.currentTarget.naturalWidth); setState('ready') }}
          onError={() => { setState('failed') }} />
      </div>
    </div>
  </ZoomViewport>
}
