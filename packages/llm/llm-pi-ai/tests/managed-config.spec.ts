import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { CredentialRef, ModelCredentialUse } from '@deepseek-ai/dsh-credentials'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import ModelProviderConfig from '@deepseek-ai/dsh-model-provider-config'
import type { ModelProviderConfigSnapshot } from '@deepseek-ai/dsh-model-provider-config'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, taggedThinkingEvents, textEvents } from './mock-server.ts'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'

class StaticModelProviderConfig extends ModelProviderConfig {
  constructor(ctx: Context, private readonly current: ModelProviderConfigSnapshot) {
    super(ctx)
  }

  override snapshot(): ModelProviderConfigSnapshot {
    return this.current
  }
}

async function managedResolver(ctx: Context, profile: ModelProviderConfigSnapshot['providers'][number], value: string) {
  const resolve = vi.fn(async (ref: CredentialRef, use?: ModelCredentialUse) => {
    return ref === profile.credentialRef && use?.provider === profile.provider && use.baseURL === profile.baseURL
      ? { source: 'organization', value } : undefined
  })
  await ctx.plugin(MemoryCredentials)
  ctx.credentials.registerReadOnlyLayer({
    id: 'organization',
    owns: ref => ref === profile.credentialRef,
    resolve,
    describe: async () => ({ configured: true, source: 'organization', writable: false }),
  })
  return resolve
}

let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  await closeMockServers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('organization-managed Provider composition', () => {
  it('removes a withdrawn managed route while preserving personal routes', async () => {
    const ctx = new Context()
    context = ctx
    await ctx.plugin(LlmRuntime)
    const provider = {
      provider: 'project-managed', displayName: 'Managed project', driver: 'pi-ai' as const,
      protocol: 'openai-completions' as const, baseURL: 'https://models.example.test',
      scope: 'project' as const, projectId: 7, models: [{ id: 'example', name: 'Example' }],
    }
    const fiber = await ctx.plugin(StaticModelProviderConfig, { revision: 1, providers: [provider] })
    await ctx.plugin(LlmPiAi, { providers: { openai: {} } })
    expect(ctx.llm.listProviders().map(route => route.id)).toEqual(['openai', 'project-managed'])
    expect(ctx.llm.listConfigurableProviders().some(route => route.provider === provider.provider)).toBe(false)
    await fiber.dispose()
    expect(ctx.llm.listProviders().map(route => route.id)).toEqual(['openai'])
    await ctx.plugin(StaticModelProviderConfig, { revision: 2, providers: [provider] })
    expect(ctx.llm.listProviders().map(route => route.id)).toEqual(['openai', 'project-managed'])
  })

  it('refuses a personal composition claiming a reserved route without Settings', async () => {
    const ctx = new Context()
    context = ctx
    await ctx.plugin(LlmRuntime)
    await expect(ctx.plugin(LlmPiAi, { providers: { 'project-reserved': {} } })).rejects.toThrow('reserved')
    expect(ctx.llm.listProviders()).toEqual([])
  })
  it('binds listing discovery and its stored headers to the managed endpoint and protocol', async () => {
    const provider = {
      provider: 'org-listing', displayName: 'Managed listing', driver: 'pi-ai' as const,
      protocol: 'openai-completions' as const, baseURL: 'https://models.example.test/company',
      credentialRef: 'DSH_ORG_LISTING_API_KEY', headers: { 'x-tenant': 'private' }, models: [{ id: 'example', name: 'Example' }],
    }
    const ctx = new Context()
    context = ctx
    const resolve = await managedResolver(ctx, provider, 'fixture-key')
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(StaticModelProviderConfig, { revision: 1, providers: [provider] })
    await ctx.plugin(LlmPiAi, {})
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ data: [{ id: 'example' }] }))
    vi.stubGlobal('fetch', fetch)
    const probe = { provider: provider.provider, baseURL: provider.baseURL }

    for (const change of [
      { baseURL: 'https://other.example.test/company' }, { baseURL: `${provider.baseURL}/different` },
      { api: 'anthropic-messages', apiKey: 'draft-key' },
    ]) {
      await expect(ctx.llm.discoverModels('llm-pi-ai', { ...probe, ...change })).rejects.toMatchObject({ code: 'DISCOVERY_FAILED' })
    }
    expect(resolve).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()

    const signal = new AbortController().signal
    await expect(ctx.llm.discoverModels('llm-pi-ai', { ...probe, baseURL: `${provider.baseURL}/` }, signal))
      .resolves.toEqual([{ id: 'example', name: 'example' }])
    expect(resolve).toHaveBeenCalledWith(provider.credentialRef, { provider: provider.provider, baseURL: provider.baseURL }, signal)
    expect(fetch).toHaveBeenCalledOnce()
    const [url, options] = fetch.mock.calls[0] ?? []
    expect(url).toEqual(new URL(`${provider.baseURL}/models`))
    expect(new Headers(options?.headers).get('x-tenant')).toBe('private')
  })

  it('materializes the complete managed profile into capabilities, defaults, and request options', async () => {
    const server = await mockServer([{ events: textEvents }])
    const snapshot: ModelProviderConfigSnapshot = {
      revision: 7,
      providers: [{
        provider: 'org-primary',
        displayName: 'Organization Primary',
        driver: 'pi-ai',
        protocol: 'openai-completions',
        baseURL: `${server.url}/v1`,
        credentialRef: 'DSH_ORG_PRIMARY_API_KEY',
        profile: {
          defaultContextWindow: 65_536,
          defaultInput: ['text', 'image'],
          headers: { 'x-tenant': 'primary' },
          reasoning: 'high',
          thinkingBudgets: { high: 2048 },
          compat: { thinkingFormat: 'deepseek', supportsReasoningEffort: true },
          retryPolicy: {
            mode: 'always',
            backoff: { initialDelayMs: 25, maxDelayMs: 100, jitterRatio: 0.2 },
          },
        },
        models: [{
          id: 'acme-think',
          name: 'Acme Think',
          maxTokens: 4096,
          reasoningEfforts: { off: null, high: 'high' },
        }],
      }],
    }

    const ctx = new Context()
    context = ctx
    const resolve = await managedResolver(ctx, snapshot.providers[0]!, 'organization-key')
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(StaticModelProviderConfig, snapshot)
    await ctx.plugin(LlmPiAi, {})

    expect(ctx.llm.listProviders()).toEqual([{ id: 'org-primary', name: 'Organization Primary' }])
    await expect(ctx.llm.resolveModelInfo('org-primary', 'acme-think')).resolves.toMatchObject({
      inputModalities: ['text', 'image'],
      context: { contextWindow: 65_536 },
      defaultMaxTokens: 4096,
      reasoning: { defaultEffort: 'high' },
    })
    expect(ctx.llm.providerRetryPolicy('org-primary')).toEqual({
      mode: 'always',
      initialDelayMs: 25,
      maxDelayMs: 100,
      jitterRatio: 0.2,
    })

    const result = await assemble(ctx, { provider: 'org-primary', model: 'acme-think', messages: [] })
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(server.paths).toEqual(['/v1/chat/completions'])
    expect(server.headers[0]?.authorization).toBe('Bearer organization-key')
    expect(resolve).toHaveBeenCalledWith('DSH_ORG_PRIMARY_API_KEY', { provider: 'org-primary', baseURL: `${server.url}/v1` }, undefined)
    expect(server.headers[0]?.['x-tenant']).toBe('primary')
    expect(server.requests[0]).toMatchObject({
      model: 'acme-think',
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
    })
    const request = server.requests[0] as Record<string, unknown>
    expect(request.max_tokens ?? request.max_completion_tokens).toBe(4096)
  })

  it('normalizes tagged content on an organization-managed route before the shared guard', async () => {
    const server = await mockServer([{ events: taggedThinkingEvents }])
    const snapshot: ModelProviderConfigSnapshot = {
      revision: 8,
      providers: [{
        provider: 'org-glm',
        displayName: 'GLM Organization',
        driver: 'pi-ai',
        protocol: 'openai-completions',
        baseURL: `${server.url}/v1`,
        credentialRef: 'DSH_ORG_GLM_API_KEY',
        profile: { compat: { thinkingFormat: 'deepseek' } },
        models: [{
          id: 'deepseek-v4-pro-0813',
          name: 'DeepSeek V4 Pro',
          maxTokens: 4096,
        }],
      }],
    }

    const ctx = new Context()
    context = ctx
    await managedResolver(ctx, snapshot.providers[0]!, 'organization-glm-key')
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(StaticModelProviderConfig, snapshot)
    await ctx.plugin(LlmPiAi, {})

    const result = await assemble(ctx, {
      provider: 'org-glm',
      model: 'deepseek-v4-pro-0813',
      messages: [],
    })
    expect(result.message.content).toEqual([
      { type: 'reasoning', text: 'plan' },
      { type: 'text', text: 'answer' },
    ])
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(server.paths).toEqual(['/v1/chat/completions'])
    expect(server.headers[0]?.authorization).toBe('Bearer organization-glm-key')
  })
})
