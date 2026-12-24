/** OpenAI formats: the Images API, image output of chat completions, and the Responses image tool. */

import type { ImageOutputOptions } from '../types.ts'
import {
  dataURL, endpointURL, isRecord, nearestRatio, nearestTier, parseSize, pixelSize, readImageList, records, text,
  type ImageApiDefinition, type ImageReply, type JsonObject,
} from './shared.ts'

/** Both edges are multiples of 16 and the area stays inside the documented GPT Image limit. */
const OPENAI_PIXELS = { tier: '1K', multiple: 16, maxPixels: 3840 * 2160 } as const

/** Ratios and tiers accepted by the image options that gateways pass to Gemini models. */
const CHAT_RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'] as const

function openAISize(value: string | undefined): string | undefined {
  const size = parseSize(value)
  if (size === undefined) return undefined
  const { width, height } = pixelSize(size, OPENAI_PIXELS)
  return `${String(width)}x${String(height)}`
}

/** Quality in the words of the model: older DALL·E and the CogView family name two levels, GLM-Image has only one. */
function openAIQuality(model: string, quality: ImageOutputOptions['quality']): string | undefined {
  if (quality === undefined || quality === 'auto' || /(?:^|\/)glm-image/iu.test(model)) return undefined
  return /(?:^|\/)(?:dall-e-3|cogview)/iu.test(model) ? quality === 'high' ? 'hd' : 'standard' : quality
}

/** Image options shared by the Images API and the Responses image tool. */
function imageOptions(model: string, options: ImageOutputOptions): JsonObject {
  const size = openAISize(options.size)
  const quality = openAIQuality(model, options.quality)
  return {
    ...size === undefined ? {} : { size },
    ...quality === undefined ? {} : { quality },
    ...options.background === undefined ? {} : { background: options.background },
  }
}

/** `images/generations`, and `images/edits` as a form when the request carries reference images. */
export const openAIImages: ImageApiDefinition = {
  transparent: true,
  endpoint: (baseURL, _model, edits) => endpointURL(baseURL, edits ? 'images/edits' : 'images/generations'),
  body: (model, input) => ({ model, prompt: input.prompt, n: 1, ...imageOptions(model, input) }),
  attach(body, images) {
    const form = new FormData()
    for (const [name, value] of Object.entries(body)) form.append(name, String(value))
    for (const [index, { data, ref }] of images.entries()) {
      const extension = ref.mediaType.slice('image/'.length)
      // Compatible servers read a single file from `image`; only several files use the array name.
      form.append(images.length === 1 ? 'image' : 'image[]', new Blob([Uint8Array.from(data)], { type: ref.mediaType }), `reference-${String(index + 1)}.${extension}`)
    }
    return form
  },
  read: readImageList,
}

/** Chat completions with image output, the usual way gateways serve Gemini image models. */
export const openAIChat: ImageApiDefinition = {
  transparent: false,
  endpoint: baseURL => endpointURL(baseURL, 'chat/completions'),
  body(model, input) {
    const size = parseSize(input.size)
    const ratio = size && nearestRatio(size, CHAT_RATIOS)
    const tier = size && nearestTier(size, ['1K', '2K', '4K'])
    return {
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: input.prompt }] }],
      modalities: ['image', 'text'],
      ...ratio === undefined && tier === undefined ? {} : {
        image_config: { ...ratio === undefined ? {} : { aspect_ratio: ratio }, ...tier === undefined ? {} : { image_size: tier } },
      },
    }
  },
  attach: (body, images) => ({ ...body, messages: withContent(body['messages'], images.map(image => ({ type: 'image_url', image_url: { url: dataURL(image) } }))) }),
  read(payload) {
    const message = records(payload['choices']).map(choice => choice['message']).find(isRecord)
    if (message === undefined) return readImageList(payload)
    const { content } = message
    for (const part of [...records(message['images']), ...records(content)]) {
      const address = part['image_url'] ?? part['imageUrl']
      const url = text(isRecord(address) ? address['url'] : address)
      if (url !== undefined) return { url }
    }
    return typeof content === 'string' ? imageInText(content) : { failure: records(content).map(part => text(part['text'])).find(Boolean) }
  },
}

/** The `image_generation` tool of the Responses API; the configured model is a chat model that calls it. */
export const openAIResponses: ImageApiDefinition = {
  transparent: true,
  endpoint: baseURL => endpointURL(baseURL, 'responses'),
  body: (model, input) => ({
    model,
    input: [{ role: 'user', content: [{ type: 'input_text', text: input.prompt }] }],
    tools: [{ type: 'image_generation', ...imageOptions(model, input) }],
    tool_choice: { type: 'image_generation' },
    store: false,
  }),
  attach: (body, images) => ({ ...body, input: withContent(body['input'], images.map(image => ({ type: 'input_image', image_url: dataURL(image) }))) }),
  read(payload) {
    const output = records(payload['output'])
    const result = output.filter(item => item['type'] === 'image_generation_call').map(item => text(item['result'])).find(Boolean)
    if (result !== undefined) return result.startsWith('data:') ? { url: result } : { base64: result }
    return { failure: output.flatMap(item => records(item['content'])).map(part => text(part['text']) ?? text(part['refusal'])).find(Boolean) }
  },
}

/** Add parts to the only message of a prepared request. */
function withContent(messages: unknown, parts: JsonObject[]): JsonObject[] {
  return records(messages).map(message => ({ ...message, content: [...records(message['content']), ...parts] }))
}

/** Find an image that a gateway wrote into the answer text as Markdown, a data URL, or a bare address. */
function imageInText(content: string): ImageReply {
  const found = /data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/iu.exec(content)?.[0]
    ?? /!\[[^\]]*\]\(\s*<?(https?:\/\/[^\s)>]+)/iu.exec(content)?.[1]
    ?? /https?:\/\/[^\s)>"']+\.(?:png|jpe?g|webp|gif)(?:\?[^\s)>"']*)?/iu.exec(content)?.[0]
  return found === undefined ? { failure: text(content) } : { url: found }
}
