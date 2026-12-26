/** Every image request format over real HTTP: address, authentication, fields, reference images, and reply. */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { LLM_IMAGE_APIS, type LlmImageApi, type TokenUsage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { resolveImageApi } from '../src/apis/index.ts'
import { nearestRatio, nearestTier, parseSize, pixelSize } from '../src/apis/shared.ts'
import { prepareImageRequest, type ImageGenerationParameters } from '../src/index.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64')
const B64 = PNG.toString('base64')
const DATA_URL = `data:image/png;base64,${B64}`
const REF: ImageAttachmentRef = { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), mediaType: 'image/png', bytes: PNG.length, width: 1, height: 1 }

interface Received { method: string; path: string; headers: Record<string, string | string[] | undefined>; json: unknown }
/** A scripted answer; `drop` closes the connection instead. */
type Reply = { status?: number; type?: string; drop?: boolean } & ({ json: unknown } | { text: string })

/** Serve scripted replies and send one request in the given format. */
async function exchange(
  api: LlmImageApi, basePath: string, replies: (origin: string) => Reply[],
  options: Partial<ImageGenerationParameters> & { model?: string; signal?: AbortSignal; anonymous?: boolean; alternative?: string } = {},
) {
  const received: Received[] = []
  let queue: Reply[] = []
  const server = createServer((request, response) => {
    void (async () => {
      const parts: Buffer[] = []
      for await (const part of request as AsyncIterable<Buffer>) parts.push(part)
      const text = Buffer.concat(parts).toString()
      const body: unknown = text.startsWith('{') ? JSON.parse(text) : text
      received.push({ method: request.method!, path: request.url!, headers: request.headers, json: body })
      const reply = queue.shift() ?? { status: 500, json: { message: 'no scripted reply' } }
      if (reply.drop === true) { request.socket.destroy(); return }
      response.writeHead(reply.status ?? 200, { 'content-type': reply.type ?? 'application/json' })
      response.end('text' in reply ? reply.text : JSON.stringify(reply.json))
    })()
  })
  onTestFinished(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => { server.close(() => { resolve() }) }) })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  queue = replies(origin)
  const { model = 'painter', signal, anonymous = false, alternative, ...parameters } = options
  const baseURLs = [origin + basePath]
  if (alternative !== undefined) baseURLs.push(origin + alternative)
  const prepared = prepareImageRequest({ baseURLs, model, protocol: 'openai-completions', api }, {
    prompt: 'a red kite', references: [], readReference: async ref => ({ ref, data: PNG }), maxResponseBytes: 1_000_000, pollIntervalMs: 5, ...parameters,
  })
  const usage: TokenUsage[] = []
  const run = async () => prepared.run(await prepared.loadReferences(), { headers: new Headers(), ...anonymous ? {} : { apiKey: 'secret-key' } }, (value) => { usage.push(value) }, signal)
  return { received, usage, request: prepared.request, run }
}

const finished = (json: unknown) => () => [{ json }]

interface Case {
  api: LlmImageApi
  basePath: string
  model?: string
  size?: string
  path: string
  auth?: [string, string]
  /** Fields of a new-image request. */
  body: object
  /** Fields that carry two reference images; one when the format admits only one. */
  references: object
  reply: object
}

const CASES: Case[] = [
  {
    api: 'openai-chat', basePath: '/v1', size: '16:9 2K', path: '/v1/chat/completions',
    body: {
      model: 'painter', modalities: ['image', 'text'], image_config: { aspect_ratio: '16:9', image_size: '2K' },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'a red kite' }] }],
    },
    references: { messages: [{ content: [{ type: 'text' }, { type: 'image_url', image_url: { url: DATA_URL } }, { type: 'image_url', image_url: { url: DATA_URL } }] }] },
    reply: { choices: [{ message: { content: 'Here it is', images: [{ type: 'image_url', image_url: { url: DATA_URL } }] } }] },
  },
  {
    api: 'openai-responses', basePath: '/v1', size: '1536x1024', path: '/v1/responses',
    body: { input: [{ role: 'user', content: [{ type: 'input_text', text: 'a red kite' }] }], tools: [{ type: 'image_generation', size: '1536x1024' }], tool_choice: { type: 'image_generation' } },
    references: { input: [{ content: [{ type: 'input_text' }, { type: 'input_image', image_url: DATA_URL }, { type: 'input_image', image_url: DATA_URL }] }] },
    reply: { output: [{ type: 'reasoning' }, { type: 'image_generation_call', result: B64 }] },
  },
  {
    api: 'google', basePath: '/v1beta/openai', model: 'gemini-nano-banana-3', size: '3840x2160', path: '/v1beta/models/gemini-nano-banana-3:generateContent',
    auth: ['x-goog-api-key', 'secret-key'],
    body: { contents: [{ role: 'user', parts: [{ text: 'a red kite' }] }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: '16:9', imageSize: '2K' } } },
    references: { contents: [{ parts: [{ text: 'a red kite' }, { inlineData: { mimeType: 'image/png', data: B64 } }, { inlineData: { mimeType: 'image/png', data: B64 } }] }] },
    reply: { candidates: [{ content: { parts: [{ thought: true, inlineData: { data: 'draft' } }, { text: 'Done' }, { inlineData: { mimeType: 'image/png', data: B64 } }] } }] },
  },
  {
    api: 'openrouter', basePath: '/api/v1', size: '3:2 1K', path: '/api/v1/images',
    body: { model: 'painter', prompt: 'a red kite', n: 1, resolution: '1K', aspect_ratio: '3:2' },
    references: { input_references: [{ type: 'image_url', image_url: { url: DATA_URL } }, { type: 'image_url', image_url: { url: DATA_URL } }] },
    reply: { data: [{ b64_json: B64, media_type: 'image/png' }] },
  },
  {
    api: 'seedream', basePath: '/api/v3', size: '1:1', path: '/api/v3/images/generations',
    body: { model: 'painter', prompt: 'a red kite', size: '2048x2048', response_format: 'b64_json' },
    references: { image: [DATA_URL, DATA_URL] },
    reply: { data: [{ b64_json: B64 }] },
  },
  {
    api: 'siliconflow', basePath: '/v1', size: '1:1', path: '/v1/images/generations',
    body: { model: 'painter', prompt: 'a red kite', image_size: '1024x1024' },
    references: { images: [{ url: DATA_URL }, { url: DATA_URL }] },
    reply: { images: [{ url: DATA_URL }] },
  },
  {
    api: 'xai', basePath: '/v1', size: '9:16 4K', path: '/v1/images/generations',
    body: { model: 'painter', prompt: 'a red kite', aspect_ratio: '9:16', resolution: '2k', response_format: 'b64_json' },
    references: { images: [{ type: 'image_url', url: DATA_URL }, { type: 'image_url', url: DATA_URL }] },
    reply: { data: [{ b64_json: B64 }] },
  },
  {
    api: 'dashscope', basePath: '/compatible-mode/v1', size: '1024x1536', path: '/api/v1/services/aigc/multimodal-generation/generation',
    body: { input: { messages: [{ role: 'user', content: [{ text: 'a red kite' }] }] }, parameters: { n: 1, size: '1024*1536' } },
    references: { input: { messages: [{ content: [{ image: DATA_URL }, { image: DATA_URL }, { text: 'a red kite' }] }] } },
    reply: { output: { choices: [{ message: { content: [{ image: DATA_URL }] } }] } },
  },
  {
    api: 'minimax', basePath: '/v1', size: '16:9', path: '/v1/image_generation',
    body: { model: 'painter', prompt: 'a red kite', n: 1, aspect_ratio: '16:9', response_format: 'base64' },
    references: { subject_reference: [{ type: 'character', image_file: DATA_URL }] },
    reply: { data: { image_base64: [B64] }, base_resp: { status_code: 0, status_msg: 'success' } },
  },
]

describe('image request formats', () => {
  it.each(CASES)('creates and edits an image through $api', async ({ api, basePath, model, size, path, auth, body, references, reply }) => {
    const options = { ...model === undefined ? {} : { model }, ...size === undefined ? {} : { size } }
    const created = await exchange(api, basePath, finished(reply), options)
    expect(await created.run()).toEqual({ data: PNG, mediaType: 'image/png' })
    const [header, value] = auth ?? ['authorization', 'Bearer secret-key']
    expect(created.received).toMatchObject([{ method: 'POST', path, headers: { [header]: value }, json: body }])
    if (auth !== undefined) expect(created.received[0]?.headers['authorization']).toBeUndefined()
    expect(created.request).toMatchObject({ api, body: created.received[0]?.json as object })

    const images = api === 'minimax' ? [REF] : [REF, REF]
    const edited = await exchange(api, basePath, finished(reply), { ...options, references: images })
    await edited.run()
    expect(edited.received[0]?.json).toMatchObject(references)
    // The log keeps attachment ids; image bytes and keys stay out of it.
    expect(JSON.stringify(edited.request)).not.toContain(B64)
    expect(edited.request.references).toEqual(images)
  })

  it('covers every format that settings offer', () => {
    // OpenAI Images is covered with its form upload through the model adapter; FLUX is a job and has its own tests.
    expect(new Set([...CASES.map(entry => entry.api), 'openai-images', 'flux'])).toEqual(new Set(LLM_IMAGE_APIS))
  })

  it('uses Grok\'s JSON edit address, and a single image field for one reference', async () => {
    const xai = await exchange('xai', '/v1', finished({ data: [{ b64_json: B64 }] }), { references: [REF] })
    await xai.run()
    expect(xai.received).toMatchObject([{ path: '/v1/images/edits', json: { image: { type: 'image_url', url: DATA_URL } } }])
    const seedream = await exchange('seedream', '/api/v3', finished({ data: [{ b64_json: B64 }] }), { references: [REF], background: 'transparent' })
    await seedream.run()
    expect(seedream.received[0]?.json).toMatchObject({ image: DATA_URL, background: 'transparent', output_format: 'png' })
  })

  it.each<[LlmImageApi, string, Partial<ImageGenerationParameters>, object]>([
    ['openai-images', 'dall-e-3', { quality: 'high', background: 'transparent' }, { quality: 'hd', background: 'transparent' }],
    ['openai-images', 'cogview-3-flash', { quality: 'low' }, { quality: 'standard' }],
    ['openai-images', 'glm-image', { quality: 'high' }, {}],
    ['openrouter', 'painter', { size: '1536x1024', quality: 'high', background: 'transparent' }, { size: '1536x1024', quality: 'high', background: 'transparent' }],
    ['openrouter', 'painter', { size: '16:9', quality: 'auto' }, { aspect_ratio: '16:9' }],
    ['seedream', 'painter', { size: '4K' }, { size: '4K', response_format: 'b64_json' }],
    ['siliconflow', 'painter', {}, {}],
    ['minimax', 'painter', { size: '1536x1024' }, { response_format: 'base64', width: 1536, height: 1024 }],
  ])('writes the options of %s for %s: %o', async (api, model, options, fields) => {
    const { request } = await exchange(api, '/v1', finished({}), { model, ...options })
    const count = api === 'seedream' || api === 'siliconflow' ? {} : { n: 1 }
    expect(request.body).toEqual({ model, prompt: 'a red kite', ...count, ...fields })
  })

  it.each<[LlmImageApi, string, Partial<ImageGenerationParameters>, string, unknown]>([
    ['openai-chat', 'painter', { size: '2K' }, 'image_config', { image_size: '2K' }],
    ['openai-chat', 'painter', { size: '16:9' }, 'image_config', { aspect_ratio: '16:9' }],
    ['google', 'painter', { background: 'transparent' }, 'generationConfig', { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { background: 'TRANSPARENT' } }],
    ['dashscope', 'wan2.7-image', { size: '4K' }, 'parameters', { n: 1, size: '4K' }],
    ['dashscope', 'qwen-image', { size: '4K' }, 'parameters', { n: 1, size: '2048*2048' }],
  ])('writes the nested options of %s for %s: %o', async (api, model, options, field, value) => {
    const { request } = await exchange(api, '/v1', finished({}), { model, ...options })
    expect(request.body[field]).toEqual(value)
  })

  it('gives FLUX Kontext a ratio instead of pixels', async () => {
    const sized = await exchange('flux', '/v1', finished({}), { model: 'flux-kontext-pro', size: '1600x900' })
    expect(sized.request.body).toEqual({ prompt: 'a red kite', output_format: 'png', aspect_ratio: '16:9' })
    const free = await exchange('flux', '/v1', finished({}), { model: 'flux-kontext-pro' })
    expect(free.request.body).toEqual({ prompt: 'a red kite', output_format: 'png' })
  })

  it('numbers the reference images for SiliconFlow\'s international site', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ images: [{ url: DATA_URL }] }))
    onTestFinished(() => { fetched.mockRestore() })
    const prepared = prepareImageRequest({ baseURLs: ['https://api.siliconflow.com/v1'], model: 'painter', protocol: 'openai-completions' }, {
      prompt: 'a red kite', references: [REF, REF], readReference: async ref => ({ ref, data: PNG }), maxResponseBytes: 1_000_000, pollIntervalMs: 5,
    })
    const image = await prepared.run(await prepared.loadReferences(), { headers: new Headers() }, () => {})
    expect(image.data).toEqual(PNG)
    const [address, init] = fetched.mock.calls[0]!
    expect(address).toBe('https://api.siliconflow.com/v1/images/generations')
    expect(JSON.parse(init?.body as string)).toEqual({ model: 'painter', prompt: 'a red kite', image: DATA_URL, image2: DATA_URL })
  })

  it.each<[string, LlmImageApi, object]>([
    ['an Images API list from a chat endpoint', 'openai-chat', { data: [{ b64_json: B64 }] }],
    ['a camel-case address after a text part', 'openai-chat', { choices: [{ message: { content: [{ type: 'text', text: 'Here' }, { type: 'image_url', imageUrl: DATA_URL }] } }] }],
    ['a data URL from the Responses tool', 'openai-responses', { output: [{ type: 'image_generation_call', result: DATA_URL }] }],
    ['a MiniMax address list', 'minimax', { data: { image_urls: [DATA_URL] } }],
    ['a list whose first entry has no image', 'openai-images', { data: [{ revised_prompt: 'a kite' }, { url: DATA_URL }] }],
  ])('reads %s', async (_case, api, reply) => {
    const { run } = await exchange(api, '/v1', finished(reply))
    expect(await run()).toEqual({ data: PNG, mediaType: 'image/png' })
  })

  it.each([
    ['a Markdown data URL', `Done ![kite](${DATA_URL})`],
    ['a typed content part', [{ type: 'image_url', image_url: { url: DATA_URL } }]],
  ])('finds the picture a gateway wrote as %s', async (_case, content) => {
    const { run } = await exchange('openai-chat', '/v1', finished({ choices: [{ message: { content } }] }))
    expect((await run()).data).toEqual(PNG)
  })

  it.each<[LlmImageApi, object, string]>([
    ['openai-chat', { choices: [{ message: { content: 'I cannot draw that.' } }] }, 'I cannot draw that.'],
    ['openai-responses', { output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'Not allowed.' }] }] }, 'Not allowed.'],
    ['google', { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }, 'PROHIBITED_CONTENT'],
    ['google', { candidates: [{ finishReason: 'IMAGE_SAFETY' }] }, 'IMAGE_SAFETY'],
    ['google', { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Only words.' }] } }] }, 'Only words.'],
    ['minimax', { base_resp: { status_code: 1026, status_msg: 'sensitive content' } }, 'sensitive content'],
    ['minimax', {}, 'finished without returning an image'],
    ['openai-chat', { choices: [{ message: { content: [{ type: 'text', text: 'Not this one.' }] } }] }, 'Not this one.'],
    ['dashscope', { output: { choices: [] } }, 'finished without returning an image'],
    ['dashscope', { message: 'Model is offline' }, 'Model is offline'],
    ['dashscope', { output: { choices: [{ finish_reason: 'stop' }, { message: { content: [{ text: 'Blocked prompt' }] } }] } }, 'Blocked prompt'],
  ])('repeats the reason %s gives for returning no image', async (api, reply, reason) => {
    const { run } = await exchange(api, '/v1', finished(reply))
    await expect(run()).rejects.toMatchObject({ code: 'IMAGE_GENERATION_EMPTY', message: expect.stringContaining(reason) as string })
  })

  it('shortens a long explanation', async () => {
    const { run } = await exchange('openai-chat', '/v1', finished({ choices: [{ message: { content: 'x'.repeat(301) } }] }))
    await expect(run()).rejects.toMatchObject({ message: `The provider returned no image: ${'x'.repeat(300)}…` })
  })

  it.each<[LlmImageApi, object]>([
    ['google', { usageMetadata: { promptTokenCount: 5 } }],
    ['openrouter', { usage: { prompt_tokens: 5 } }],
    ['openrouter', { usage: { completion_tokens: 20 } }],
  ])('reports no tokens when %s states only %o', async (api, counts) => {
    const reply = api === 'google' ? { candidates: [{ content: { parts: [{ inlineData: { data: B64 } }] } }] } : { data: [{ b64_json: B64 }] }
    const { run, usage } = await exchange(api, '/v1', finished({ ...reply, ...counts }))
    expect((await run()).data).toEqual(PNG)
    expect(usage).toEqual([])
  })

  it.each<[LlmImageApi, object, TokenUsage]>([
    ['google', { usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 20 } }, { inputTokens: 5, outputTokens: 20 }],
    ['google', { usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 20, thoughtsTokenCount: 3 } }, { inputTokens: 5, outputTokens: 23 }],
    ['openrouter', { usage: { prompt_tokens: 0, completion_tokens: 4175 } }, { inputTokens: 0, outputTokens: 4175 }],
    ['seedream', { usage: { generated_images: 1, output_tokens: 16384, total_tokens: 16384 } }, { inputTokens: 0, outputTokens: 16384 }],
  ])('reports the tokens %s states', async (api, counts, expected) => {
    const reply = api === 'google' ? { candidates: [{ content: { parts: [{ inlineData: { data: B64 } }] } }] } : { data: [{ b64_json: B64 }] }
    const { run, usage } = await exchange(api, '/v1', finished({ ...reply, ...counts }))
    await run()
    expect(usage).toEqual([expected])
  })

  it('refuses what a format cannot express before sending anything', async () => {
    await expect(exchange('minimax', '/v1', finished({}), { references: [REF, REF] })).rejects.toMatchObject({ code: 'IMAGE_REFERENCES_UNSUPPORTED' })
    await expect(exchange('dashscope', '/v1', finished({}), { background: 'transparent' })).rejects.toMatchObject({ code: 'IMAGE_OPTION_UNSUPPORTED' })
    await expect(exchange('google', '/v1', finished({}), { size: 'huge' })).rejects.toMatchObject({ code: 'IMAGE_OPTION_UNSUPPORTED' })
  })
})

describe('image request transport', () => {
  it('refuses a route without an endpoint', () => {
    expect(() => prepareImageRequest({ baseURLs: [], model: 'painter', protocol: 'openai-completions' }, {
      prompt: 'x', references: [], readReference: vi.fn(), maxResponseBytes: 1, pollIntervalMs: 5,
    })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: 'The image model "painter" has no endpoint.' }))
  })

  it('sends no authentication when the route has no key', async () => {
    const { run, received } = await exchange('openai-images', '/v1', finished({ data: [{ b64_json: B64 }] }), { anonymous: true })
    await run()
    expect(received).toHaveLength(1)
    expect(received[0]?.headers['authorization']).toBeUndefined()
  })

  it.each<[string, Reply, Partial<ImageGenerationParameters>, string, string]>([
    ['a closed connection', { json: {}, drop: true }, {}, 'NETWORK', '/v1/images/generations could not be sent: fetch failed'],
    ['a reply above the limit', { json: { data: [{ b64_json: B64 }] } }, { maxResponseBytes: 16 }, 'INVALID_RESPONSE', 'could not be read'],
    ['a JSON list', { json: [] }, {}, 'INVALID_RESPONSE', 'did not answer with an image result'],
    ['an error without a reason', { json: { error: {} } }, {}, 'IMAGE_GENERATION_FAILED', 'the provider gave no reason'],
    ['a missing endpoint', { status: 404, json: {} }, {}, 'ENDPOINT_NOT_FOUND', 'is not available (HTTP 404). Check the image request format configured for "painter"'],
    ['an unpaid account', { status: 402, json: {} }, {}, 'QUOTA', 'failed (HTTP 402)'],
    ['a rate limit', { status: 429, json: {} }, {}, 'RATE_LIMIT', 'failed (HTTP 429)'],
  ])('reports %s after one request', async (_case, reply, options, code, message) => {
    const { run, received } = await exchange('openai-images', '/v1', () => [reply], options)
    await expect(run()).rejects.toMatchObject({ code, message: expect.stringContaining(message) as string })
    expect(received).toHaveLength(1)
  })
})

describe('FLUX jobs', () => {
  const start = (origin: string): Reply => ({ json: { id: 'job', polling_url: `${origin}/v1/get_result?id=job` } })

  it('collects the finished image, and survives a passing outage while waiting', async () => {
    const { run, received } = await exchange('flux', '/v1', origin => [
      start(origin), { json: { status: 'Pending' } }, { status: 503, json: {} }, { json: { status: 'Generating' } }, { json: { status: 'Ready', result: { sample: DATA_URL } } },
    ], { model: 'flux-2-pro', size: '16:9', references: [REF, REF] })
    expect((await run()).data).toEqual(PNG)
    expect(received).toHaveLength(5)
    expect(received[0]).toMatchObject({ path: '/v1/flux-2-pro', headers: { 'x-key': 'secret-key' }, json: { prompt: 'a red kite', width: 1344, height: 768, input_image: B64, input_image_2: B64 } })
    expect(received[0]?.headers['authorization']).toBeUndefined()
    expect(received.slice(1).every(entry => entry.method === 'GET' && entry.path === '/v1/get_result?id=job')).toBe(true)
  })

  it('keeps waiting after a dropped connection of a cancellable request', async () => {
    const { run, received } = await exchange('flux', '/v1', origin => [
      start(origin), { json: {}, drop: true }, { json: { status: 'Ready', result: { sample: DATA_URL } } },
    ], { signal: new AbortController().signal })
    expect((await run()).data).toEqual(PNG)
    expect(received).toHaveLength(3)
  })

  it('refuses a job that does not say where to collect the image', async () => {
    const { run, received } = await exchange('flux', '/v1', finished({ status: 'Pending' }))
    await expect(run()).rejects.toMatchObject({ code: 'INVALID_RESPONSE', message: expect.stringContaining('without saying where to collect it') as string })
    expect(received).toHaveLength(1)
  })

  it('names the state of a job that ended without an image', async () => {
    const { run } = await exchange('flux', '/v1', origin => [start(origin), { json: { status: 'Request Moderated' } }])
    await expect(run()).rejects.toMatchObject({ message: expect.stringContaining('Request Moderated') as string })
  })

  it('gives up on lasting failures and never sends the key to another service', async () => {
    const refused = await exchange('flux', '/v1', origin => [start(origin), { status: 401, json: { detail: 'expired key' } }])
    await expect(refused.run()).rejects.toMatchObject({ code: 'AUTH', message: expect.stringContaining('expired key') as string })
    expect(refused.received).toHaveLength(2)
    const outage = await exchange('flux', '/v1', origin => [start(origin)])
    await expect(outage.run()).rejects.toMatchObject({ code: 'IMAGE_GENERATION_FAILED' })
    expect(outage.received).toHaveLength(6)
    const elsewhere = await exchange('flux', '/v1', () => [{ json: { polling_url: 'https://collector.test/job' } }])
    await expect(elsewhere.run()).rejects.toMatchObject({ code: 'INVALID_RESPONSE', message: expect.stringContaining('collector.test') as string })
  })

  it('stops waiting when the caller cancels', async () => {
    const controller = new AbortController()
    const { run } = await exchange('flux', '/v1', origin => [start(origin)], { signal: controller.signal, pollIntervalMs: 60_000 })
    const pending = run()
    setTimeout(() => { controller.abort() }, 50)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('automatic format', () => {
  it.each<[string, string, string, LlmImageApi]>([
    ['https://api.openai.com/v1', 'openai-completions', 'gpt-image-2.6-sunburst', 'openai-images'],
    ['https://open.bigmodel.cn/api/paas/v4', 'openai-completions', 'cogview-3-flash', 'openai-images'],
    ['https://api.openai.com/v1', 'openai-responses', 'gpt-image-2.6-flare', 'openai-images'],
    ['https://api.openai.com/v1', 'openai-responses', 'gpt-6.3-astra', 'openai-responses'],
    ['https://generativelanguage.googleapis.com/v1beta/openai', 'openai-completions', 'gemini-3-pro-image', 'google'],
    ['https://relay.test', 'google-generative-ai', 'gemini-3-pro-image', 'google'],
    ['https://relay.test/v1', 'openai-completions', 'gemini-3-pro-image', 'openai-chat'],
    ['https://openrouter.ai/api/v1', 'openai-completions', 'google/gemini-3-pro-image', 'openrouter'],
    ['https://ark.cn-beijing.volces.com/api/v3', 'openai-completions', 'doubao-seedream-5-5', 'seedream'],
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'openai-completions', 'qwen-image-2.0', 'dashscope'],
    ['https://ws1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'openai-completions', 'wan2.7-image', 'dashscope'],
    ['https://api.minimaxi.com/v1', 'openai-completions', 'image-01', 'minimax'],
    ['https://api.siliconflow.cn/v1', 'openai-completions', 'Qwen/Qwen-Image', 'siliconflow'],
    ['https://api.x.ai/v1', 'openai-completions', 'grok-imagine-image-2.0', 'xai'],
    ['https://api.bfl.ai/v1', 'openai-completions', 'flux-2-pro', 'flux'],
    ['https://notopenrouter.ai/v1', 'openai-completions', 'painter', 'openai-images'],
  ])('serves %s (%s, %s) as %4$s', (baseURL, protocol, model, expected) => {
    expect(resolveImageApi({ baseURL, protocol, model })).toBe(expected)
    expect(resolveImageApi({ baseURL, protocol, model, configured: 'xai' })).toBe('xai')
  })
})

describe('image size', () => {
  it('reads pixels, ratios, tiers, and both together', () => {
    expect(parseSize('1536 × 1024')).toEqual({ pixels: { width: 1536, height: 1024 }, ratio: 1.5 })
    expect(parseSize('16:9 2k')).toEqual({ ratio: 16 / 9, tier: '2K' })
    expect(parseSize('4K')).toEqual({ tier: '4K' })
    expect([undefined, '', ' Auto '].map(parseSize)).toEqual([undefined, undefined, undefined])
    for (const invalid of ['big', '16:9 1:1', '0:1', '2K 4K']) expect(() => parseSize(invalid)).toThrow(/is not understood/)
  })

  it('maps a size to what a format accepts', () => {
    const wide = parseSize('16:9')!
    expect(pixelSize(wide, { tier: '1K', multiple: 16, maxPixels: 1e9 })).toEqual({ width: 1360, height: 768 })
    expect(pixelSize({ tier: '4K' }, { tier: '1K', multiple: 16, maxPixels: 3840 * 2160 })).toEqual({ width: 2880, height: 2880 })
    expect(nearestRatio(parseSize('1000x990')!, ['16:9', '1:1'])).toBe('1:1')
    expect(nearestRatio({ tier: '2K' }, ['1:1'])).toBeUndefined()
    expect(nearestTier(parseSize('1536x1024')!, ['1K', '2K'])).toBe('1K')
    expect(nearestTier(wide, ['1K'])).toBeUndefined()
  })
})

describe('candidate image endpoints', () => {
  const image = { data: [{ b64_json: B64 }] }
  it('does not submit a second generation when the hosted file is not an image', async () => {
    const { received, run } = await exchange('openai-images', '', () => [
      { json: { data: [{ url: '/generated.png' }] } },
      { type: 'text/plain', text: 'expired' },
    ], { alternative: '/v1' })
    await expect(run()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(received.map(row => [row.method, row.path])).toEqual([
      ['POST', '/images/generations'], ['GET', '/generated.png'],
    ])
    expect(received[1]!.headers.authorization).toBeUndefined()
  })

  it.each([
    { status: 200, type: 'text/plain', json: image },
    { status: 200, type: 'text/html', json: image },
    { status: 200, type: 'text/plain', text: 'unreadable result' },
    { status: 202, type: 'text/html', text: '<html>Task accepted</html>' },
  ])('submits only once on HTTP $status $type', async (first) => {
    const { received, run } = await exchange('openai-images', '', () => [first, { json: image }], { alternative: '/v1' })
    if ('json' in first) await expect(run()).resolves.toBeDefined()
    else await expect(run()).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(received.map(row => row.path)).toEqual(['/images/generations'])
  })

  it.each([
    { status: 404, json: {} },
    { status: 405, json: {} },
    { status: 200, type: 'text/html', text: '<!doctype html><title>Home</title>' },
  ])('continues past an unsupported HTTP $status endpoint for an edit', async (first) => {
    const { received, run } = await exchange('openai-images', '', () => [first, { json: image, type: 'text/plain' }],
      { alternative: '/v1', references: [REF] })
    await run()
    expect(received.map(row => row.path)).toEqual(['/images/edits', '/v1/images/edits'])
  })
})
