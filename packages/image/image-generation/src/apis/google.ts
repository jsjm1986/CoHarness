/** Google Gemini native image output (`generateContent`). */

import {
  base64Of, endpointURL, isRecord, nearestRatio, nearestTier, parseSize, records, text, type ImageApiDefinition,
} from './shared.ts'

const RATIOS = ['1:1', '1:4', '4:1', '1:8', '8:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'] as const

/** Finish reasons of a normal answer; every other one explains a missing image. */
const NORMAL_FINISH: ReadonlySet<string> = new Set(['STOP', 'MAX_TOKENS'])

/** Gemini `generateContent`, on Google's endpoint or a gateway that serves the same path. */
export const google: ImageApiDefinition = {
  transparent: true,
  endpoint: (baseURL, model) =>
    endpointURL(baseURL, `v1beta/models/${encodeURIComponent(model.replace(/^models\//u, ''))}:generateContent`, /(?:\/v1(?:beta|alpha)?)?(?:\/openai)?$/u),
  body(_model, input) {
    const size = parseSize(input.size)
    const aspectRatio = size && nearestRatio(size, RATIOS)
    const imageSize = size && nearestTier(size, ['512', '1K', '2K', '4K'])
    const imageConfig = {
      ...aspectRatio === undefined ? {} : { aspectRatio },
      ...imageSize === undefined ? {} : { imageSize },
      ...input.background === undefined ? {} : { background: 'TRANSPARENT' },
    }
    return {
      contents: [{ role: 'user', parts: [{ text: input.prompt }] }],
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'], ...Object.keys(imageConfig).length === 0 ? {} : { imageConfig } },
    }
  },
  attach: (body, images) => ({
    ...body,
    contents: records(body['contents']).map(content => ({
      ...content,
      parts: [...records(content['parts']), ...images.map(image => ({ inlineData: { mimeType: image.ref.mediaType, data: base64Of(image) } }))],
    })),
  }),
  // Google refuses an API key sent as a bearer token.
  authorize: (headers, apiKey) => { headers.set('x-goog-api-key', apiKey) },
  read(payload) {
    const [candidate] = records(payload['candidates'])
    const parts = isRecord(candidate?.['content']) ? records(candidate['content']['parts']) : []
    // A thinking model may first return draft images marked as thoughts.
    for (const part of parts.filter(entry => entry['thought'] !== true)) {
      const inline = part['inlineData'] ?? part['inline_data']
      const data = isRecord(inline) ? text(inline['data']) : undefined
      if (data !== undefined) return { base64: data }
    }
    const feedback = payload['promptFeedback']
    const blocked = isRecord(feedback) ? text(feedback['blockReason']) : undefined
    const finish = text(candidate?.['finishReason'])
    return {
      failure: blocked ?? text(candidate?.['finishMessage'])
        ?? (finish === undefined || NORMAL_FINISH.has(finish) ? parts.map(part => text(part['text'])).find(Boolean) : finish),
    }
  },
}
