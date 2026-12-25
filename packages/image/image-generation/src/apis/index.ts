/** Every supported image request format, and the choice of one for a route. */

import type { LlmImageApi } from '@deepseek-ai/dsh-llm'
import { openRouter, seedream, siliconFlow, xAI } from './compatible.ts'
import { dashScope, flux, miniMax } from './dedicated.ts'
import { google } from './google.ts'
import { openAIChat, openAIImages, openAIResponses } from './openai.ts'
import type { ImageApiDefinition } from './shared.ts'

/** Request formats by configured name. */
export const IMAGE_APIS: Readonly<Record<LlmImageApi, ImageApiDefinition>> = {
  'openai-images': openAIImages,
  'openai-chat': openAIChat,
  'openai-responses': openAIResponses,
  'google': google,
  'openrouter': openRouter,
  'seedream': seedream,
  'dashscope': dashScope,
  'minimax': miniMax,
  'siliconflow': siliconFlow,
  'xai': xAI,
  'flux': flux,
}

/** Providers recognized by the host of their public endpoint. */
const HOST_APIS: readonly (readonly [RegExp, LlmImageApi])[] = [
  [/(?:^|\.)googleapis\.com$/u, 'google'],
  [/(?:^|\.)openrouter\.ai$/u, 'openrouter'],
  [/(?:^|\.)(?:volces|bytepluses)\.com$/u, 'seedream'],
  [/^dashscope[^.]*\.aliyuncs\.com$|\.maas\.aliyuncs\.com$/u, 'dashscope'],
  [/(?:^|\.)minimaxi?\.(?:io|com|cn|chat)$/u, 'minimax'],
  [/(?:^|\.)siliconflow\.(?:cn|com)$/u, 'siliconflow'],
  [/(?:^|\.)(?:x\.ai|grok\.com)$/u, 'xai'],
  [/(?:^|\.)bfl\.(?:ai|ml)$/u, 'flux'],
]

/** Connection facts that decide the request format. */
export interface ImageApiSelection {
  /** Format set on the model; it always wins. */
  readonly configured?: LlmImageApi | undefined
  /** Conversation protocol of the route. */
  readonly protocol: string
  /** Base URL of the route. */
  readonly baseURL: string
  /** Model id. */
  readonly model: string
}

/**
 * Choose the request format of one image model: the configured one, then the
 * provider that owns the endpoint, then the way gateways usually serve the
 * model family, and the OpenAI Images API for everything else.
 * @param selection - configured format and connection facts.
 * @returns the format to use.
 */
export function resolveImageApi(selection: ImageApiSelection): LlmImageApi {
  const { configured, protocol, baseURL, model } = selection
  if (configured !== undefined) return configured
  const { hostname } = new URL(baseURL)
  const owned = HOST_APIS.find(([host]) => host.test(hostname))?.[1]
  if (owned !== undefined) return owned
  if (protocol === 'google-generative-ai') return 'google'
  if (/gemini|nano-?banana/iu.test(model)) return 'openai-chat'
  // On a Responses route, a model that is not an image model itself calls the image tool.
  if (protocol === 'openai-responses' && !/image|dall-e/iu.test(model)) return 'openai-responses'
  return 'openai-images'
}
