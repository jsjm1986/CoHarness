/** Browser attachment plugin: fills conversation's composer and message-image slots. */
import { observeUserDocSave, type ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-trajectory/client'
import { ComposerAttachments } from './ComposerAttachments.tsx'
import { MessageImages, type ImageSaveInjected } from './MessageImages.tsx'

/** Slot registry required by this presentation plugin. */
export const inject = ['slots']

/** Register attachment presentation without exporting React components as package values. */
export function apply(ctx: ClientContext): void {
  const canSaveToDocuments = observeUserDocSave(ctx)
  const imageSaveInject = (): ImageSaveInjected => ({
    hooks: { canSaveToDocuments },
    saveToDocuments: ({ src, fileName, mediaType }) => {
      ctx.get('userDocSave')?.open({ kind: 'url', url: src, fileName, mediaType })
    },
  })
  ctx.slots.inject('conversation.input.attachments', () => ctx.slots.register({
    name: 'conversation.input.attachments',
    locale: 'conversation',
    inject: imageSaveInject,
  }, ComposerAttachments))
  ctx.slots.inject('conversation.message.images', () => ctx.slots.register({
    name: 'conversation.message.images',
    locale: 'conversation',
    inject: imageSaveInject,
  }, MessageImages))
  // The details panel's sibling seat renders the same gallery for a read_image
  // tool result; slot names are global, so it cannot reuse the chat slot name.
  ctx.slots.inject('conversation.details.images', () => ctx.slots.register({
    name: 'conversation.details.images',
    locale: 'conversation',
    inject: imageSaveInject,
  }, MessageImages))
  ctx.slots.inject('conversation.trajectory.images', () => ctx.slots.register({
    name: 'conversation.trajectory.images',
    locale: 'conversation',
    inject: imageSaveInject,
  }, MessageImages))
}
