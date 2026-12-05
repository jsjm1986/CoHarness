/** Runtime credential templates resolve per pass and every resolved value is redacted from diagnostics. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { Config, probeServer, type StreamableHttpConfig } from '@deepseek-ai/dsh-mcp-client'
import { McpTemplateBinding } from '@deepseek-ai/dsh-mcp-client/src/credentials.ts'
import { TestCredentials } from './credential-fixture.ts'
import { startHttpMcpFixture } from './http-fixture.ts'
import { installRecoveryPolicy, recoveryMcpConnection } from '@deepseek-ai/dsh-app-boot'
import { startConnection, resolveReconnectPolicy } from '../src/connection.ts'
import { McpStatusCell } from '../src/status.ts'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ref = credentialRef('MCP_TOKEN')
const url = 'https://mcp.invalid/fixture'

function httpConfig(): StreamableHttpConfig {
  const config = Config({ transport: 'streamable-http', serverName: 'binding', url,
    headers: { Authorization: 'Bearer ${credential:MCP_TOKEN}' }, expandTemplates: true })
  if (config.transport !== 'streamable-http') throw new Error('HTTP fixture requires its declared transport')
  return config
}

describe('McpTemplateBinding', () => {
  let ctx: Context
  let provider: TestCredentials
  let providerFiber: Fiber

  beforeEach(async () => {
    ctx = new Context()
    providerFiber = await ctx.plugin(TestCredentials)
    provider = ctx.credentials as TestCredentials
    provider.values.set(ref, 'first-token')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await ctx.fiber.dispose()
  })

  it('requires a provider when binding credential templates', async () => {
    await providerFiber.dispose()
    expect(() => new McpTemplateBinding(ctx, httpConfig())).toThrow('require a credentials provider')
  })

  it('resolves repeated references once per pass while keeping configuration unexpanded', async () => {
    const config = Config({ transport: 'stdio', serverName: 'binding', expandTemplates: true,
      command: 'fixture-command', args: ['${credential:MCP_TOKEN}', '${credential:MCP_TOKEN}'],
      env: { TOKEN: '${credential:MCP_TOKEN}' }, cwd: '' })
    const binding = new McpTemplateBinding(ctx, config)
    const resolve = vi.spyOn(provider, 'resolve')
    const signal = new AbortController().signal
    expect(await binding.resolve(signal)).toMatchObject({ command: 'fixture-command',
      args: ['first-token', 'first-token'], env: { TOKEN: 'first-token' }, cwd: '' })
    expect(resolve).toHaveBeenCalledExactlyOnceWith(ref)
    expect(config).toMatchObject({ args: ['${credential:MCP_TOKEN}', '${credential:MCP_TOKEN}'] })
    provider.values.set(ref, 'next-token')
    expect(await binding.resolve(signal)).toMatchObject({ args: ['next-token', 'next-token'] })
    expect(resolve).toHaveBeenCalledTimes(2)
  })

  it('reports a provider unloaded after binding creation at the next resolution', async () => {
    const binding = new McpTemplateBinding(ctx, httpConfig())
    await providerFiber.dispose()
    await expect(binding.resolve(new AbortController().signal)).rejects.toThrow('require a credentials provider')
  })

  it('redacts every resolved value, including rotated and URL-encoded forms', async () => {
    provider.values.set(ref, 'first/token')
    const binding = new McpTemplateBinding(ctx, httpConfig())
    const signal = new AbortController().signal
    await binding.resolve(signal)
    provider.values.set(ref, 'next-token')
    await binding.resolve(signal)
    provider.values.set(ref, '')
    await binding.resolve(signal)
    const upstream = new Error('rejected first/token, first%2Ftoken and next-token', { cause: new Error('echo next-token') })
    expect(binding.diagnostic(upstream, 'startup')).toBe(
      'mcp-client(binding): startup: Error: rejected [redacted], [redacted] and [redacted], cause: echo [redacted]')
    expect(binding.redact('no secret here')).toBe('no secret here')
  })

  it('redacts a canonical URL credential while retaining unrelated diagnostic bytes', async () => {
    const value = 'fixture+green blue/雪🌿'
    provider.values.set(ref, value)
    const binding = new McpTemplateBinding(ctx, httpConfig())
    await binding.resolve(new AbortController().signal)

    const canonical = new URL('https://mcp.invalid/?value=' + value).href
    const encoded = encodeURIComponent(value).replaceAll(/%[A-F0-9]{2}/gu, escape => escape.toLowerCase())
    expect(binding.redact('source %E0%80%80 %2F: ' + canonical + ' echoed ' + encoded + '%FF'))
      .toBe('source %E0%80%80 %2F: https://mcp.invalid/?value=[redacted] echoed [redacted]%FF')
    expect(binding.redact('%E0%80%80 %FF literal ' + value))
      .toBe('%E0%80%80 %FF literal [redacted]')
  })

  it('keeps literal diagnostics unprefixed and unredacted', () => {
    const binding = new McpTemplateBinding(ctx, Config({ ...httpConfig(), expandTemplates: false }))
    expect(binding.diagnostic(new Error('Bearer ${credential:MCP_TOKEN}'), 'startup')).toBe('Error: Bearer ${credential:MCP_TOKEN}')
  })

  it('probes with expanded HTTP credentials without calling any tool', async () => {
    const server = await startHttpMcpFixture()
    try {
      const config = Config({ ...httpConfig(), transport: 'streamable-http', url: server.url })
      const result = await probeServer(ctx, config)
      expect(result).toMatchObject({ ok: true, toolNames: ['ping'], closeConfirmed: true })
      expect(result.cleanupError).toBeUndefined()
      expect(server.authorization.length).toBeGreaterThan(0)
      expect(server.authorization.every(value => value === 'Bearer first-token')).toBe(true)
      expect(server.calls).toEqual([])
    } finally {
      await server.close()
    }
  })

  it('starts both managed stdio processes with the bound command, arguments, environment and working directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-mcp-template-'))
    const eventsPath = join(root, 'events.jsonl')
    const releasePath = join(root, 'release')
    const stderr = vi.spyOn(process.stderr, 'write')
    try {
      await Promise.all([writeFile(eventsPath, ''), writeFile(releasePath, ''), writeFile(join(root, 'fixture-workspace'), '')])
      provider.values.set(credentialRef('MCP_PROCESS_NODE'), process.execPath)
      provider.values.set(credentialRef('MCP_PROCESS_CWD'), root)
      const config = Config({
        transport: 'stdio', serverName: 'binding', expandTemplates: true, command: '${credential:MCP_PROCESS_NODE}',
        args: [fileURLToPath(new URL('./fixtures/negotiation-lifecycle.mjs', import.meta.url)), eventsPath, releasePath,
          'credential-bound', '${credential:MCP_TOKEN}'],
        env: { MCP_FIXTURE_TOKEN: '${credential:MCP_TOKEN}' }, cwd: '${credential:MCP_PROCESS_CWD}',
      })
      const initialEffects = ctx.fiber.getEffects()
      expect(await probeServer(ctx, config)).toMatchObject({ ok: true, toolNames: [], closeConfirmed: true })
      expect(ctx.fiber.getEffects()).toEqual(initialEffects)
      const events = (await readFile(eventsPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { event: string; bound?: boolean })
      expect(events.filter(event => event.event === 'start')).toMatchObject([{ bound: true }, { bound: true }])
      expect(stderr.mock.calls.some(([chunk]) => String(chunk).includes('mcp-fixture-private-stderr'))).toBe(false)
    } finally {
      stderr.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('permits only the reviewed recovery target before probe or startup can resolve credentials', async () => {
    const server = await startHttpMcpFixture()
    try {
      const config: StreamableHttpConfig = { ...httpConfig(), url: server.url }
      const denied = Config({ ...config, serverName: 'unreviewed' })
      installRecoveryPolicy(ctx, { version: 1, mode: 'new-conversations-only', operationId: 'operation', pointId: 'point', runtimeId: 'runtime', nodeId: 'node',
        writerEpoch: '2', reviewRevision: '00000000-0000-4000-8000-000000000001', oldSessionIds: [], approvedItems: [], compositionDigest: 'fixture',
        composition: { version: 1, rows: [], connections: [recoveryMcpConnection(config)] } }, () => {})
      const resolve = vi.spyOn(provider, 'resolve')
      await expect(probeServer(ctx, denied)).rejects.toThrow('execution review')
      // Admission precedes status ownership or transport construction.
      expect(() => startConnection(ctx, denied, resolveReconnectPolicy(undefined, 'test'), new McpStatusCell(() => {}))).toThrow('execution review')
      expect(resolve).not.toHaveBeenCalled()
      expect(server.authorization).toHaveLength(0)
      expect(await probeServer(ctx, config)).toMatchObject({ ok: true, toolNames: ['ping'], closeConfirmed: true })
      const acceptedRequests = server.authorization.length
      await expect(probeServer(ctx, Config({ ...config, headers: { Authorization: 'changed' } }))).rejects.toThrow('execution review')
      expect(server.authorization).toHaveLength(acceptedRequests)
    } finally { await server.close() }
  })
})
