import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { IconBrowseOutline16, IconCloseOutline16, IconDownloadOutline16 } from './icons/index.tsx'
import { useModalLayer } from './useModalLayer.ts'
import css from './ImageLightbox.module.css'

/** Lightbox strings the owner resolves from its own locale namespace. */
export interface ImageLightboxLabels {
  /** Accessible name of the preview dialog. */
  dialog: string
  /** Accessible label of the close control. */
  close: string
  /** Optional accessible label of the download button. */
  download?: string | undefined
  /** Optional accessible label of the Save to My Documents button. */
  saveToDocuments?: string | undefined
  /** Optional accessible label of the zoom-in button. */
  zoomIn?: string | undefined
  /** Optional accessible label of the zoom-out button. */
  zoomOut?: string | undefined
  /** Optional accessible label of the reset-zoom button. */
  zoomReset?: string | undefined
}

const MIN_SCALE = 0.5
const MAX_SCALE = 3
const SCALE_STEP = 0.5

/**
 * Document-level original-image preview opened by clicking a thumbnail.
 * Closes on Escape, backdrop press, or the close control, and restores focus
 * to the opener on unmount. Rendered through a body portal: an opener inside
 * a transformed or filtered ancestor would otherwise trap the fixed backdrop
 * in that ancestor's box instead of covering the viewport.
 *
 * @param props.src - the original image URL.
 * @param props.alt - the image's alt text.
 * @param props.labels - dialog, zoom, download, save, and close-control strings.
 * @param props.onClose - dismiss callback owned by the opener.
 * @param props.onDownload - optional download handler for the previewed image.
 * @param props.onSaveToDocuments - optional Save to My Documents handler.
 * @returns the modal preview dialog.
 */
export function ImageLightbox({ src, alt, labels, onClose, onDownload, onSaveToDocuments }: {
  src: string
  alt: string
  labels: ImageLightboxLabels
  onClose: () => void
  onDownload?: (() => void) | undefined
  onSaveToDocuments?: (() => void) | undefined
}) {
  const dialog = useRef<HTMLDivElement | null>(null)
  const [scale, setScale] = useState(1)
  useModalLayer(dialog, true, onClose)

  useEffect(() => { setScale(1) }, [src])

  const showZoom = labels.zoomIn !== undefined && labels.zoomOut !== undefined
  const zoomOut = (): void => { setScale(current => Math.max(MIN_SCALE, Number((current - SCALE_STEP).toFixed(2)))) }
  const zoomIn = (): void => { setScale(current => Math.min(MAX_SCALE, Number((current + SCALE_STEP).toFixed(2)))) }
  const zoomReset = (): void => { setScale(1) }

  return createPortal(
    <div
      className={css.backdrop}
      ref={dialog}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={labels.dialog}
    >
      <div className={css.mask} aria-hidden="true" onMouseDown={onClose} />
      <img
        className={css.image}
        src={src}
        alt={alt}
        referrerPolicy="no-referrer"
        style={scale === 1 ? undefined : { transform: `scale(${scale})` }}
      />
      {/* Close stays first in DOM order so useModalLayer's initial focus lands on
          it; CSS row-reverse places it visually at the far right of the bar. */}
      <div className={css.toolbar}>
        <button type="button" className={css.close} aria-label={labels.close} title={labels.close} onClick={onClose}>
          <IconCloseOutline16 size={16} />
        </button>
        {onSaveToDocuments !== undefined && labels.saveToDocuments !== undefined && (
          <button
            type="button"
            className={css.toolButton}
            aria-label={labels.saveToDocuments}
            title={labels.saveToDocuments}
            onClick={onSaveToDocuments}
          >
            <IconBrowseOutline16 size={16} />
          </button>
        )}
        {onDownload !== undefined && labels.download !== undefined && (
          <button
            type="button"
            className={css.toolButton}
            aria-label={labels.download}
            title={labels.download}
            onClick={onDownload}
          >
            <IconDownloadOutline16 size={16} />
          </button>
        )}
        {showZoom && (
          <div className={css.zoomGroup}>
            <button
              type="button"
              className={css.zoomButton}
              aria-label={labels.zoomOut}
              title={labels.zoomOut}
              disabled={scale <= MIN_SCALE}
              onClick={zoomOut}
            >
              −
            </button>
            <button
              type="button"
              className={css.zoomReset}
              aria-label={labels.zoomReset ?? `${Math.round(scale * 100)}%`}
              title={labels.zoomReset}
              disabled={scale === 1}
              onClick={zoomReset}
            >
              {Math.round(scale * 100)}%
            </button>
            <button
              type="button"
              className={css.zoomButton}
              aria-label={labels.zoomIn}
              title={labels.zoomIn}
              disabled={scale >= MAX_SCALE}
              onClick={zoomIn}
            >
              +
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
