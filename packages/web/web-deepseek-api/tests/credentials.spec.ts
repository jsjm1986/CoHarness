/** API-key resolution for the Search and Fetch API providers through the credential and launch-environment planes. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Response as UndiciResponse } from 'undici'
import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import LocalCredentialProvider from '@deepseek-ai/dsh-credentials-local'
import { DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { SettingsProvider } from '@deepseek-ai/dsh-settings'
import WebRuntime from '@deepseek-ai/dsh-web'
import * as webApiPlugin from '@deepseek-ai/dsh-web-deepseek-api'
import * as publicHttp from '@deepseek-ai/dsh-web-fetch-http'

const BASE = 'https://api.deepseek.test/v1/tools'

class ProjectWebSettings extends SettingsProvider {
  constructor(ctx: Context, private readonly overrides: Record<string, string>) { super(ctx) }
  get writable(): boolean { return true }
  protected load(): Promise<Record<string, unknown>> { return Promise.resolve({ 'web-deepseek-api': this.overrides }) }
  protected persist(): Promise<void> { return Promise.reject(new Error('Unexpected settings write')) }
}

/** Stub the Search API and read back the bearer credential of every dispatched request. */
function captureAuthorization(): () => (string | null)[] {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(
    JSON.stringify({ results: [] }), { status: 200, headers: { 'content-type': 'application/json' } },
  ))
  vi.stubGlobal('fetch', fetchMock)
  return () => fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'))
}

/**
 * Mount the web seam and the plugin with a fixed launch environment, so no ambient key leaks in.
 * @param ctx - the root context.
 * @param config - plugin configuration.
 * @param environment - launch-environment variables.
 */
async function mount(ctx: Context, config: Record<string, unknown>, environment: Record<string, string>): Promise<void> {
  ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: environment }]))
  await ctx.plugin(WebRuntime, { searchProvider: 'deepseek-search-api' })
  await ctx.plugin(webApiPlugin, { baseURL: BASE, ...config })
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('web-deepseek-api API-key resolution', () => {
  it('resolves the referenced credential for each request, so a stored or rotated key needs no restart', async () => {
    const authorization = captureAuthorization()
    const dir = await mkdtemp(join(tmpdir(), 'dsh-web-deepseek-api-credentials-'))
    const ctx = new Context()
    try {
      await ctx.plugin(LocalCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false })
      await mount(ctx, {}, {})
      const missing = ctx.web.search({ query: 'missing' })
      await expect(missing).rejects.toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
      await expect(missing).rejects.toThrow(/"apiKey" in the web-deepseek-api config/)
      const ref = credentialRef('DEEPSEEK_API_KEY')
      await ctx.credentials.set(ref, 'stored-key')
      await ctx.web.search({ query: 'stored' })
      await ctx.credentials.set(ref, 'rotated-key')
      await ctx.web.search({ query: 'rotated' })
      expect(authorization()).toEqual(['Bearer stored-key', 'Bearer rotated-key'])
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each([
    ['the default reference', {}, { DEEPSEEK_API_KEY: 'env-key' }, 'Bearer env-key'],
    ['a configured reference', { apiKeyEnv: 'SEARCH_API_KEY' }, { SEARCH_API_KEY: 'custom-key' }, 'Bearer custom-key'],
    ['an empty literal key', { apiKey: '' }, { DEEPSEEK_API_KEY: 'env-key' }, 'Bearer env-key'],
  ])('falls back to the launch environment for %s without a credentials service', async (_case, config, environment, expected) => {
    const authorization = captureAuthorization()
    const ctx = new Context()
    try {
      await mount(ctx, config, environment)
      await ctx.web.search({ query: 'q' })
      expect(authorization()).toEqual([expected])
    } finally { await ctx.fiber.dispose() }
  })

  it('treats an empty environment value as missing', async () => {
    const authorization = captureAuthorization()
    const ctx = new Context()
    try {
      await mount(ctx, {}, { DEEPSEEK_API_KEY: '' })
      await expect(ctx.web.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
      expect(authorization()).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('treats an empty credential value as missing', async () => {
    const authorization = captureAuthorization()
    const ctx = new Context()
    try {
      ctx.provide('credentials', { resolve: async () => ({ value: '' }) } as never)
      await mount(ctx, {}, {})
      await expect(ctx.web.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
      expect(authorization()).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    ['retains an operator key at its configured endpoint', {}, { DEEPSEEK_API_KEY: 'service-key' }, {}, ['Bearer service-key']],
    ['requires a project key for another endpoint', { baseURL: 'https://project-search.example.test/tools' },
      { DEEPSEEK_API_KEY: 'service-key' }, {}, []],
    ['requires a project key for a different reference', { apiKeyEnv: 'OTHER_API_KEY' },
      { OTHER_API_KEY: 'another-service-key' }, {}, []],
    ['allows a project key at a project-configured endpoint', { baseURL: 'https://project-search.example.test/tools', apiKeyEnv: 'PROJECT_WEB_KEY' },
      { DEEPSEEK_API_KEY: 'service-key' }, { PROJECT_WEB_KEY: 'project-key' }, ['Bearer project-key']],
  ] as const)('%s in shared projects', async (_name, settings, processEnv, projectEnv, expected) => {
    const authorization = captureAuthorization()
    const release = vi.fn(async () => {})
    const dispatch = vi.spyOn(publicHttp, 'requestPublicWeb').mockImplementation(async () => ({
      response: UndiciResponse.json({ results: [] }), close: release,
    }))
    const ctx = new Context()
    try {
      ctx.provide('collaborationRequired', true)
      ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([
        { source: 'process', values: processEnv }, { source: 'project-env', values: projectEnv },
      ]))
      await ctx.plugin(ProjectWebSettings, settings)
      await ctx.plugin(WebRuntime, { searchProvider: 'deepseek-search-api' })
      await ctx.plugin(webApiPlugin, { baseURL: BASE })
      expect(ctx.settings.get(webApiPlugin.WEB_DEEPSEEK_API_SETTINGS_NAMESPACE)).toMatchObject({ baseURL: BASE, ...settings })
      const signal = new AbortController().signal
      const request = ctx.web.search({ query: 'project search' }, signal)
      if (expected.length === 0) await expect(request).rejects.toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
      else await request
      expect([...authorization(), ...dispatch.mock.calls.map(([, headers]) => new Headers(headers).get('authorization'))]).toEqual(expected)
      if ('baseURL' in settings && expected.length > 0) {
        expect(dispatch).toHaveBeenCalledWith(new URL(`${settings.baseURL}/search`), expect.any(Object), expect.any(AbortSignal),
          expect.objectContaining({ trustedProxyOrigins: [] }))
        expect(release).toHaveBeenCalledOnce()
      }
    } finally { await ctx.fiber.dispose() }
  })

  it('confines personal Gateway overrides to explicit local credentials and verified public API destinations', async () => {
    const authorization = captureAuthorization()
    const dir = await mkdtemp(join(tmpdir(), 'dsh-managed-web-'))
    const ctx = new Context()
    try {
      ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([
        { source: 'process', values: { DSH_GATEWAY_CREDENTIAL_FILE: '/service/credential' } },
        { source: 'user-env', values: { DEEPSEEK_API_KEY: 'service-key' } },
      ]))
      await ctx.plugin(LocalCredentialProvider, { path: join(dir, 'credentials.yaml'), watch: false })
      await ctx.plugin(ProjectWebSettings, { baseURL: 'http://127.0.0.1:1/tools' })
      await ctx.plugin(WebRuntime, { searchProvider: 'deepseek-search-api', fetchProvider: 'deepseek-fetch-api' })
      await ctx.plugin(webApiPlugin, { baseURL: BASE })
      await expect(ctx.web.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' })
      await ctx.credentials.set(credentialRef('DEEPSEEK_API_KEY'), 'local-key')
      await expect(ctx.web.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_BLOCKED_URL' })
      await expect(ctx.web.fetch({ url: 'https://example.test/page' })).rejects.toMatchObject({ code: 'WEB_BLOCKED_URL' })
      expect(authorization()).toEqual([])
    } finally {
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('validates a direct public-only provider request without a caller signal', async () => {
    const provider = new webApiPlugin.DeepSeekSearchApiProvider(() => ({
      baseURL: 'http://127.0.0.1:1/tools', apiKey: 'fixture-key', publicProxyOrigins: [], count: 1,
    }))
    await expect(provider.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_BLOCKED_URL' })
  })
})
