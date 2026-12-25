import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-runtime/client'
import type { MessageImagesProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ImageGallery, type ImageSaveTarget } from '../MessageImage.tsx'
import { messageImageLabels } from './labels.ts'

/** Optional Save to My Documents bridge injected by the attachment plugin. */
export interface ImageSaveInjected {
  hooks: {
    canSaveToDocuments: ObservableSnapshot<boolean>
  }
  saveToDocuments: (target: ImageSaveTarget) => void
}

/** Historical message-image slot entry. */
export function MessageImages({
  images, loadImage, align, t, useCanSaveToDocuments, saveToDocuments,
}: MessageImagesProps & {
  useCanSaveToDocuments?: <S>(selector: (value: boolean) => S) => S
  saveToDocuments?: (target: ImageSaveTarget) => void
}) {
  const canSave = useCanSaveToDocuments?.(value => value) ?? (saveToDocuments !== undefined)
  return (
    <ImageGallery
      images={images}
      load={loadImage}
      align={align}
      labels={messageImageLabels(t)}
      onSaveToDocuments={canSave ? saveToDocuments : undefined}
    />
  )
}
