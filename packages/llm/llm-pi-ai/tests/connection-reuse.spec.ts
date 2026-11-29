import { Context } from '@deepseek-ai/cordis'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import * as DeepSeek from '@deepseek-ai/dsh-llm-deepseek-api-key'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { assemble } from './assemble.ts'
import { anthropicFrame, closeMockServers, mockServer, textEvents } from './mock-server.ts'

afterEach(async () => {
  vi.unstubAllEnvs()
  await closeMockServers()
})

const messagesEvents = [
  { type: 'message_start', message: { id: 'msg_test', model: 'deepseek-v4-flash', usage: { input_tokens: 3, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
].map(anthropicFrame)

describe.each([
  { name: 'native DeepSeek Messages', provider: 'deepseek-official', model: 'deepseek-v4-flash', path: '/v1/messages', events: messagesEvents },
  { name: 'Pi AI Completions', provider: 'connection-test', model: 'test-model', path: '/chat/completions', events: textEvents },
])('$name', ({ provider, model, path, events }) => {
  it.each([
    { route: 'direct', viaProxy: false, close: false },
    { route: 'HTTP proxy', viaProxy: true, close: false },
    { route: 'HTTP proxy with peer-closed connections', viaProxy: true, close: true },
  ])('streams consecutive requests over $route', async ({ viaProxy, close }) => {
    const calls = 4
    const server = await mockServer(Array.from({ length: calls }, () => ({
      events,
      ...(close ? { headers: { connection: 'close' } } : {}),
    })))
    const baseURL = viaProxy ? 'http://model-connection.test' : server.url
    const disposeProxy = viaProxy
      ? await installProxyFromEnvironment({
        get: name => name === 'HTTP_PROXY' ? { value: server.url } : undefined,
      }, () => undefined)
      : undefined
    const apiKeyEnv = 'MODEL_CONNECTION_TEST_KEY'
    vi.stubEnv(apiKeyEnv, 'fixture-key')
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      if (provider === 'deepseek-official') {
        await ctx.plugin(DeepSeek, { baseURL, apiKeyEnv })
      } else {
        await ctx.plugin(LlmPiAi, {
          providers: {
            [provider]: {
              api: 'openai-completions', apiKeyEnv, baseURL,
              models: [{ id: model, name: 'Test model', maxTokens: 1024, contextWindow: 8192 }],
            },
          },
        })
      }
      for (let index = 0; index < calls; index++) {
        const result = await assemble(ctx, { provider, model, messages: [] })
        expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
        expect(result.finish.kind).toBe('stop')
      }

      const requestTarget = `${viaProxy ? baseURL : ''}${path}`
      expect(server.paths).toEqual(Array.from({ length: calls }, () => requestTarget))
      const connectionCount = new Set(server.connectionIds).size
      if (close) expect(connectionCount).toBe(calls)
      else expect(connectionCount).toBeLessThan(calls)
    } finally {
      try { await ctx.fiber.dispose() }
      finally { await disposeProxy?.() }
    }
  })
})
