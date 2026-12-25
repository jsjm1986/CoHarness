/** One generated image with its loading, retry, and full-size states. */
import { useCallback, useEffect, useState } from 'react'
import { downloadBlob, safeDownloadFilename } from '@deepseek-ai/dsh-client-runtime/client'
import { ImageLightbox } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment/types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import css from './GeneratedImage.module.css'

/** Session-bound image actions injected by the plugin. */
export interface GeneratedImageActions {
  /**
   * Load one image of this session.
   * @param attachment - durable image reference.
   * @returns a browser URL owned by the conversation.
   */
  readonly loadImage: (attachment: ImageAttachmentRef) => Promise<string>
  /** Open the Save to My Documents dialog; absent when the deployment has no document library. */
  readonly saveToDocuments?: ((image: { url: string; fileName: string; mediaType: string }) => void) | undefined
}

/**
 * Render a generated image at reading size; clicking opens the full-size preview.
 * @param props - image reference, session actions, and copy.
 * @returns the image, its loading box, or a retry control.
 */
export function GeneratedImage({ attachment, loadImage, saveToDocuments, t }: GeneratedImageActions & {
  attachment: ImageAttachmentRef
  t: TranslateNS<'imageGeneration'>
}) {
  const [url, setUrl] = useState<string>()
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const close = useCallback(() => { setOpen(false) }, [])
  useEffect(() => {
    let live = true
    setFailed(false)
    loadImage(attachment).then((next) => { if (live) setUrl(next) }, () => { if (live) setFailed(true) })
    return () => { live = false }
  }, [attachment, loadImage, attempt])
  const name = attachment.name ?? t('image.name')
  const fileName = safeDownloadFilename(name, t('image.name'), attachment.mediaType.replace('image/', '').replace('jpeg', 'jpg'))
  const box = { aspectRatio: `${String(attachment.width)} / ${String(attachment.height)}`, width: attachment.width }
  if (failed) {
    return <button type="button" className={css.frame} style={box} data-state="failed" onClick={() => { setAttempt(value => value + 1) }}>
      <span className={css.note}>{t('image.retry')}</span>
    </button>
  }
  if (url === undefined) return <div className={css.frame} style={box} data-state="loading" role="status"><span className={css.note}>{t('image.loading')}</span></div>
  return <>
    <button type="button" className={css.frame} style={box} title={t('image.open')} aria-label={`${t('image.open')}: ${name}`} onClick={() => { setOpen(true) }}>
      <img className={css.image} src={url} alt={name} />
    </button>
    {open && <ImageLightbox
      src={url}
      alt={name}
      labels={{
        dialog: t('image.preview'), close: t('image.close'), download: t('image.download'), saveToDocuments: t('image.saveToDocuments'),
        zoomIn: t('image.zoomIn'), zoomOut: t('image.zoomOut'), zoomReset: t('image.zoomReset'),
      }}
      onClose={close}
      onDownload={() => { void fetch(url).then(response => response.blob()).then((blob) => { downloadBlob(blob, fileName) }) }}
      onSaveToDocuments={saveToDocuments === undefined
        ? undefined
        : () => { saveToDocuments({ url, fileName, mediaType: attachment.mediaType }) }}
    />}
  </>
}
