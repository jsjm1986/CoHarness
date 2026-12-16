import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { AttachmentId, AttachmentStore, ImageVariantId } from '@deepseek-ai/dsh-attachment'
import type {
  ImageAttachmentLimits,
  ImageAttachmentRef,
  ImageRequestTarget,
  RequestImageAttachment,
  SaveImageAttachment,
  StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import LlmRuntime, {
  createToolResultMessage,
  createUserMessage,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmEndpointResolutionCache,
  LlmError,
  offloadedImageText,
  requestImageHandleText,
  textOnlyImageText,
  ReasoningEffortId,
  userAgent,
} from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { DEFAULT_MAX_REQUEST_IMAGE_BYTES, resolveProfiles } from '../src/config.ts'
import { memoryAuth } from './auth-double.ts'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, taggedThinkingEvents, textEvents } from './mock-server.ts'

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  await closeMockServers()
})

const IMAGE_REF: ImageAttachmentRef = {
  attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
  mediaType: 'image/png',
  bytes: 1,
  width: 1,
  height: 1,
}
const HOST_IMAGE_PATH = '/host/.dsh/attachments/objects/aa/object'
const MODEL_IMAGE_PATH = '/model/.dsh/attachments/objects/aa/object'

class MappedFileSystem extends Service {
  constructor(ctx: Context) {
    super(ctx, 'fs')
  }

  processPathFromHostPath(hostPath: string): string | undefined {
    return hostPath === HOST_IMAGE_PATH ? MODEL_IMAGE_PATH : undefined
  }
}

/** Minimal complete Anthropic Messages stream for endpoint-path assertions. */
const anthropicTextEvents = [
  JSON.stringify({
    type: 'message_start',
    message: {
      id: 'msg-test', type: 'message', role: 'assistant', model: 'claude-test',
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 0 },
    },
  }),
  JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } }),
  JSON.stringify({ type: 'content_block_stop', index: 0 }),
  JSON.stringify({
    type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 1 },
  }),
  JSON.stringify({ type: 'message_stop' }),
]

async function harness(baseURL: string, overrides: Record<string, unknown> = {}): Promise<Context> {
  vi.stubEnv('PI_TEST_KEY', 'test-key')
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmPiAi, {
    providers: { deepseek: { apiKeyEnv: 'PI_TEST_KEY', baseURL, ...overrides } },
  })
  return ctx
}

/** Direct adapter over the real profile resolver, with a fixed key per call. */
function adapterOf(
  providers: Record<string, LlmPiAi.PiAiProviderProfile>,
  apiKey: string | undefined = 'test-key',
  endpointCache?: LlmEndpointResolutionCache,
): PiAiAdapter {
  return new PiAiAdapter({
    profiles: () => resolveProfiles(providers),
    resolveApiKey: () => Promise.resolve(apiKey),
    auth: memoryAuth(),
    ...(endpointCache === undefined ? {} : { endpointCache }),
  })
}

beforeEach(() => {
  // Configuration carries only the reference; these mounts resolve it from
  // the environment, which is the whole credential plane without a seam.
  vi.stubEnv('PI_TEST_KEY', 'test-key')
})

describe('PiAiAdapter OpenAI payload dispatch', () => {
  async function customRoute(baseURL: string): Promise<Context> {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'closed-loop': {
          api: 'openai-completions', apiKeyEnv: 'PI_TEST_KEY', baseURL,
          models: [{ id: 'called-model', name: 'Called model', maxTokens: 1024, contextWindow: 8192 }],
        },
      },
    })
    return ctx
  }

  it('authorizes preparation and each physical endpoint once', async () => {
    const server = await mockServer([
      { status: 404, body: JSON.stringify({ error: { message: 'wrong path' } }) },
      { events: textEvents },
    ])
    const ctx = await customRoute(`${server.url}/v1`)
    const authorization: number[] = []
    ctx.on('llm/authorize', async () => { authorization.push(server.paths.length) })

    const result = await assemble(ctx, { provider: 'closed-loop', model: 'called-model', messages: [] })

    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.paths).toEqual(['/v1/chat/completions', '/chat/completions'])
    expect(authorization).toEqual([0, 0, 1])
  })

  it('checks current authorization again before retrying a provider path without its prefix', async () => {
    const server = await mockServer([
      { status: 404, body: JSON.stringify({ error: { message: 'wrong path' } }) },
      { events: textEvents },
    ])
    const ctx = await customRoute(`${server.url}/v1`)
    const authorization: number[] = []
    ctx.on('llm/authorize', async () => {
      authorization.push(server.paths.length)
      if (server.paths.length === 1) throw new LlmError('Execution was revoked.', 'MODEL_FORBIDDEN')
    })

    const result = await assemble(ctx, { provider: 'closed-loop', model: 'called-model', messages: [] })

    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'MODEL_FORBIDDEN' } })
    expect(authorization).toEqual([0, 0, 1])
    expect(server.paths).toEqual(['/v1/chat/completions'])
  })

  it('keeps the check before catalog-provider startup with an explicit API key', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url, { api: 'openai-completions' })
    onTestFinished(() => ctx.fiber.dispose())
    let checks = 0
    ctx.on('llm/authorize', async () => { checks++ })

    const result = await assemble(ctx, { model: 'deepseek-v4-flash', messages: [] })

    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.paths).toEqual(['/chat/completions'])
    expect(checks).toBe(3)
  })

  it('rejects revocation after credential preparation and before sending provider bytes', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await customRoute(server.url)
    let prepared = false
    ctx.on('llm-pi-ai/request-headers', (_request, _headers, next) => {
      prepared = true
      return next()
    })
    ctx.on('llm/authorize', async () => {
      if (prepared) throw new LlmError('Execution was revoked.', 'MODEL_FORBIDDEN')
    })

    const result = await assemble(ctx, { provider: 'closed-loop', model: 'called-model', messages: [] })

    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'MODEL_FORBIDDEN' } })
    expect(prepared).toBe(true)
    expect(server.paths).toEqual([])
  })
})

describe('PiAiAdapter provider routing', () => {
  it('resolves a catalog model dynamically and uses a private endpoint', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, {
      model: 'deepseek-flash',
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'hi' }],
        source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      })],
    })
    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(result.usage).toEqual({ inputTokens: 3, outputTokens: 1, totalTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 })
    expect(server.paths).toEqual(['/chat/completions'])
  })

  it('assembles tagged reasoning emitted in ordinary content', async () => {
    const server = await mockServer([{ events: taggedThinkingEvents }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, {
      model: 'deepseek-v4-flash',
      messages: [],
    })
    expect(result.message.content).toEqual([
      { type: 'reasoning', text: 'plan' },
      { type: 'text', text: 'answer' },
    ])
    expect(result.finish).toEqual({ kind: 'stop' })
  })

  it('parses tagged reasoning for a custom model without reasoning metadata', async () => {
    const server = await mockServer([{ events: taggedThinkingEvents }])
    const ctx = await harness(server.url, {
      models: [{ id: 'gateway-model', name: 'Gateway model' }],
    })
    const info = await ctx.llm.resolveModelInfo('deepseek', 'gateway-model')
    expect(info).not.toHaveProperty('reasoning')
    const result = await assemble(ctx, { model: 'gateway-model', messages: [] })
    expect(result.message.content).toEqual([
      { type: 'reasoning', text: 'plan' },
      { type: 'text', text: 'answer' },
    ])
  })

  it('adds the non-secret credential source to usage chunks', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url)
    let source: string | undefined
    for await (const chunk of ctx.llm.stream({
      provider: 'deepseek', model: 'deepseek-v4-flash', messages: [],
    })) {
      if (chunk.type === 'usage') source = chunk.credentialSource
    }
    expect(source).toBe('process')
  })

  it('merges profile headers with Harness attribution winning', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url, {
      headers: { 'x-company': 'private', 'User-Agent': 'wrong' },
    })
    await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    expect(server.headers[0]?.['x-company']).toBe('private')
    expect(server.headers[0]?.['user-agent']).toBe(userAgent())
  })

  it('forwards common stream options and profile reasoning', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url, {
      reasoning: 'max',
      cacheRetention: 'none',
      transport: 'sse',
      timeoutMs: 5000,
      websocketConnectTimeoutMs: 3000,
      streamIdleTimeoutMs: 10_000,
      thinkingBudgets: { high: 2048 },
    })
    await assemble(ctx, {
      model: 'deepseek-v4-flash',
      messages: [],
      temperature: 0.2,
      maxTokens: 77,
      sessionId: 'session-for-pi' as never,
    })
    expect(server.requests[0]).toMatchObject({
      model: 'deepseek-v4-flash',
      temperature: 0.2,
      max_tokens: 77,
      thinking: { type: 'enabled' },
      reasoning_effort: 'max',
    })
  })

  it('uses a dynamic request effort and reports unsupported efforts before network I/O', async () => {
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    const ctx = await harness(server.url, { reasoning: 'max' })

    await assemble(ctx, {
      model: 'deepseek-flash',
      reasoningEffort: ReasoningEffortId('high'),
      messages: [],
    })
    expect(server.requests[0]).toMatchObject({ reasoning_effort: 'high' })

    await assemble(ctx, {
      model: 'deepseek-flash',
      reasoningEffort: ReasoningEffortId('off'),
      messages: [],
    })
    expect(server.requests[1]).toMatchObject({ thinking: { type: 'disabled' } })
    expect(server.requests[1]).not.toHaveProperty('reasoning_effort')

    const unsupported = await assemble(ctx, {
      model: 'deepseek-flash',
      reasoningEffort: ReasoningEffortId('xhigh'),
      messages: [],
    })
    expect(unsupported.finish).toMatchObject({
      kind: 'error',
      failure: { code: 'UNSUPPORTED_REASONING_EFFORT' },
    })
    expect(server.requests).toHaveLength(2)
  })

  it('preserves omitted profile options when constructing the adapter directly', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['deepseek'], adapterOf({
      deepseek: { apiKeyEnv: 'PI_TEST_KEY', baseURL: server.url },
    }))

    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [] })

    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
  })

  it('names a route by its displayName, and by its own key once the profiles drop it', () => {
    const adapter = adapterOf({ 'acme-gateway': {
      displayName: 'Acme Gateway',
      api: 'openai-completions',
      baseURL: 'https://acme.test/v1',
      models: [{ id: 'acme-large' }],
    } })
    expect(adapter.providerInfo('acme-gateway')).toEqual({ id: 'acme-gateway', name: 'Acme Gateway' })

    // The registry and the profiles can disagree for a moment: a refused
    // registration swap leaves the previous routes serving while resolution
    // has already moved on, so a selector may ask about a route the current
    // profiles no longer describe. It gets the key rather than nothing.
    expect(adapter.providerInfo('departed')).toEqual({ id: 'departed', name: 'departed' })
  })

  it('reports unsupported stop sequences rather than silently ignoring them', async () => {
    const server = await mockServer([])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [], stop: ['END'] })
    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'UNSUPPORTED_OPTION' } })
    expect(server.requests).toEqual([])
  })

  it('reports unknown catalog models before network I/O', async () => {
    const server = await mockServer([])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'not-in-the-catalog', messages: [] })
    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'UNKNOWN_MODEL' } })
    expect(server.requests).toEqual([])
  })

  it('uses the catalog API implementation, including OpenAI Responses', async () => {
    const server = await mockServer([{ status: 401, body: JSON.stringify({ error: { message: 'expected mock failure' } }) }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: { openai: { apiKeyEnv: 'PI_TEST_KEY', baseURL: `${server.url}/v1` } },
    })
    const result = await assemble(ctx, { provider: 'openai', model: 'gpt-4.1', messages: [] })
    expect(result.finish.kind).toBe('error')
    expect(server.paths).toEqual(['/v1/responses'])
  })

  it('resolves attachment and filesystem services mounted after the adapter when dispatching an image', async () => {
    const server = await mockServer([{ status: 401, body: JSON.stringify({ error: { message: 'expected mock failure' } }) }])
    const attachmentId = AttachmentId(`sha256:${'a'.repeat(64)}`)
    const ref: ImageAttachmentRef = {
      attachmentId,
      mediaType: 'image/png',
      bytes: 1,
      width: 1,
      height: 1,
    }
    const readImage = vi.fn((_ref: ImageAttachmentRef): Promise<StoredImageAttachment> =>
      Promise.resolve({ ref, data: Uint8Array.of(1) }))
    const readImageRequest = vi.fn((
      value: ImageAttachmentRef,
      _target: ImageRequestTarget,
      _signal?: AbortSignal,
    ): Promise<RequestImageAttachment> => (
      Promise.resolve({
        variantId: ImageVariantId(`sha256:${'b'.repeat(64)}`),
        attachment: value,
        data: Uint8Array.of(1),
        mediaType: value.mediaType,
        bytes: 1,
        width: value.width,
        height: value.height,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: true,
      })
    ))

    class LateAttachmentStore extends AttachmentStore {
      readonly imageLimits: ImageAttachmentLimits = {
        maxImageBytes: 1,
        maxImagesPerMessage: 1,
        maxMessageImageBytes: 1,
        maxImagePixels: 1,
        maxImageDimension: 2000,
        mediaTypes: ['image/png'],
      }

      validateImage(_input: SaveImageAttachment): Promise<void> {
        return Promise.reject(new Error('not used'))
      }

      saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
        return Promise.reject(new Error('not used'))
      }

      readImage(value: ImageAttachmentRef): Promise<StoredImageAttachment> {
        return readImage(value)
      }

      override imageHostPath(_ref: ImageAttachmentRef): string {
        return HOST_IMAGE_PATH
      }

      override readImageRequest(
        value: ImageAttachmentRef,
        policy: ImageRequestTarget,
        signal?: AbortSignal,
      ): Promise<RequestImageAttachment> {
        return readImageRequest(value, policy, signal)
      }
    }

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: { openai: { apiKeyEnv: 'PI_TEST_KEY', baseURL: `${server.url}/v1` } },
    })
    await ctx.plugin(LateAttachmentStore)
    await ctx.plugin(MappedFileSystem)

    const result = await assemble(ctx, {
      provider: 'openai',
      model: 'gpt-4.1',
      messages: [createUserMessage({
        content: [{ type: 'image', attachment: ref }],
        source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      })],
    })

    expect(result.finish.kind).toBe('error')
    expect(readImageRequest).toHaveBeenCalledWith(ref, {
      width: 1,
      height: 1,
      imageTargetBytes: 768 * 1024,
      maxImageBytes: 768 * 1024,
    }, expect.any(AbortSignal))
    expect(JSON.stringify(server.requests[0])).toContain(MODEL_IMAGE_PATH)
    expect(server.paths).toEqual(['/v1/responses'])
  })

  it('forces one wire request for an SDK-retryable provider failure', async () => {
    const server = await mockServer([
      {
        status: 429,
        headers: { 'retry-after-ms': '1' },
        body: JSON.stringify({ error: { message: 'retryable provider failure' } }),
      },
      { status: 500, body: JSON.stringify({ error: { message: 'hidden SDK retry' } }) },
      { status: 500, body: JSON.stringify({ error: { message: 'second hidden SDK retry' } }) },
    ])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: { openai: { apiKeyEnv: 'PI_TEST_KEY', baseURL: `${server.url}/v1` } },
    })

    const result = await assemble(ctx, { provider: 'openai', model: 'gpt-4.1', messages: [] })

    expect(result.finish).toMatchObject({ kind: 'error' })
    expect(server.paths).toEqual(['/v1/responses'])
  })

  it('uses OpenAI Responses against an Azure project v1 path with its API key header', async () => {
    const server = await mockServer([{ status: 401, body: JSON.stringify({ error: { message: 'expected mock failure' } }) }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        openai: {
          apiKeyEnv: 'PI_TEST_KEY',
          baseURL: `${server.url}/api/projects/openai/openai/v1`,
          headers: { 'api-key': 'test-key', Authorization: '' },
        },
      },
    })
    const result = await assemble(ctx, { provider: 'openai', model: 'gpt-5.5', messages: [] })
    expect(result.finish.kind).toBe('error')
    expect(server.paths).toEqual(['/api/projects/openai/openai/v1/responses'])
    expect(server.headers[0]?.['api-key']).toBe('test-key')
    expect(server.headers[0]?.authorization).toBe('')
  })

  it.each([
    [401, 'AUTH'],
    [400, 'INVALID_REQUEST'],
    [429, 'RATE_LIMIT'],
    [500, 'SERVER'],
  ] as const)('maps HTTP %s failures to %s', async (status, code) => {
    const server = await mockServer([{ status, body: JSON.stringify({ error: { message: `provider ${status}` } }) }])
    const ctx = await harness(server.url)
    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    expect(result.finish).toMatchObject({ kind: 'error', failure: { code } })
    expect(server.paths).toEqual(['/chat/completions'])
  })

  it('does not switch on a 5xx response even when it is HTML', async () => {
    const server = await mockServer([{
      status: 503,
      body: '<html>upstream unavailable</html>',
      headers: { 'content-type': 'text/html; charset=utf-8' },
    }])
    const ctx = await harness(server.url)

    const result = await assemble(ctx, { model: 'deepseek-v4-flash', messages: [] })

    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'SERVER' } })
    expect(server.paths).toEqual(['/chat/completions'])
  })

  it('falls back from a root HTML response to the /v1 stream endpoint', async () => {
    const server = await mockServer([
      {
        body: '<!doctype html><title>gateway landing page</title>',
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
      { events: textEvents },
    ])
    const ctx = await harness(server.url)

    const result = await assemble(ctx, { model: 'deepseek-v4-flash', messages: [] })

    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.paths).toEqual(['/chat/completions', '/v1/chat/completions'])
  })

  it('falls back from a /v1 endpoint to the root endpoint', async () => {
    const server = await mockServer([
      { status: 404, body: JSON.stringify({ error: { message: 'wrong path' } }) },
      { events: textEvents },
    ])
    const ctx = await harness(`${server.url}/v1`)

    const result = await assemble(ctx, { model: 'deepseek-v4-flash', messages: [] })

    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.paths).toEqual(['/v1/chat/completions', '/chat/completions'])
  })

  it('falls back on an explicit 405 path response', async () => {
    const server = await mockServer([
      { status: 405, body: JSON.stringify({ error: { message: 'method not served here' } }) },
      { events: textEvents },
    ])
    const ctx = await harness(server.url)

    await expect(assemble(ctx, { model: 'deepseek-v4-flash', messages: [] })).resolves.toMatchObject({
      message: { content: [{ type: 'text', text: 'hello' }] },
    })
    expect(server.paths).toEqual(['/chat/completions', '/v1/chat/completions'])
  })

  it('remembers a successful alternate endpoint for the next request', async () => {
    const server = await mockServer([
      { status: 404, body: JSON.stringify({ error: { message: 'wrong path' } }) },
      { events: textEvents },
      { events: textEvents },
    ])
    const ctx = await harness(server.url)

    await expect(assemble(ctx, { model: 'deepseek-v4-flash', messages: [] })).resolves.toMatchObject({
      message: { content: [{ type: 'text', text: 'hello' }] },
    })
    await expect(assemble(ctx, { model: 'deepseek-v4-flash', messages: [] })).resolves.toMatchObject({
      message: { content: [{ type: 'text', text: 'hello' }] },
    })
    expect(server.paths).toEqual(['/chat/completions', '/v1/chat/completions', '/v1/chat/completions'])
  })

  it('clears endpoint memory when the captured profile snapshot changes', async () => {
    const server = await mockServer([
      { status: 404, body: JSON.stringify({ error: { message: 'wrong path' } }) },
      { events: textEvents },
      { events: textEvents },
    ])
    let profiles = resolveProfiles({
      gateway: {
        api: 'openai-completions',
        baseURL: server.url,
        models: [{ id: 'gateway-model' }],
      },
    })
    // Build a stable profile callback so the adapter can observe the explicit
    // generation change rather than a new map on every read.
    const endpointCache = new LlmEndpointResolutionCache()
    endpointCache.set('openai-completions', server.url, `${server.url}/stale`)
    const cachedAdapter = new PiAiAdapter({
      profiles: () => profiles,
      resolveApiKey: () => Promise.resolve('test-key'),
      auth: memoryAuth(),
      endpointCache,
    })
    const drain = async (): Promise<void> => {
      for await (const _chunk of cachedAdapter.stream({
        provider: 'gateway', model: 'gateway-model', messages: [],
      })) { /* drain */ }
    }

    await drain()
    profiles = resolveProfiles({
      gateway: {
        api: 'openai-completions',
        baseURL: server.url,
        headers: { 'x-profile-generation': 'two' },
        models: [{ id: 'gateway-model' }],
      },
    })
    await drain()

    expect(server.paths).toEqual(['/chat/completions', '/v1/chat/completions', '/chat/completions'])
  })

  it('keeps a new discovery result after an owning profile invalidation', async () => {
    const server = await mockServer([
      { status: 404, body: JSON.stringify({ error: { message: 'wrong path' } }) },
      { events: textEvents },
      { events: textEvents },
    ])
    let profiles = resolveProfiles({
      gateway: {
        api: 'openai-completions',
        baseURL: server.url,
        models: [{ id: 'gateway-model' }],
      },
    })
    const endpointCache = new LlmEndpointResolutionCache()
    const adapter = new PiAiAdapter({
      profiles: () => profiles,
      resolveApiKey: () => Promise.resolve('test-key'),
      auth: memoryAuth(),
      endpointCache,
    })
    const drain = async (): Promise<void> => {
      for await (const _chunk of adapter.stream({
        provider: 'gateway', model: 'gateway-model', messages: [],
      })) { /* drain */ }
    }

    await drain()
    profiles = resolveProfiles({
      gateway: {
        api: 'openai-completions',
        baseURL: server.url,
        headers: { 'x-profile-generation': 'two' },
        models: [{ id: 'gateway-model' }],
      },
    })
    // The profile owner clears the old generation, then discovery resolves the
    // new profile before its first request and stores the alternate candidate.
    endpointCache.clear()
    endpointCache.set('openai-completions', server.url, `${server.url}/v1`)
    await drain()

    expect(server.paths).toEqual(['/chat/completions', '/v1/chat/completions', '/v1/chat/completions'])
  })

  it('does not let an older in-flight stream repopulate a newer endpoint cache', async () => {
    const server = await mockServer([
      { status: 404, body: JSON.stringify({ error: { message: 'wrong path' } }) },
      { events: textEvents, delayMs: 80 },
    ])
    let profiles = resolveProfiles({
      gateway: {
        api: 'openai-completions',
        baseURL: server.url,
        models: [{ id: 'gateway-model' }],
      },
    })
    const endpointCache = new LlmEndpointResolutionCache()
    const adapter = new PiAiAdapter({
      profiles: () => profiles,
      resolveApiKey: () => Promise.resolve('test-key'),
      auth: memoryAuth(),
      endpointCache,
    })
    const pending = (async (): Promise<void> => {
      for await (const _chunk of adapter.stream({
        provider: 'gateway', model: 'gateway-model', messages: [],
      })) { /* drain */ }
    })()
    while (server.paths.length < 2) await new Promise<void>(resolve => setImmediate(resolve))

    profiles = resolveProfiles({
      gateway: {
        api: 'openai-completions',
        baseURL: server.url,
        headers: { 'x-profile-generation': 'two' },
        models: [{ id: 'gateway-model' }],
      },
    })
    endpointCache.clear()
    // Model discovery for the new profile selected the root candidate.
    endpointCache.set('openai-completions', server.url, `${server.url}/`)
    await pending

    expect(endpointCache.get('openai-completions', server.url)).toBe(`${server.url}/`)
  })

  it('does not delete a newer cache generation when an older attempt mismatches', async () => {
    const requests: string[] = []
    const sse = textEvents.map(event => `data: ${event}\n\n`).join('')
    const endpointCache = new LlmEndpointResolutionCache()
    const profiles = resolveProfiles({
      gateway: {
        api: 'openai-completions',
        baseURL: 'https://cache-generation.example',
        models: [{ id: 'gateway-model' }],
      },
    })
    const adapter = new PiAiAdapter({
      profiles: () => profiles,
      resolveApiKey: () => Promise.resolve('test-key'),
      auth: memoryAuth(),
      endpointCache,
    })
    vi.stubGlobal('fetch', async (input: string | URL) => {
      requests.push(String(input))
      if (requests.length === 1) {
        // Simulate the profile owner publishing a newer discovery result while
        // this request is waiting for its response headers.
        endpointCache.clear()
        return new Response('<html>wrong prefix</html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      }
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    try {
      const chunks = []
      for await (const chunk of adapter.stream({
        provider: 'gateway', model: 'gateway-model', messages: [],
      })) chunks.push(chunk)
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      expect(requests).toEqual([
        'https://cache-generation.example/chat/completions',
        'https://cache-generation.example/v1/chat/completions',
      ])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reports a malformed response when both endpoint candidates are rejected', async () => {
    const server = await mockServer([
      {
        body: '<!doctype html><title>root</title>',
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
      {
        body: '<!doctype html><title>v1</title>',
        headers: { 'content-type': 'text/html; charset=utf-8' },
      },
    ])
    const ctx = await harness(server.url)

    const result = await assemble(ctx, { model: 'deepseek-v4-flash', messages: [] })

    expect(result.finish).toMatchObject({
      kind: 'error',
      failure: { code: 'MALFORMED_RESPONSE', status: 200 },
    })
    if (result.finish.kind !== 'error') throw new Error('expected malformed-response finish')
    expect(result.finish.failure.message)
      .toMatch(/content-type "text\/html; charset=utf-8".*baseURL.*\/v1/)
    expect(server.paths).toEqual(['/chat/completions', '/v1/chat/completions'])
  })

  it.each(['root', 'v1'] as const)('sends Anthropic Messages to exactly /v1/messages from a %s base', async (form) => {
    const server = await mockServer([{ events: anthropicTextEvents, sseEvents: true }])
    const ctx = await harness(form === 'root' ? server.url : `${server.url}/v1`, {
      api: 'anthropic-messages',
      models: [{ id: 'claude-test', name: 'Claude test', maxTokens: 1024, contextWindow: 8192 }],
    })

    const result = await assemble(ctx, { model: 'claude-test', messages: [] })

    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.paths.map(path => new URL(path, 'http://localhost').pathname)).toEqual(['/v1/messages'])
    expect(server.headers[0]?.['x-api-key']).toBe('test-key')
    expect(server.headers[0]?.authorization).toBeUndefined()
  })

  it('keeps a genuine SSE truncation retryable', async () => {
    const server = await mockServer([{
      events: ['{"choices":[{"delta":{"role":"assistant","content":""},"index":0,"finish_reason":null}]}'],
    }])
    const ctx = await harness(server.url)

    const result = await assemble(ctx, { model: 'deepseek-v4-flash', messages: [] })

    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'TRANSPORT' } })
    if (result.finish.kind !== 'error') throw new Error('expected error finish')
    expect(result.finish.failure).not.toHaveProperty('status')
    expect(server.paths).toEqual(['/chat/completions'])
  })

  it('uses the resolved catalog context window for usage-based overflow detection', async () => {
    const model = getBuiltinModels('deepseek').find(candidate => candidate.id === 'deepseek-flash')
    if (model === undefined) throw new Error('deepseek-flash missing from pi-ai test catalog')
    const events = [
      '{"choices":[{"delta":{"role":"assistant","content":""},"index":0,"finish_reason":null}]}',
      JSON.stringify({
        choices: [{ delta: {}, index: 0, finish_reason: 'stop' }],
        usage: { prompt_tokens: model.contextWindow + 1, completion_tokens: 0 },
      }),
      '[DONE]',
    ]
    const server = await mockServer([{ events }])
    const ctx = await harness(server.url)

    const result = await assemble(ctx, { model: model.id, messages: [] })

    expect(result.finish).toEqual({
      kind: 'error',
      failure: {
        message: `pi-ai detected context overflow for model "${model.id}"`,
        code: CONTEXT_WINDOW_EXCEEDED_CODE,
      },
    })
  })

  it('stops the SDK request when the adapter idle watchdog expires', async () => {
    const server = await mockServer([{ holdOpen: true }])
    const ctx = await harness(server.url, { streamIdleTimeoutMs: 20 })
    const controller = new AbortController()
    onTestFinished(async () => {
      controller.abort()
      await ctx.fiber.dispose()
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const pending = assemble(ctx, { model: 'deepseek-flash', messages: [], signal: controller.signal })
    await server.requestReceived
    expect(server.closedResponses).toBe(0)
    await vi.advanceTimersByTimeAsync(20)
    vi.useRealTimers()

    const result = await pending
    expect(result.finish).toMatchObject({ kind: 'error', failure: { code: 'TIMEOUT' } })
    await server.responseClosed

    expect(server.paths).toEqual(['/chat/completions'])
    expect(server.closedResponses).toBe(1)
  })

  it('retains its model permit until the SDK response acknowledges cancellation', async () => {
    const ctx = await harness('https://pi-fixture.invalid/v1', { streamIdleTimeoutMs: 20 })
    onTestFinished(() => ctx.fiber.dispose())
    const wireRead = Promise.withResolvers<undefined>()
    const cancelling = Promise.withResolvers<undefined>()
    const bodyEnded = Promise.withResolvers<undefined>()
    const released = Promise.withResolvers<undefined>()
    const caller = new AbortController()
    const uncertain = vi.fn(async () => {})
    const release = vi.fn(async () => { released.resolve(undefined) })
    ctx.provide('resourceBudget', { acquire: async () => ({ signal: new AbortController().signal, uncertain, release }) })
    const body = new ReadableStream<Uint8Array>({
      pull() { wireRead.resolve(undefined) },
      cancel() {
        cancelling.resolve(undefined)
        return bodyEnded.promise
      },
    }, { highWaterMark: 0 })
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const pending = assemble(ctx, { model: 'deepseek-flash', messages: [], signal: caller.signal })
      await wireRead.promise
      await vi.advanceTimersByTimeAsync(20)
      expect((await pending).finish).toMatchObject({ kind: 'error', failure: { code: 'TIMEOUT' } })
      await cancelling.promise
      expect(uncertain).toHaveBeenCalledOnce()
      expect(release).not.toHaveBeenCalled()
      bodyEnded.resolve(undefined)
      await released.promise
      expect(release).toHaveBeenCalledOnce()
    } finally {
      caller.abort()
      bodyEnded.resolve(undefined)
      vi.useRealTimers()
      fetch.mockRestore()
    }
  })
})

describe('provider profile lifecycle', () => {
  it('keeps adapter helpers off the package root', () => {
    for (const helper of [
      'resolveProfiles',
      'toPiContext',
      'toPiReplayState',
      'toPiAssistant',
      'mapStopReason',
      'mapUsage',
      'toStreamChunks',
    ]) expect(LlmPiAi).not.toHaveProperty(helper)
  })

  it('registers every profile atomically and unregisters on dispose', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const fiber = await ctx.plugin(LlmPiAi, {
      providers: {
        openai: {
          retryPolicy: {
            mode: 'always',
            backoff: { initialDelayMs: 25, maxDelayMs: 100, jitterRatio: 0.2 },
          },
        },
        anthropic: {},
      },
    })
    expect(ctx.llm.listProviders()).toEqual([
      { id: 'openai', name: 'openai' },
      { id: 'anthropic', name: 'anthropic' },
    ])
    expect(ctx.llm.providerRetryPolicy('openai')).toEqual({
      mode: 'always',
      initialDelayMs: 25,
      maxDelayMs: 100,
      jitterRatio: 0.2,
    })
    expect(ctx.llm.providerRetryPolicy('anthropic')).toMatchObject({
      mode: 'normal',
      maxRetries: 5,
    })
    await fiber.dispose()
    expect(ctx.llm.listProviders()).toEqual([])
  })

  it('exposes the installed pi-ai model catalog through provider-neutral metadata', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, { providers: { openai: {} } })
    const models = await ctx.llm.listModels('openai')
    expect(models.find(model => model.id === 'gpt-4.1')).toEqual({
      provider: 'openai', id: 'gpt-4.1', name: 'GPT-4.1',
      inputModalities: ['text', 'image'],
    })
    expect(models.every(model => model.provider === 'openai')).toBe(true)
    const info = await ctx.llm.resolveModelInfo('openai', 'gpt-4.1')
    expect(typeof info.context?.contextWindow).toBe('number')
  })

  it('exposes pi-ai model thinking levels verbatim without inventing a provider default', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: { deepseek: {}, openai: {} },
    })

    await expect(ctx.llm.resolveModelInfo('deepseek', 'deepseek-flash'))
      .resolves.toMatchObject({
        reasoning: {
          efforts: [
            { id: ReasoningEffortId('off'), name: 'Off' },
            { id: ReasoningEffortId('low'), name: 'Low' },
            { id: ReasoningEffortId('high'), name: 'High' },
            { id: ReasoningEffortId('max'), name: 'Max' },
          ],
        },
      })
    const extended = await ctx.llm.resolveModelInfo('openai', 'gpt-5.6-sol')
    expect(extended.reasoning?.efforts.map(effort => effort.id)).toEqual([
      ReasoningEffortId('off'),
      ReasoningEffortId('low'),
      ReasoningEffortId('medium'),
      ReasoningEffortId('high'),
      ReasoningEffortId('xhigh'),
      ReasoningEffortId('max'),
    ])
    // A catalog model without reasoning is the same case as a hand-declared
    // one: pi-ai reports the single level `off`, which translates to omitting
    // the reasoning option — exactly what naming no effort already does. The
    // capability is reported unavailable rather than offering that control.
    expect((await ctx.llm.resolveModelInfo('openai', 'gpt-4.1')).reasoning).toBeUndefined()
  })

  it('uses a supported profile reasoning value as the model default and rejects an unsupported one', async () => {
    const supported = new Context()
    await supported.plugin(LlmRuntime)
    await supported.plugin(LlmPiAi, {
      providers: { deepseek: { reasoning: 'max' } },
    })
    await expect(supported.llm.resolveModelInfo('deepseek', 'deepseek-flash'))
      .resolves.toMatchObject({ reasoning: { defaultEffort: ReasoningEffortId('max') } })

    // A profile level this model cannot take DESCRIBES as no default rather
    // than failing: resolveModelInfo builds the model catalog, and a catalog
    // that throws takes its whole provider out of every picker — one mis-set
    // field would hide every model on the route, including the ones that do
    // support the level. The request path below is where it is refused.
    const unsupported = new Context()
    await unsupported.plugin(LlmRuntime)
    await unsupported.plugin(LlmPiAi, {
      providers: { deepseek: { reasoning: 'medium' } },
    })
    const described = await unsupported.llm.resolveModelInfo('deepseek', 'deepseek-flash')
    expect(described.reasoning?.defaultEffort).toBeUndefined()
    expect(described.reasoning?.efforts.length).toBeGreaterThan(0)
    await expect(assemble(unsupported, {
      provider: 'deepseek', model: 'deepseek-flash', messages: [],
    })).resolves.toMatchObject({
      finish: { kind: 'error', failure: { code: 'UNSUPPORTED_REASONING_EFFORT' } },
    })

    const disabled = new Context()
    await disabled.plugin(LlmRuntime)
    await disabled.plugin(LlmPiAi, {
      providers: { deepseek: { reasoning: 'off' } },
    })
    await expect(disabled.llm.resolveModelInfo('deepseek', 'deepseek-flash'))
      .resolves.toMatchObject({ reasoning: { defaultEffort: ReasoningEffortId('off') } })
  })

  it('serves declared reasoning efforts to selectors and honours the profile default', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'openai-completions',
          baseURL: 'https://acme.test/v1',
          reasoning: 'high',
          models: [{
            id: 'acme-think',
            contextWindow: 65_536,
            maxTokens: 4096,
            reasoningEfforts: { off: null, low: 'low', high: 'high' },
          }],
        },
      },
    })

    // Declared levels reach the same seam catalog metadata does, so the
    // effort picker works for a model pi-ai has never heard of.
    await expect(ctx.llm.resolveModelInfo('acme-gateway', 'acme-think')).resolves.toMatchObject({
      reasoning: {
        efforts: [
          { id: ReasoningEffortId('off'), name: 'Off' },
          { id: ReasoningEffortId('low'), name: 'Low' },
          { id: ReasoningEffortId('high'), name: 'High' },
        ],
        defaultEffort: ReasoningEffortId('high'),
      },
    })
  })

  it('sends the declared wire spelling and refuses undeclared levels before network I/O', async () => {
    vi.stubEnv('PI_TEST_KEY', 'test-key')
    const server = await mockServer([{ events: textEvents }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'openai-completions',
          baseURL: `${server.url}/v1`,
          models: [{
            id: 'acme-think',
            contextWindow: 65_536,
            maxTokens: 4096,
            reasoningEfforts: { off: null, high: 'ultra' },
          }],
        },
      },
    })

    await assemble(ctx, {
      provider: 'acme-gateway',
      model: 'acme-think',
      reasoningEffort: ReasoningEffortId('high'),
      messages: [],
    })
    // The declared value, not the canonical level name, goes on the wire.
    expect(server.requests[0]).toMatchObject({ reasoning_effort: 'ultra' })

    const undeclared = await assemble(ctx, {
      provider: 'acme-gateway',
      model: 'acme-think',
      reasoningEffort: ReasoningEffortId('max'),
      messages: [],
    })
    expect(undeclared.finish).toMatchObject({
      kind: 'error',
      failure: { code: 'UNSUPPORTED_REASONING_EFFORT' },
    })
    expect(server.requests).toHaveLength(1)
  })

  it('dispatches the compat-switched dialect on a declared route', async () => {
    vi.stubEnv('PI_TEST_KEY', 'test-key')
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'openai-completions',
          baseURL: `${server.url}/v1`,
          // Without the switch pi-ai guesses the dialect from the endpoint
          // URL, and a private gateway's URL says nothing.
          compat: { thinkingFormat: 'deepseek' },
          models: [{
            id: 'acme-think',
            contextWindow: 65_536,
            maxTokens: 4096,
            reasoningEfforts: { off: null, high: 'high' },
          }],
        },
      },
    })
    const prompt = (effort: string): Promise<unknown> => assemble(ctx, {
      provider: 'acme-gateway',
      model: 'acme-think',
      reasoningEffort: ReasoningEffortId(effort),
      messages: [],
    })

    await prompt('high')
    expect(server.requests[0]).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'high' })

    await prompt('off')
    expect(server.requests[1]).toMatchObject({ thinking: { type: 'disabled' } })
    expect(server.requests[1]).not.toHaveProperty('reasoning_effort')
  })

  it('sends the developer role to a private gateway only when it declares support', async () => {
    vi.stubEnv('PI_TEST_KEY', 'test-key')
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'openai-completions',
          baseURL: `${server.url}/v1`,
          models: [
            // pi-ai sends a reasoning model's system prompt as `developer`
            // only to api.openai.com, because most OpenAI-compatible gateways
            // reject that role.
            { id: 'acme-think', reasoningEfforts: { off: null, high: 'high' }, compat: { supportsDeveloperRole: true } },
            { id: 'acme-guess', reasoningEfforts: { off: null, high: 'high' } },
          ],
        },
      },
    })
    const roles = async (model: string): Promise<string[]> => {
      await assemble(ctx, {
        provider: 'acme-gateway',
        model,
        reasoningEffort: ReasoningEffortId('high'),
        system: 'you are a harness',
        messages: [],
      })
      const request = server.requests.at(-1) as { messages: { role: string }[] }
      return request.messages.map(message => message.role)
    }

    expect(await roles('acme-think')).toEqual(['developer'])
    // The switch is the only thing that changes it: the same route, same
    // endpoint, same reasoning declaration still gets pi-ai's guess.
    expect(await roles('acme-guess')).toEqual(['system'])
  })

  it('sends a declared off value as the effort parameter instead of omitting it', async () => {
    vi.stubEnv('PI_TEST_KEY', 'test-key')
    const server = await mockServer([{ events: textEvents }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'openai-completions',
          baseURL: `${server.url}/v1`,
          models: [{
            id: 'acme-think',
            contextWindow: 65_536,
            maxTokens: 4096,
            reasoningEfforts: { off: 'none', high: 'high' },
          }],
        },
      },
    })

    // The adapter strips a selected Off to "no reasoning option", and pi-ai's
    // dispatch reads thinkingLevelMap.off exactly then — so the declared value
    // still reaches the wire, which is the README's promise for `off: none`.
    await assemble(ctx, {
      provider: 'acme-gateway',
      model: 'acme-think',
      reasoningEffort: ReasoningEffortId('off'),
      messages: [],
    })
    expect(server.requests[0]).toMatchObject({ reasoning_effort: 'none' })
  })

  it('holds back reasoning_effort when the endpoint cannot take it', async () => {
    vi.stubEnv('PI_TEST_KEY', 'test-key')
    const server = await mockServer([{ events: textEvents }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: 'PI_TEST_KEY',
          api: 'openai-completions',
          baseURL: `${server.url}/v1`,
          compat: { supportsReasoningEffort: false },
          models: [{
            id: 'acme-think',
            contextWindow: 65_536,
            maxTokens: 4096,
            reasoningEfforts: { off: null, high: 'high' },
          }],
        },
      },
    })

    await assemble(ctx, {
      provider: 'acme-gateway',
      model: 'acme-think',
      reasoningEffort: ReasoningEffortId('high'),
      messages: [],
    })
    expect(server.requests[0]).not.toHaveProperty('reasoning_effort')
  })

  it('accepts absent credentials for pi-ai ambient authentication', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'ambient-key')
    const server = await mockServer([{ events: textEvents }])
    // A profile that names no reference at all is the one case that defers to
    // pi-ai's own provider-native discovery.
    const ctx = await harness(server.url, { apiKeyEnv: undefined })
    await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    expect(server.headers[0]?.authorization).toBe('Bearer ambient-key')
  })

  it('falls back to the ambient environment for apiKeyEnv without the credentials seam', async () => {
    vi.stubEnv('PI_CUSTOM_REF_KEY', 'custom-ref-key')
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url, { apiKey: undefined, apiKeyEnv: 'PI_CUSTOM_REF_KEY' })
    await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    expect(server.headers[0]?.authorization).toBe('Bearer custom-ref-key')
  })

  it('fails a named-but-missing apiKeyEnv instead of using another ambient key', async () => {
    // The exact confusion this guards: the named reference is empty while an
    // unrelated provider key sits in the environment. Deferring to pi-ai's own
    // discovery here would authenticate as another tenant.
    vi.stubEnv('PI_CUSTOM_REF_KEY', '')
    vi.stubEnv('DEEPSEEK_API_KEY', 'ambient-key')
    const server = await mockServer([{ events: textEvents }])
    const ctx = await harness(server.url, { apiKey: undefined, apiKeyEnv: 'PI_CUSTOM_REF_KEY' })
    const first = await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    expect(first.finish).toMatchObject({ kind: 'error', failure: { code: 'MISSING_CREDENTIAL' } })
    const second = await assemble(ctx, { model: 'deepseek-flash', messages: [] })
    expect(second.finish.kind).toBe('error')
    if (second.finish.kind !== 'error') throw new Error('expected an error finish')
    expect(second.finish.failure.message).toMatch(/provider route "deepseek".*PI_CUSTOM_REF_KEY/s)
    expect(server.requests).toHaveLength(0)
  })

  it('validates empty, underspecified, legacy-shaped, and explicitly blank profiles', () => {
    expect(DEFAULT_MAX_REQUEST_IMAGE_BYTES).toBe(20 * 1024 * 1024)
    // Empty and omitted dicts are the dormant zero-route posture, not errors.
    expect(resolveProfiles({}).size).toBe(0)
    expect(resolveProfiles(undefined).size).toBe(0)
    expect(() => resolveProfiles({ '': {} })).toThrow(/non-empty/)
    // A route the installed catalog does not ship is allowed, but it has no
    // defaults to fall back on: it must describe its own models.
    expect(() => resolveProfiles({ 'not-real': {} })).toThrow(/resolves no models/)
    // The pre-release array shape and its per-profile provider field fail
    // loud with migration directions instead of half-working.
    expect(() => resolveProfiles([{ provider: 'openai' }] as never)).toThrow(/dict keyed by provider/)
    expect(() => resolveProfiles({ openai: { provider: 'openai' } as never })).toThrow(/moved to the providers dict key/)
    expect(() => resolveProfiles({ openai: { baseURL: '' } })).toThrow(/empty baseURL/)
    expect(() => resolveProfiles({ openai: { apiKeyEnv: 'not-a-var!' } })).toThrow(/must match/)
    expect(() => resolveProfiles({ openai: { maxRequestImageBytes: 0 } })).toThrow(/maxRequestImageBytes/)
    expect(resolveProfiles({ openai: {} }).get('openai')?.maxRequestImageBytes)
      .toBe(DEFAULT_MAX_REQUEST_IMAGE_BYTES)
    expect(resolveProfiles({ openai: { maxRequestImageBytes: 1024 } }).get('openai')?.maxRequestImageBytes)
      .toBe(1024)
  })

  it.each([
    ['bad header name', 'value'],
    ['x-company', 'line\nbreak'],
    ['x-company', '部署'],
  ])('rejects provider header %j when Fetch cannot represent the entry', (name, value) => {
    expect(() => resolveProfiles({ openai: { headers: { [name]: value } } }))
      .toThrow(`provider "openai" header "${name}" is not valid for Fetch`)
  })

  it.each(['maxRetries', 'maxRetryDelayMs'] as const)(
    'rejects removed profile field %s instead of silently restoring hidden SDK retries',
    async (field) => {
      const legacy = { [field]: 2 }
      expect(() => resolveProfiles({ openai: legacy })).toThrow(/removed.*agent recovery/i)
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      await expect(ctx.plugin(LlmPiAi, { providers: { openai: legacy } }))
        .rejects.toThrow(/removed.*agent recovery/i)
    },
  )

  it('rejects invalid stream tunables at plugin load', async () => {
    const invalid = [
      { timeoutMs: -1 },
      { websocketConnectTimeoutMs: -1 },
      { streamIdleTimeoutMs: 0 },
      { streamIdleTimeoutMs: Number.NaN },
      { streamIdleTimeoutMs: MAX_TIMER_DELAY_MS + 1 },
      { maxRequestImageBytes: 0 },
      { maxRequestImageBytes: 1.5 },
      { maxRequestImageBytes: Number.NaN },
    ]
    for (const entry of invalid) {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      await expect(ctx.plugin(LlmPiAi, { providers: { openai: { ...entry } } }))
        .rejects.toThrow()
    }
  })

  it('rejects invalid nested retryPolicy at the provider-profile boundary', async () => {
    expect(() => resolveProfiles({
      openai: { retryPolicy: { mode: 'always', backoff: { jitterRatio: -1 } } },
    })).toThrow(/retryPolicy\.backoff\.jitterRatio/)

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await expect(ctx.plugin(LlmPiAi, {
      providers: { openai: { retryPolicy: { mode: 'normal', maxRetries: -1 } } },
    })).rejects.toThrow(/retryPolicy/)
    expect(ctx.llm.listProviders()).toEqual([])
  })

  it('constructs the adapter directly and rejects routes it does not own', async () => {
    const adapter = adapterOf({ openai: {} })
    await expect(adapter.listModels('anthropic')).rejects.toMatchObject({ code: 'NO_ADAPTER' })
    await expect(adapter.resolveModel('anthropic', 'claude-sonnet-4'))
      .rejects.toMatchObject({ code: 'NO_ADAPTER' })
    await expect(adapter.resolveModel('openai', 'not-a-catalog-model'))
      .rejects.toMatchObject({ code: 'UNKNOWN_MODEL' })
    await expect((async () => {
      for await (const _chunk of adapter.stream({ provider: 'anthropic', model: 'claude-sonnet-4', messages: [] })) { /* drain */ }
    })()).rejects.toMatchObject({ code: 'NO_ADAPTER' })
    expect(new LlmError('x', 'X')).toBeInstanceOf(Error)
  })

  it('reports a deferred catalog failure as the route error', async () => {
    // Stored profiles resolve deferred so one route's catalog loss does not
    // take down the rest; the retained diagnostic surfaces at dispatch.
    const adapter = new PiAiAdapter({
      profiles: () => resolveProfiles({
        'acme-gateway': {
          api: 'openai-completions',
          baseURL: 'https://acme.test',
          modelOverrides: { m: { name: 'x' } },
        },
      }, 'deferred'),
      resolveApiKey: () => Promise.resolve('test-key'),
      auth: memoryAuth(),
    })
    await expect(adapter.resolveModel('acme-gateway', 'm'))
      .rejects.toMatchObject({ code: 'INVALID_CONFIG' })
    await expect(adapter.resolveModel('acme-gateway', 'm'))
      .rejects.toThrow(/a declared route spells every model out/)
  })

  it('reports a deferred per-model diagnostic before provider I/O', async () => {
    const adapter = new PiAiAdapter({
      profiles: () => resolveProfiles({
        deepseek: { modelOverrides: { 'no-such-model': { name: 'ghost' } } },
      }, 'deferred'),
      resolveApiKey: () => Promise.resolve('test-key'),
      auth: memoryAuth(),
    })
    await expect(adapter.resolveModel('deepseek', 'no-such-model'))
      .rejects.toMatchObject({ code: 'INVALID_CONFIG' })
    await expect(adapter.resolveModel('deepseek', 'no-such-model'))
      .rejects.toThrow(/installed catalog does not describe/)
  })

  it('keeps a catalog protocol outside the URL toggle set on its declared endpoint', async () => {
    const profiles = resolveProfiles({ mistral: {} })
    const model = profiles.get('mistral')?.piProvider?.getModels()[0]
    if (model === undefined) throw new Error('mistral catalog has no model for endpoint dispatch')
    const adapter = new PiAiAdapter({
      profiles: () => profiles,
      resolveApiKey: () => Promise.resolve('test-key'),
      auth: memoryAuth(),
    })
    const controller = new AbortController()
    controller.abort('test cancellation')
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'mistral', model: model.id, messages: [], signal: controller.signal,
    })) chunks.push(chunk)

    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
  })

  it('rejects unsupported or unresolved image input before provider I/O', async () => {
    const adapter = adapterOf({ openai: {}, deepseek: {} })
    const drain = async (options: Parameters<PiAiAdapter['stream']>[0]): Promise<void> => {
      for await (const _chunk of adapter.stream(options)) { /* drain */ }
    }

    await expect(drain({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      messages: [createUserMessage({
        content: [{ type: 'image', attachment: IMAGE_REF }],
        source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      })],
    })).rejects.toMatchObject({
      code: 'UNSUPPORTED_CONTENT',
      message: 'pi-ai model "deepseek-v4-pro" does not support image input',
    })
    await expect(drain({
      provider: 'openai',
      model: 'gpt-4.1',
      messages: [createUserMessage({
        content: [{ type: 'image', attachment: IMAGE_REF }],
        source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      })],
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    await expect(drain({
      provider: 'openai',
      model: 'gpt-4.1',
      messages: [createToolResultMessage({
        callId: 'call-outer' as never,
        content: [{ type: 'image', attachment: IMAGE_REF }],
        isError: false,
      })],
    })).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
  })

  it('validates profiles at the shared resolver boundary', () => {
    expect(() => resolveProfiles({
      openai: { streamIdleTimeoutMs: 0 },
    })).toThrow(/streamIdleTimeoutMs.*positive finite/)
    expect(() => resolveProfiles({
      openai: { streamIdleTimeoutMs: MAX_TIMER_DELAY_MS + 1 },
    })).toThrow(/streamIdleTimeoutMs.*no greater/)
  })
})

describe('abort wiring', () => {
  it('preserves an unknown pre-dispatch adapter Error exactly', async () => {
    const original = new Error('SDK context conversion exploded')
    const message = Object.defineProperty({}, 'content', {
      get() { throw original },
    })
    const adapter = adapterOf({ deepseek: {} })
    const drain = async (): Promise<void> => {
      for await (const _chunk of adapter.stream({
        provider: 'deepseek',
        model: 'deepseek-flash',
        messages: [message as never],
      })) { /* drain */ }
    }

    await expect(drain()).rejects.toBe(original)
  })

  it('lets a concurrent caller abort classify a pre-dispatch adapter failure', async () => {
    const controller = new AbortController()
    const original = new Error('conversion lost its caller')
    const message = Object.defineProperty({}, 'content', {
      get() {
        controller.abort('caller cancelled during conversion')
        throw original
      },
    })
    const adapter = adapterOf({ deepseek: {} })
    const drain = async (): Promise<void> => {
      for await (const _chunk of adapter.stream({
        provider: 'deepseek',
        model: 'deepseek-flash',
        messages: [message as never],
        signal: controller.signal,
      })) { /* drain */ }
    }

    await expect(drain()).rejects.toMatchObject({ code: 'ABORTED', cause: original })
  })

  it('resolves catalog endpoints without an override before honoring pre-abort', async () => {
    const adapter = adapterOf({ deepseek: {} })
    const controller = new AbortController()
    controller.abort('already stopped')
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'deepseek',
      model: 'deepseek-flash',
      messages: [],
      signal: controller.signal,
    })) chunks.push(chunk)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
  })

  it('honors a pre-aborted caller signal', async () => {
    const server = await mockServer([{ events: textEvents, delayMs: 20 }])
    const ctx = await harness(server.url)
    const controller = new AbortController()
    controller.abort('already stopped')
    const result = await assemble(ctx, { model: 'deepseek-flash', messages: [], signal: controller.signal })
    expect(result.finish.kind).toBe('aborted')
  })

  it('forwards an abort that arrives while provider streaming is active', async () => {
    const server = await mockServer([{ events: textEvents, delayMs: 30 }])
    const ctx = await harness(server.url)
    const controller = new AbortController()
    const resultPromise = assemble(ctx, {
      model: 'deepseek-flash', messages: [], signal: controller.signal,
    })
    setTimeout(() => { controller.abort('stopped during stream') }, 10)
    const result = await resultPromise
    expect(result.finish.kind).toBe('aborted')
  })

  it('aborts upstream when a consumer stops early', async () => {
    const server = await mockServer([{ events: textEvents, delayMs: 30 }])
    const ctx = await harness(server.url)
    for await (const chunk of ctx.llm.stream({ provider: 'deepseek', model: 'deepseek-flash', messages: [] })) {
      if (chunk.type === 'block-start') break
    }
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(server.requests).toHaveLength(1)
  })
})

it.each([
  new LlmError('missing credential', 'MISSING_CREDENTIAL'),
  new LlmError('invalid credential', 'INVALID_CREDENTIAL'),
  new Error('credential storage failed'),
])('distinguishes missing credentials from catalog failures: $message', async (error) => {
  const adapter = new PiAiAdapter({
    profiles: () => resolveProfiles({ deepseek: { apiKeyEnv: 'PI_TEST_KEY' } }),
    resolveApiKey: () => Promise.reject(error),
    auth: memoryAuth(),
  })
  if (error instanceof LlmError && error.code === 'MISSING_CREDENTIAL') {
    expect(await adapter.listModels('deepseek')).toEqual([])
  } else await expect(adapter.listModels('deepseek')).rejects.toBe(error)
})

it('keeps its configured catalog for a route naming no credential', async () => {
  const adapter = new PiAiAdapter({
    profiles: () => resolveProfiles({ deepseek: {} }),
    // The plugin resolves `undefined` for a profile without apiKeyEnv: pi-ai's
    // own auth owns the route, and the catalog stays offered.
    resolveApiKey: () => Promise.resolve(undefined),
    auth: memoryAuth(),
  })
  expect(await adapter.listModels('deepseek')).not.toHaveLength(0)
})

it('prices each occurrence for the selected gateway model without reading image bytes', () => {
  const adapter = adapterOf({ gateway: {
    api: 'openai-completions', baseURL: 'https://gateway.invalid', requestImageMaxDimension: 800,
    models: [{ id: 'vision', input: ['text', 'image'] }, { id: 'text', input: ['text'] }],
  } })
  const ref = { ...IMAGE_REF, width: 1600, height: 1000 }
  const image = { type: 'image', attachment: ref } as const
  const images = [image, { ...image, offloaded: true }, image] as const
  const handle = requestImageHandleText(ref, { width: 800, height: 500 })
  expect(adapter.imageRequestPricing('gateway', 'vision')?.priceImages(images)).toEqual([
    { visualTokens: 1372, text: handle },
    { visualTokens: 0, text: offloadedImageText(ref) },
    { visualTokens: 1372, text: handle },
  ])
  expect(adapter.imageRequestPricing('gateway', 'text')?.priceImages(images)).toEqual(
    images.map(() => ({ visualTokens: 0, text: textOnlyImageText(ref) })),
  )
  expect(adapter.imageRequestPricing('gateway', 'missing')).toBeUndefined()
})

it('resolves the exact pi-ai image budget for screenshot coordinates', () => {
  const adapter = adapterOf({ deepseek: { apiKeyEnv: 'PI_TEST_KEY', requestImagePixelBudget: 10_000, requestImageMaxBytes: 50_000 } })
  expect(adapter.imageRequestTarget('deepseek', 'deepseek-flash', { ...IMAGE_REF, width: 1000, height: 1000 }))
    .toEqual({ width: 100, height: 100, maxImageBytes: 50_000, imageTargetBytes: 50_000 })
  expect(() => adapter.imageRequestTarget('missing', 'deepseek-flash', IMAGE_REF)).toThrow('does not own provider')
})
