/** Images of a finished Turn, shown with its reply because the Turn's process folds away. */
import { useEffect, useMemo } from 'react'
import type { PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { GeneratedImage, type GeneratedImageActions } from './GeneratedImage.tsx'
import type { createShownCallsStore } from './turn-images.ts'
import css from './GeneratedImage.module.css'

/** Full props of the Turn tail entry. */
export type TurnImagesProps = PropsRuntime<'conversation.chat.turnTail'> & PropsLocale<'imageGeneration'> & GeneratedImageActions
  & PropsStore<ReturnType<typeof createShownCallsStore>>

/**
 * Render the Turn's images above its reply actions.
 * @param props - closing Turn, session image actions, and copy.
 * @returns the image group, or null for a Turn without images.
 */
export function TurnImages({ turn, seq, loadImage, saveToDocuments, actions, t }: TurnImagesProps) {
  const all = turn.data.get('generatedImages')?.images
  const images = useMemo(() => all?.filter(image => image.seq < seq) ?? [], [all, seq])
  useEffect(() => { if (images.length > 0) actions.shown(images.map(image => image.callId)) }, [actions, images])
  if (images.length === 0) return null
  return <div className={css.grid} data-generated-images data-several={images.length > 1 || undefined}>
    {images.map(({ callId, attachment }) =>
      <GeneratedImage key={callId} attachment={attachment} loadImage={loadImage} saveToDocuments={saveToDocuments} t={t} />)}
  </div>
}
