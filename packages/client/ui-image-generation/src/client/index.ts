/**
 * Generated images in the conversation, and the image-model choice. The Host
 * service owns the models a runtime may call; this plugin presents its results
 * and edits its settings namespace.
 */
import type { ClientContext, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
// Type-only: pulls the generated Remote API and ctx.remote merge through the Client assembly boundary.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: the Turn-tail slot and the conversation's session-authorized image URLs.
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: ctx.settingsScope.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { GeneratedImageActions } from './GeneratedImage.tsx'
import { GenerateImageRow } from './GenerateImageRow.tsx'
import { IMAGE_GENERATION_NS, ModelsFooter, PluginItem } from './ImageModelSettings.tsx'
import type { ImageGenerationSettings, ImageModelSettingsInjected } from './ImageModelSettings.tsx'
import { en, zh, type ImageGenerationKey } from './locales.ts'
import { ImageCatalogController } from './model-catalog.ts'
import { createShownCallsStore, TOOL_NAME, turnImagesDefinition } from './turn-images.ts'
import { TurnImages } from './TurnImages.tsx'

export type { ImageGenerationKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Generated-image and image-model copy. */
    imageGeneration: ImageGenerationKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'imageGeneration'

/** Services for the transcript entries, their images, the form, and copy. */
export const inject = ['slots', 'locale', 'conversation', 'conversationEvents', 'remote', 'remote.imageGeneration', 'settingsScope']

/**
 * Client plugin body: the tool row, the Turn's images, and both settings entries.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-image-generation: dictionaries')
  ctx.conversationEvents.register(turnImagesDefinition)

  const shownCalls = createShownCallsStore()
  const imageActions = (sessionId: SessionId): GeneratedImageActions => ({
    loadImage: attachment => ctx.conversation.resolveImage(sessionId, attachment),
    saveToDocuments: ctx.get('userDocSave') === undefined ? undefined : (image) => { ctx.get('userDocSave')?.open({ kind: 'url', ...image }) },
  })
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview', key: TOOL_NAME, locale: NS, store: shownCalls, inject: imageActions,
  }, GenerateImageRow))
  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail', id: '@deepseek-ai/dsh-client-ui-image-generation', order: 5, locale: NS, store: shownCalls, inject: imageActions,
  }, TurnImages))

  const settings = ctx.settingsScope.bind<ImageGenerationSettings>({ namespace: IMAGE_GENERATION_NS })
  const catalog = new ImageCatalogController(async () => {
    const result = await ctx.remote.imageGeneration.models()
    return result.ok ? result.value : undefined
  })
  // A new provider lists no models until its key is stored, which follows its settings.
  for (const event of ['llm/adapters-updated', 'settings/document-updated', 'credentials/reference-updated'] as const) {
    ctx.effect(() => ctx.remote.$forTarget().$on(event, catalog.invalidate), `ui-image-generation: ${event}`)
  }
  ctx.on('connection/reset', catalog.invalidate)
  const form = (): ImageModelSettingsInjected => ({
    hooks: { imageCatalog: catalog.state, imageSettings: settings },
    watchCatalog: catalog.watch,
    reloadCatalog: catalog.load,
    save: (field, value) => { void (value === undefined ? settings.unset(field) : settings.set(field, value)) },
  })
  ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
    name: 'settings.models.footer', id: 'image-generation', order: 10, locale: NS, inject: form,
  }, ModelsFooter))
  // The id names the Host row, so the Plugins page adds that row's state and switch.
  ctx.slots.inject('plugins.item', () => ctx.slots.register({
    name: 'plugins.item', id: 'image-generation', order: 55, label: () => ctx.locale.bind(NS)('settings.title'), locale: NS, inject: form,
  }, PluginItem))
}
