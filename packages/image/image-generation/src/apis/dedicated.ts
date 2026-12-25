/** Providers with their own request structure: Alibaba DashScope, MiniMax, and Black Forest Labs FLUX. */

import {
  base64Of, dataURL, endpointURL, isRecord, nearestRatio, nearestTier, parseSize, pixelSize, records, text,
  type ImageApiDefinition, type JsonObject,
} from './shared.ts'

/** Qwen-Image and Wan through DashScope's synchronous multimodal endpoint. */
export const dashScope: ImageApiDefinition = {
  transparent: false,
  endpoint: baseURL => endpointURL(baseURL, 'api/v1/services/aigc/multimodal-generation/generation', /\/(?:compatible-mode\/v1|api\/v1)$/u),
  body(model, input) {
    const size = parseSize(input.size)
    // Wan names tiers itself; Qwen-Image takes only pixels, up to 2048*2048.
    const named = size !== undefined && size.ratio === undefined && /^wan/iu.test(model) ? nearestTier(size, ['1K', '2K', '4K']) : undefined
    const dimensions = size && pixelSize(size, { tier: '1K', multiple: 16, maxPixels: 2048 * 2048 })
    return {
      model,
      input: { messages: [{ role: 'user', content: [{ text: input.prompt }] }] },
      // Wan bills four images when the count is absent.
      parameters: { n: 1, ...dimensions === undefined ? {} : { size: named ?? `${String(dimensions.width)}*${String(dimensions.height)}` } },
    }
  },
  attach(body, images) {
    const input = body['input'] as JsonObject
    return {
      ...body,
      input: {
        messages: records(input['messages']).map(message => ({
          ...message, content: [...images.map(image => ({ image: dataURL(image) })), ...records(message['content'])],
        })),
      },
    }
  },
  read(payload) {
    const output = isRecord(payload['output']) ? payload['output'] : {}
    const parts = records(output['choices']).flatMap(choice => isRecord(choice['message']) ? records(choice['message']['content']) : [])
    const url = parts.map(part => text(part['image'])).find(Boolean)
    return url === undefined ? { failure: parts.map(part => text(part['text'])).find(Boolean) ?? text(payload['message']) } : { url }
  },
}

/** MiniMax `image_generation`; a reference image is the character to keep. */
export const miniMax: ImageApiDefinition = {
  transparent: false,
  maxReferences: 1,
  endpoint: baseURL => endpointURL(baseURL, 'v1/image_generation', /\/v1$/u),
  body(model, input) {
    const size = parseSize(input.size)
    const ratio = size && nearestRatio(size, ['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16', '21:9'])
    return {
      model,
      prompt: input.prompt,
      n: 1,
      response_format: 'base64',
      ...size?.pixels === undefined ? ratio === undefined ? {} : { aspect_ratio: ratio } : size.pixels,
    }
  },
  attach: (body, images) => ({ ...body, subject_reference: images.map(image => ({ type: 'character', image_file: dataURL(image) })) }),
  read(payload) {
    const data = isRecord(payload['data']) ? payload['data'] : {}
    const first = (value: unknown): string | undefined => Array.isArray(value) ? value.map(text).find(Boolean) : undefined
    const base64 = first(data['image_base64'])
    if (base64 !== undefined) return { base64 }
    const url = first(data['image_urls'])
    if (url !== undefined) return { url }
    // Failures arrive with HTTP 200 and a status inside the reply.
    return { failure: isRecord(payload['base_resp']) ? text(payload['base_resp']['status_msg']) : undefined }
  },
}

/** Job states in which FLUX is still working. */
const FLUX_WORKING: ReadonlySet<unknown> = new Set(['Pending', 'Reasoning', 'Generating'])

/** Black Forest Labs FLUX: the model is part of the path, and the image is collected from a job. */
export const flux: ImageApiDefinition = {
  transparent: false,
  maxReferences: 8,
  endpoint: (baseURL, model) => endpointURL(baseURL, `v1/${encodeURIComponent(model)}`, /\/v1$/u),
  body(model, input) {
    const size = parseSize(input.size)
    // Kontext and Ultra take a ratio; the other models take pixels.
    const ratio = size && /kontext|ultra/iu.test(model) ? nearestRatio(size, ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '9:21', '21:9']) : undefined
    return {
      prompt: input.prompt,
      output_format: 'png',
      ...size === undefined || /kontext|ultra/iu.test(model)
        ? ratio === undefined ? {} : { aspect_ratio: ratio }
        : pixelSize(size, { tier: '1K', multiple: 32, maxPixels: 2048 * 2048 }),
    }
  },
  attach: (body, images) => ({
    ...body, ...Object.fromEntries(images.map((image, index) => [index === 0 ? 'input_image' : `input_image_${String(index + 1)}`, base64Of(image)])),
  }),
  authorize: (headers, apiKey) => { headers.set('x-key', apiKey) },
  read(payload) {
    const poll = text(payload['polling_url'])
    if (poll !== undefined) return { poll }
    const { status, result } = payload
    if (FLUX_WORKING.has(status)) return { poll: undefined }
    const url = isRecord(result) ? text(result['sample']) : undefined
    return url === undefined ? { failure: text(status) } : { url }
  },
}
