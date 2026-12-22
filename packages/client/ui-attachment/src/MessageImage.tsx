import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { downloadBlob, safeDownloadFilename, triggerBrowserDownload } from '@deepseek-ai/dsh-client-runtime/client'
import { ImageLightbox } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ImageLightboxLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './MessageImage.module.css'

/** Payload handed to a Save to My Documents handler for one previewed image. */
export interface ImageSaveTarget {
  readonly src: string
  readonly fileName: string
  readonly mediaType: string
}

const IMAGE_EXTENSIONS: Record<ImageAttachmentRef['mediaType'], string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/**
 * Download an image URL locally, fetching bytes first so `blob:` URLs keep
 * their intended filename and falling back to an anchor click if fetch fails.
 * @param src - preview or durable image URL.
 * @param fileName - suggested download filename.
 */
export async function downloadImageUrl(src: string, fileName: string): Promise<void> {
  try {
    const response = await fetch(src)
    if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
    downloadBlob(await response.blob(), fileName)
  } catch {
    // Cross-origin image hosts without CORS still allow direct anchor download.
    triggerBrowserDownload(src, fileName)
  }
}

function imageFileMeta(spec: MessageImageSpec): { readonly fileName: string; readonly mediaType: string } {
  if ('attachment' in spec) {
    const ext = IMAGE_EXTENSIONS[spec.attachment.mediaType]
    const raw = spec.attachment.name ?? `image-${String(spec.attachment.attachmentId).slice(0, 16)}`
    return { fileName: safeDownloadFilename(raw, 'image', ext), mediaType: spec.attachment.mediaType }
  }
  return {
    fileName: safeDownloadFilename(spec.preview.name ?? '', 'image', 'png'),
    mediaType: 'image/png',
  }
}

/** Loads a session-authorized durable image URL and may expose a cached URL synchronously. */
export type ImageLoader = ((attachment: ImageAttachmentRef) => Promise<string>) & {
  peek?: (attachment: ImageAttachmentRef) => string | undefined
}

/** One gallery entry: a durable admitted reference, or a local submission preview. */
export type MessageImageSpec =
  | { readonly attachment: ImageAttachmentRef }
  | {
    readonly preview: {
      readonly url: string
      readonly name?: string
      readonly width?: number
      readonly height?: number
    }
  }

/** Message-image strings the owner resolves from its own locale namespace. */
export interface MessageImageLabels {
  /** Fallback display name for an unnamed image. */
  image: string
  /** Thumbnail tooltip inviting the original-image preview. */
  open: string
  /** Accessible thumbnail label; receives the image's display name. */
  openNamed: (label: string) => string
  /** Loading placeholder shown until bytes resolve. */
  loading: string
  /** Retry-control label shown when the load fails. */
  loadFailed: string
  /** Lightbox strings forwarded to the opened preview. */
  lightbox: ImageLightboxLabels
}

/** Display box for a lone image (DeepSeek Chat rule): long edge 240px with
 * the rendered aspect ratio clamped to [0.25, 4] — the overflow is cropped by
 * `object-fit: cover` — and never upscaled past the image's natural size. The
 * crop anchor keeps the top of very tall images and the left of very wide
 * ones, where the informative content usually starts. */
function singleFit(
  dimensions: { readonly width: number; readonly height: number },
): { width: number; height: number; objectPosition: string } {
  const natural = dimensions.width / dimensions.height
  const ratio = Math.min(4, Math.max(0.25, natural))
  const box = ratio >= 1 ? { width: 240, height: 240 / ratio } : { width: 240 * ratio, height: 240 }
  const scale = Math.min(1, dimensions.width / box.width, dimensions.height / box.height)
  return {
    width: Math.max(1, Math.round(box.width * scale)),
    height: Math.max(1, Math.round(box.height * scale)),
    objectPosition: natural < 0.25 ? 'center top' : natural > 4 ? 'left center' : 'center',
  }
}

/** Intrinsic dimensions for one gallery item, when available. */
function dimensionsOf(image: MessageImageSpec): { readonly width: number; readonly height: number } | undefined {
  if ('attachment' in image) return image.attachment
  return image.preview.width !== undefined && image.preview.height !== undefined
    ? { width: image.preview.width, height: image.preview.height }
    : undefined
}

/**
 * Compact history renderer with retryable loading and click-to-open original
 * preview. A lone image renders at its `singleFit` size; an image among
 * several renders as a fixed 64px square tile.
 *
 * @param props.attachment - the durable image reference to load and bound.
 * @param props.load - session-authorized URL loader.
 * @param props.variant - `single` for a message's lone image, `tile` otherwise.
 * @param props.labels - resolved strings (tooltip, loading, retry, lightbox).
 * @returns the bounded thumbnail button, or the retry control on failure.
 */
export function MessageImage({ image, attachment: legacyAttachment, load, variant, labels, onSaveToDocuments }: {
  image?: MessageImageSpec
  /** Legacy durable prop retained for direct consumers and existing fixtures. */
  attachment?: ImageAttachmentRef
  load: ImageLoader
  variant: 'single' | 'tile'
  labels: MessageImageLabels
  /** Optional Save to My Documents handler for the opened lightbox preview. */
  onSaveToDocuments?: ((target: ImageSaveTarget) => void) | undefined
}) {
  const spec: MessageImageSpec | undefined = image ?? (
    legacyAttachment === undefined ? undefined : { attachment: legacyAttachment }
  )
  const preview = spec !== undefined && 'preview' in spec ? spec.preview : undefined
  const attachment = spec !== undefined && 'attachment' in spec ? spec.attachment : undefined
  const [loaded, setLoaded] = useState<string | null>(() =>
    attachment === undefined ? null : (load.peek?.(attachment) ?? null))
  const [error, setError] = useState(false)
  const [open, setOpen] = useState(false)
  // Retry re-arms the one load effect below, so every attempt — first load or
  // retry — runs under the same liveness guard and the same reset.
  const [attempt, setAttempt] = useState(0)
  const request = useCallback(() => { setAttempt(a => a + 1) }, [])
  const close = useCallback(() => { setOpen(false) }, [])
  const dimensions = useMemo(() => spec === undefined ? undefined : dimensionsOf(spec), [spec])
  const fit = useMemo(() => {
    if (variant !== 'single') return undefined
    return dimensions === undefined
      ? { width: 240, height: 240, objectPosition: 'center' }
      : singleFit(dimensions)
  }, [dimensions, variant])

  useEffect(() => {
    if (attachment === undefined) return
    let live = true
    setError(false)
    setLoaded(load.peek?.(attachment) ?? null)
    void load(attachment).then((url) => { if (live) setLoaded(url) }).catch(() => { if (live) setError(true) })
    return () => { live = false }
  }, [attachment, load, attempt])

  if (spec === undefined) return null
  const src = preview?.url ?? loaded
  const label = (preview?.name ?? attachment?.name) ?? labels.image
  const meta = imageFileMeta(spec)
  if (error) return <button type="button" className={css.error} data-variant={variant} onClick={request}>{labels.loadFailed}</button>
  return (
    <>
      <button
        type="button"
        className={css.frame}
        data-variant={variant}
        style={fit === undefined ? undefined : { width: fit.width, height: fit.height }}
        title={labels.open}
        aria-label={labels.openNamed(label)}
        onClick={() => { if (src !== null) setOpen(true) }}
      >
        {src === null
          ? <span className={css.loading}>{labels.loading}</span>
          : <img src={src} alt={label} style={fit === undefined ? undefined : { objectPosition: fit.objectPosition }} />}
      </button>
      {open && src !== null && (
        <ImageLightbox
          src={src}
          alt={label}
          labels={labels.lightbox}
          onClose={close}
          onDownload={() => { void downloadImageUrl(src, meta.fileName) }}
          onSaveToDocuments={onSaveToDocuments === undefined
            ? undefined
            : () => { onSaveToDocuments({ src, fileName: meta.fileName, mediaType: meta.mediaType }) }}
        />
      )}
    </>
  )
}

/** Wrapping image group shared by user and assistant history: a lone image
 * renders large, several render as 64px square tiles (DeepSeek Chat rule). */
export function ImageGallery({ images, load, align, labels, onSaveToDocuments }: {
  images: readonly MessageImageSpec[]
  load: ImageLoader
  align: 'start' | 'end'
  labels: MessageImageLabels
  onSaveToDocuments?: ((target: ImageSaveTarget) => void) | undefined
}) {
  if (images.length === 0) return null
  const variant = images.length === 1 ? 'single' : 'tile'
  return (
    <div className={css.gallery} data-align={align}>
      {images.map((image, index) => (
        <MessageImage
          key={`${'attachment' in image ? image.attachment.attachmentId : image.preview.url}:${index}`}
          image={image}
          load={load}
          variant={variant}
          labels={labels}
          onSaveToDocuments={onSaveToDocuments}
        />
      ))}
    </div>
  )
}
