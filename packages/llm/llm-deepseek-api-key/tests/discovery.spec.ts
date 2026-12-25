/** Model discovery requires the API-key route's own credential. */
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import * as DeepSeek from '@deepseek-ai/dsh-llm-deepseek'
import { expect, it, vi } from 'vitest'
import * as ApiKey from '../src/index.ts'

it('refuses managed references in personal connection options', () => {
  expect(() => ApiKey.resolveAdapterOptions({ apiKeyEnv: 'dsh_fixture' }))
    .toThrow('credential reference is reserved for managed routes')
})

it('attaches the personal API key only to the configured endpoint origin', async () => {
  const registrations = vi.spyOn(DeepSeek, 'registerDeepSeekProvider')
  const ctx = new Context()
  vi.stubEnv('DEEPSEEK_API_KEY', 'local-fixture')
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(ApiKey, { baseURL: 'https://owned.test/anthropic' })
    const provider = registrations.mock.calls[0]![2]
    const connection = provider.options()
    await expect(provider.resolveAuth(connection, 'https://other.test/anthropic')).resolves.toBeUndefined()
    await expect(provider.resolveAuth(connection, 'https://owned.test/v1/messages'))
      .resolves.toMatchObject({ headers: { 'x-api-key': 'local-fixture' } })
  } finally {
    registrations.mockRestore()
    vi.unstubAllEnvs()
    await ctx.fiber.dispose()
  }
})

it.each([undefined, ''])('hides models without an API key: %j', async (key) => {
  vi.stubEnv('DEEPSEEK_API_KEY', key)
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(ApiKey, {})
    expect(await ctx.llm.listModels('deepseek-official')).toEqual([])
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
  }
})

it('advertises configured models with an API key', async () => {
  vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-api-key')
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(ApiKey, {})
    expect(await ctx.llm.listModels('deepseek-official')).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: 'deepseek-official', id: 'deepseek-flash' }),
    ]))
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
  }
})

it('reports malformed credentials during discovery', async () => {
  vi.stubEnv('DEEPSEEK_API_KEY', 'invalid\nheader')
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(ApiKey, {})
    await expect(ctx.llm.listModels('deepseek-official')).rejects.toMatchObject({ code: 'INVALID_CREDENTIAL' })
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
  }
})
