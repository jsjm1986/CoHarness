import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'

let onSdkImportStarted: (() => void) | undefined
let sdkGate: Promise<void> | undefined
const sdkLoaded = vi.fn()
vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  sdkLoaded()
  onSdkImportStarted?.()
  onSdkImportStarted = undefined
  if (sdkGate !== undefined) {
    const wait = sdkGate
    sdkGate = undefined
    await wait
  }
  return await importOriginal<typeof import('@modelcontextprotocol/client')>()
})

describe('mcp-client lazy SDK loading', () => {
  it('defers loading @modelcontextprotocol/client until a transport actually starts and handles disposal while loading', async () => {
    const mod = await import('../src/index.ts')
    expect(mod.resolveReconnectPolicy(undefined, 'test')).toMatchObject({ enabled: true })
    expect(mod.SERVER_NAME_PATTERN.test('docs')).toBe(true)
    expect(sdkLoaded).not.toHaveBeenCalled()

    let sdkStarted!: () => void
    const started = new Promise<void>((resolve) => { sdkStarted = resolve })
    let releaseGate!: () => void
    sdkGate = new Promise<void>((resolve) => { releaseGate = resolve })
    onSdkImportStarted = sdkStarted
    const ctx = new Context()
    ctx.provide('tools', { register: () => () => {} } as never)
    const config = {
      transport: 'streamable-http' as const,
      serverName: 'lazy-dispose',
      url: 'http://127.0.0.1:9/mcp',
      headers: {},
      toolCallTimeoutMs: 5_000,
      closeTimeoutMs: 5_000,
      expandTemplates: false,
      failOnStartupError: false,
    }
    const handle = mod.mountMcpClient(ctx, config)
    try {
      await started
      const controller = new AbortController()
      const cancelled = mod.probeServer(ctx, config, { signal: controller.signal })
      controller.abort()
      expect(await cancelled).toMatchObject({ ok: false, stage: 'connect', message: 'probe aborted', closeConfirmed: true })
      expect(await mod.probeServer(ctx, config, { timeoutMs: 1 })).toMatchObject({ ok: false, stage: 'connect', closeConfirmed: true })
      await handle.dispose()
      expect(sdkLoaded).toHaveBeenCalledOnce()
    } finally { releaseGate(); await handle.dispose(); await ctx.fiber.dispose() }
  })

  it('reports SDK loading failures through mounted readiness and probe diagnostics', async () => {
    const mod = await import('../src/index.ts')
    const sdk = await import('../src/sdk.ts')
    const error = new Error('fixture SDK load failed')
    const load = vi.spyOn(sdk, 'loadConnectionDependencies').mockRejectedValue(error)
    const ctx = new Context()
    ctx.provide('tools', { register: () => () => {} } as never)
    const config = { transport: 'streamable-http' as const, serverName: 'unavailable', url: 'http://127.0.0.1:9/mcp',
      headers: {}, toolCallTimeoutMs: 5000, closeTimeoutMs: 5000, expandTemplates: false,
      failOnStartupError: true, reconnect: { enabled: false },
    }
    const handle = mod.mountMcpClient(ctx, config)
    try {
      await expect(handle.ready).rejects.toMatchObject({ cause: error })
      expect(await mod.probeServer(ctx, config)).toMatchObject({ ok: false, stage: 'connect', closeConfirmed: true })
    } finally { load.mockRestore(); await handle.dispose(); await ctx.fiber.dispose() }
  })
})
