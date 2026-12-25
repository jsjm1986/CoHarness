/** Providers that keep the Images API reply but name sizes and reference images in their own JSON fields. */

import {
  dataURL, endpointURL, nearestRatio, nearestTier, parseSize, pixelSize, readImageList, type ImageApiDefinition,
} from './shared.ts'

/** OpenRouter's unified Images API. */
export const openRouter: ImageApiDefinition = {
  transparent: true,
  endpoint: baseURL => endpointURL(baseURL, 'images'),
  body(model, input) {
    const size = parseSize(input.size)
    const ratio = size && nearestRatio(size, ['1:1', '1:2', '2:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'])
    return {
      model,
      prompt: input.prompt,
      n: 1,
      ...size?.pixels === undefined
        ? { ...size?.tier === undefined ? {} : { resolution: size.tier }, ...ratio === undefined ? {} : { aspect_ratio: ratio } }
        : { size: `${String(size.pixels.width)}x${String(size.pixels.height)}` },
      ...input.quality === undefined || input.quality === 'auto' ? {} : { quality: input.quality },
      ...input.background === undefined ? {} : { background: input.background },
    }
  },
  attach: (body, images) => ({ ...body, input_references: images.map(image => ({ type: 'image_url', image_url: { url: dataURL(image) } })) }),
  read: readImageList,
}

/** Seedream on Volcengine Ark or BytePlus: one endpoint, with reference images as data URLs. */
export const seedream: ImageApiDefinition = {
  transparent: true,
  endpoint: baseURL => endpointURL(baseURL, 'images/generations'),
  body(model, input) {
    const size = parseSize(input.size)
    // Every Seedream version accepts the 2K area, while smaller and larger ones depend on the version.
    const dimensions = size?.ratio === undefined ? undefined : pixelSize(size, { tier: '2K', multiple: 16, maxPixels: 4096 * 4096 })
    return {
      model,
      prompt: input.prompt,
      ...dimensions === undefined
        ? size?.tier === undefined ? {} : { size: size.tier }
        : { size: `${String(dimensions.width)}x${String(dimensions.height)}` },
      ...input.background === undefined ? {} : { background: input.background, output_format: 'png' },
      response_format: 'b64_json',
    }
  },
  attach: (body, images) => ({ ...body, image: images.length === 1 ? images.map(dataURL)[0] : images.map(dataURL) }),
  read: readImageList,
}

/** SiliconFlow: `image_size`, and reference images whose field differs between its two sites. */
export const siliconFlow: ImageApiDefinition = {
  transparent: false,
  maxReferences: 3,
  endpoint: baseURL => endpointURL(baseURL, 'images/generations'),
  body(model, input) {
    const size = parseSize(input.size)
    const dimensions = size && pixelSize(size, { tier: '1K', multiple: 16, maxPixels: 2048 * 2048 })
    return {
      model,
      prompt: input.prompt,
      ...dimensions === undefined ? {} : { image_size: `${String(dimensions.width)}x${String(dimensions.height)}` },
    }
  },
  attach(body, images, endpoint) {
    // The international site still documents numbered string fields; the Chinese site replaced them with a list.
    if (!new URL(endpoint).hostname.endsWith('.com')) return { ...body, images: images.map(image => ({ url: dataURL(image) })) }
    return { ...body, ...Object.fromEntries(images.map((image, index) => [index === 0 ? 'image' : `image${String(index + 1)}`, dataURL(image)])) }
  },
  read: readImageList,
}

/** Grok Imagine: ratio and resolution names, and JSON edits. */
export const xAI: ImageApiDefinition = {
  transparent: false,
  endpoint: (baseURL, _model, edits) => endpointURL(baseURL, edits ? 'images/edits' : 'images/generations'),
  body(model, input) {
    const size = parseSize(input.size)
    const ratio = size && nearestRatio(size, ['1:1', '1:2', '2:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '9:20', '20:9', '21:9', '5:2'])
    const tier = size && nearestTier(size, ['1K', '1.5K', '2K'])
    return {
      model,
      prompt: input.prompt,
      n: 1,
      ...ratio === undefined ? {} : { aspect_ratio: ratio },
      ...tier === undefined ? {} : { resolution: tier.toLowerCase() },
      response_format: 'b64_json',
    }
  },
  attach(body, images) {
    const inputs = images.map(image => ({ type: 'image_url', url: dataURL(image) }))
    return { ...body, ...inputs.length === 1 ? { image: inputs[0] } : { images: inputs } }
  },
  read: readImageList,
}
