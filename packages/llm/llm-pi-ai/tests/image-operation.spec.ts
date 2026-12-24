/** Image generation through a configured OpenAI-compatible route, from the model declaration to HTTP. */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import LlmRuntime, { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { PiAiAdapter, type PiAiAdapterOptions } from '../src/adapter.ts'
import { Config, resolveProfiles, type PiAiProviderProfile } from '../src/config.ts'
import { memoryAuth } from './auth-double.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64')
const REF: ImageAttachmentRef = { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), mediaType: 'image/png', bytes: PNG.length, width: 1, height: 1 }

interface Received { path: string; type: string; authorization: string | undefined; text: string }
type Reply = { status?: number; type?: string; body: string | Buffer }

async function fixture(reply: (request: Received) => Reply, profile: Partial<PiAiProviderProfile> = {}, basePath = '',
  resolveApiKey: PiAiAdapterOptions['resolveApiKey'] = async () => ({ value: 'secret-key', source: 'file' })) {
  const requests: Received[] = []
  const server = createServer((request, response) => {
    void (async () => {
      const parts: Buffer[] = []
      for await (const part of request as AsyncIterable<Buffer>) parts.push(part)
      const received = {
        path: request.url!, type: request.headers['content-type'] ?? '', authorization: request.headers.authorization, text: Buffer.concat(parts).toString('latin1'),
      }
      requests.push(received)
      const { status = 200, type = 'application/json', body } = reply(received)
      response.writeHead(status, { 'content-type': type })
      response.end(body)
    })()
  })
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    server.closeAllConnections()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  await ctx.plugin(LlmRuntime)
  const profiles = resolveProfiles({ relay: {
    api: 'openai-completions', baseURL: `${origin}${basePath}`, apiKeyEnv: 'RELAY_KEY',
    models: [{ id: 'chatty' }, { id: 'painter', kind: 'image-generation', input: ['text', 'image'] }], ...profile,
  } })
  ctx.llm.registerAdapter(['relay'], new PiAiAdapter({
    profiles: () => profiles, resolveApiKey, auth: memoryAuth(),
  }))
  const generate = async (references: readonly ImageAttachmentRef[] = [], signal?: AbortSignal) => {
    const call = await ctx.llm.prepareOperation({ provider: 'relay', model: 'painter' }, 'image-generation', {
      prompt: 'a red kite', references, readReference: async ref => ({ ref, data: PNG }), maxResponseBytes: 1_000_000, pollIntervalMs: 10, size: '1024x1024', quality: 'high',
    })
    return { call, image: await call.run({ ...call.config, purpose: 'image-generation', ...signal === undefined ? {} : { signal } }) }
  }
  return { ctx, requests, origin, generate }
}

const inline = (): Reply => ({ body: JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }], usage: { input_tokens: 7, output_tokens: 90 } }) })

describe('image models of a provider route', () => {
  it('keeps chat and image models apart in the catalog and refuses a conversation with an image model', async () => {
    const { ctx, requests } = await fixture(inline)
    expect((await ctx.llm.listModels('relay')).map(model => model.id)).toEqual(['chatty'])
    expect(await ctx.llm.listModels('relay', undefined, 'image-generation')).toMatchObject([{ id: 'painter', kind: 'image-generation' }])
    await expect(ctx.llm.prepareCall({ provider: 'relay', model: 'painter' })).rejects.toMatchObject({ code: 'MODEL_KIND_UNSUPPORTED' })
    const chunks: StreamChunk[] = []
    const messages = [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })]
    for await (const chunk of ctx.llm.stream({ provider: 'relay', model: 'painter', messages })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'MODEL_KIND_UNSUPPORTED' } } })
    expect(requests).toEqual([])
  })

  it('refuses a chat model for image generation', async () => {
    const { ctx } = await fixture(inline)
    await expect(ctx.llm.prepareOperation({ provider: 'relay', model: 'chatty' }, 'image-generation', {
      prompt: 'x', references: [], readReference: vi.fn(), maxResponseBytes: 1, pollIntervalMs: 10,
    })).rejects.toMatchObject({ code: 'MODEL_OPERATION_UNSUPPORTED' })
  })

  it.each([
    ['a protocol without an images endpoint', { api: 'anthropic-messages' }, /does not serve/],
    ['a conversation limit', { models: [{ id: 'painter', kind: 'image-generation' as const, maxTokens: 10 }] }, /sets "maxTokens"/],
  ])('rejects an image model with %s', (_case, change, message) => {
    expect(() => resolveProfiles({ relay: {
      api: 'openai-completions', baseURL: 'https://relay.test/v1', models: [{ id: 'painter', kind: 'image-generation' }], ...change,
    } })).toThrow(message)
  })

  it('accepts an image model after the config schema filled its defaults, and still refuses a chosen switch', () => {
    const parse = (model: object) => Config({ providers: { relay: { api: 'openai-completions', baseURL: 'https://relay.test/v1', models: [{ id: 'painter', kind: 'image-generation', ...model }] } } } as never)
    expect(resolveProfiles(parse({ imageApi: 'google' }).providers ?? {}).get('relay')?.imageModels).toEqual(new Map([['painter', { api: 'google' }]]))
    expect(() => resolveProfiles(parse({ compat: { supportsStore: true } }).providers ?? {})).toThrow(/sets "compat"/)
  })

  it('adds an image model beside a shipped provider\'s own chat models', () => {
    const profile = resolveProfiles({ openai: { apiKeyEnv: 'K', models: [{ id: 'gpt-image-2', kind: 'image-generation' }] } }).get('openai')
    expect(profile?.imageModels).toEqual(new Map([['gpt-image-2', {}]]))
    expect(profile?.piProvider?.getModels().length).toBeGreaterThan(1)
  })
})

describe('image requests', () => {
  it('refuses a provider whose only credential is its own login', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)
    const profiles = resolveProfiles({ openai: { models: [{ id: 'gpt-image-2', kind: 'image-generation' }] } })
    ctx.llm.registerAdapter(['openai'], new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => undefined, auth: memoryAuth() }))
    await expect(ctx.llm.prepareOperation({ provider: 'openai', model: 'gpt-image-2' }, 'image-generation', {
      prompt: 'x', references: [], readReference: vi.fn(), maxResponseBytes: 1, pollIntervalMs: 10,
    })).rejects.toMatchObject({ code: 'MODEL_OPERATION_AUTH_UNSUPPORTED' })
  })

  it('uses the request format set on the model', async () => {
    const { requests, generate } = await fixture(() => ({
      body: JSON.stringify({ choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } }] } }] }),
    }), { models: [{ id: 'painter', kind: 'image-generation', imageApi: 'openai-chat' }] }, '/v1')
    expect((await generate()).image.data).toEqual(PNG)
    expect(requests.map(request => request.path)).toEqual(['/v1/chat/completions'])
  })

  it.each([
    ['a key without a recorded source', 'plain-key', 'Bearer plain-key'],
    ['no key at all', undefined, undefined],
  ])('sends the request with %s', async (_case, key, authorization) => {
    const { ctx, requests, generate } = await fixture(inline, {}, '/v1', async () => key)
    const usage: StreamChunk[] = []
    ctx.on('llm/stream', async function* (_options, next) {
      for await (const chunk of next()) { if (chunk.type === 'usage') usage.push(chunk); yield chunk }
    })
    expect((await generate()).image.data).toEqual(PNG)
    expect(requests.map(request => request.authorization)).toEqual([authorization])
    expect(usage).toEqual([{ type: 'usage', usage: { inputTokens: 7, outputTokens: 90 } }])
  })

  it('sends a new image as JSON with the route key and reports usage', async () => {
    const { ctx, requests, origin, generate } = await fixture(inline, {}, '/v1')
    const usage: StreamChunk[] = []
    ctx.on('llm/stream', async function* (_options, next) {
      for await (const chunk of next()) { if (chunk.type === 'usage') usage.push(chunk); yield chunk }
    })
    const { call, image } = await generate()
    expect(image).toEqual({ data: PNG, mediaType: 'image/png' })
    expect(requests).toMatchObject([{ path: '/v1/images/generations', type: 'application/json', authorization: 'Bearer secret-key' }])
    expect(JSON.parse(requests[0]!.text)).toEqual({ model: 'painter', prompt: 'a red kite', n: 1, size: '1024x1024', quality: 'high' })
    expect(call.request.endpoints[0]).toBe(`${origin}/v1/images/generations`)
    expect(JSON.stringify(call.request)).not.toContain('secret-key')
    expect(usage).toEqual([{ type: 'usage', usage: { inputTokens: 7, outputTokens: 90 }, credentialSource: 'file' }])
  })

  it('sends reference images as a form to the edit endpoint', async () => {
    const { requests, generate } = await fixture(inline, {}, '/v1')
    await generate([REF])
    await generate([REF, REF])
    expect(requests.map(request => request.path)).toEqual(['/v1/images/edits', '/v1/images/edits'])
    expect(requests[0]!.type).toMatch(/^multipart\/form-data; boundary=/)
    expect(requests[0]!.text).toContain('name="image"; filename="reference-1.png"')
    expect(requests[1]!.text.match(/name="image\[\]"/g)).toHaveLength(2)
  })

  it.each([
    ['a missing path', { status: 404, body: '{}' }],
    ['a website page', { type: 'text/html', body: '<html></html>' }],
  ])('tries the versioned endpoint after %s', async (_case, first) => {
    const { requests, generate } = await fixture(request => request.path.startsWith('/v1/') ? inline() : first)
    expect((await generate()).image.mediaType).toBe('image/png')
    expect(requests.map(request => request.path)).toEqual(['/images/generations', '/v1/images/generations'])
  })

  it('downloads a result hosted by the provider without sending the key', async () => {
    const { requests, generate } = await fixture(request => request.path === '/files/1.png'
      ? { type: 'image/png', body: PNG }
      : { body: JSON.stringify({ data: [{ url: '/files/1.png' }] }) }, {}, '/v1')
    expect((await generate()).image.data).toEqual(new Uint8Array(PNG))
    expect(requests[1]).toMatchObject({ path: '/files/1.png', authorization: undefined })
  })

  it('repeats the download of a hosted result, but not the paid request, before it gives up', async () => {
    const { requests, generate } = await fixture(request => request.path === '/files/1.png'
      ? { status: 503, body: 'busy' }
      : { body: JSON.stringify({ data: [{ url: '/files/1.png' }] }) }, {}, '/v1')
    await expect(generate()).rejects.toMatchObject({ code: 'IMAGE_DOWNLOAD_FAILED', message: expect.stringContaining('HTTP 503') as string })
    expect(requests.map(request => request.path)).toEqual(['/v1/images/generations', '/files/1.png', '/files/1.png', '/files/1.png'])
  })

  it('refuses a hosted result on another private address', async () => {
    const { generate } = await fixture(() => ({ body: JSON.stringify({ data: [{ url: 'http://127.0.0.1:9/x.png' }] }) }), {}, '/v1')
    await expect(generate()).rejects.toMatchObject({ code: 'IMAGE_DOWNLOAD_FAILED' })
  })

  it.each([
    [401, 'bad key', 'AUTH'],
    [429, 'slow down', 'RATE_LIMIT'],
    [500, 'overloaded', 'IMAGE_GENERATION_FAILED'],
  ])('reports HTTP %i once, without the key', async (status, message, code) => {
    const { requests, generate } = await fixture(() => ({ status, body: JSON.stringify({ error: { message: `${message} secret-key` } }) }), {}, '/v1')
    const failure = await generate().catch((error: unknown) => error as Error)
    expect(failure).toMatchObject({ code, message: expect.stringContaining(`${message} [redacted]`) as string })
    expect(requests).toHaveLength(1)
  })

  it.each([
    ['no image', JSON.stringify({ data: [] }), 'IMAGE_GENERATION_EMPTY'],
    ['bytes that are not an image', JSON.stringify({ data: [{ b64_json: Buffer.from('text').toString('base64') }] }), 'INVALID_RESPONSE'],
    ['a refusal inside a successful reply', JSON.stringify({ error: { message: 'policy' } }), 'IMAGE_GENERATION_FAILED'],
    ['text that is not JSON', 'oops', 'INVALID_RESPONSE'],
  ])('fails on %s', async (_case, body, code) => {
    const { generate } = await fixture(() => ({ body }), {}, '/v1')
    await expect(generate()).rejects.toMatchObject({ code })
  })

  it('stops when the caller cancels', async () => {
    const { requests, generate } = await fixture(inline, {}, '/v1')
    await expect(generate([], AbortSignal.abort())).rejects.toMatchObject({ code: 'ABORTED' })
    expect(requests).toEqual([])
  })
})
