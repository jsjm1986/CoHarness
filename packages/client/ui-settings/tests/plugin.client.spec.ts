/**
 * The settings domain base plugin's own mounting behavior: it stands up
 * `ctx.settingsScope` over one shared describe mirror, keeps that mirror
 * fresh on settings-document and connection-reset invalidations, and retires
 * both the service and the subscriptions with its fiber.
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { apply, inject } from '../src/client/index.ts'
import { SettingsSchemaService } from '../src/client/schema.ts'
import { SettingsScopeBinder } from '../src/client/settings-scope.ts'
import { apply as nodeApply } from '../src/index.ts'
import { DeveloperToolsSettingsSchema } from '../src/developer-tools-settings.ts'

/** Boot the browser half over a fake connection and test remote events. */
function bench(isLoopback = true, namespaces: unknown[] = []) {
  const describeCall = vi.fn().mockResolvedValue({
    rpcId: 'plugin-bench' as never,
    result: { ok: true, value: { writable: true, hasDocument: true, namespaces } },
  })
  const ctx = new Context()
  ctx.provide('connection', {
    api: { settings: { describe: describeCall } },
    isLoopback,
  } as never)
  new TestRemote(ctx)
  return { ctx, describeCall, fiber: ctx.plugin({ inject: [...inject], apply }) }
}

describe('settings domain base plugin', () => {
  it('mounts the scope service under settingsScope and reads once eagerly', async () => {
    const { ctx, describeCall, fiber } = bench()
    await fiber.await()
    expect(ctx.get('settingsScope')).toBeInstanceOf(SettingsScopeBinder)
    expect(ctx.get('settingsSchema')).toBeInstanceOf(SettingsSchemaService)
    await vi.waitFor(() => { expect(describeCall).toHaveBeenCalledTimes(1) })
  })

  it('refreshes the mirror on document commits and connection resets, once each', async () => {
    const { ctx, describeCall, fiber } = bench()
    await fiber.await()
    await vi.waitFor(() => { expect(describeCall).toHaveBeenCalledTimes(1) })
    ctx.remote.$dispatch('settings/document-updated', ['ui-test', 0])
    await vi.waitFor(() => { expect(describeCall).toHaveBeenCalledTimes(2) })
    ctx.emit('connection/reset')
    await vi.waitFor(() => { expect(describeCall).toHaveBeenCalledTimes(3) })
  })

  it('keeps the describe mirror Host-backed on a non-loopback Gateway page', async () => {
    const { describeCall, fiber } = bench(false)
    await fiber.await()
    await vi.waitFor(() => { expect(describeCall).toHaveBeenCalledOnce() })
    await fiber.dispose()
  })

  it('serves the shared developer-tools preference from the ui-settings namespace', async () => {
    const { ctx, describeCall, fiber } = bench(true, [{
      ns: 'ui-settings',
      schema: DeveloperToolsSettingsSchema.toJSON(),
      value: { enabled: true },
      applies: 'live',
      secrets: [],
      revision: 0,
    }])
    await fiber.await()
    await vi.waitFor(() => {
      expect(ctx.settingsScope.developerTools.enabled.getSnapshot()).toBe(true)
    })
    expect(ctx.settingsScope.developerTools.writable.getSnapshot()).toBe(true)
    expect(describeCall).toHaveBeenCalledTimes(1)
    await fiber.dispose()
  })

  it('retries an unanswered coding view preference on focus without rereading an accepted value', async () => {
    vi.stubGlobal('window', new EventTarget())
    const { ctx, describeCall, fiber } = bench(false, [{
      ns: 'ui-settings', schema: DeveloperToolsSettingsSchema.toJSON(),
      value: { enabled: true }, applies: 'live', secrets: [], revision: 0,
    }])
    describeCall.mockRejectedValueOnce(new Error('connection interrupted'))
    try {
      await fiber.await()
      const describe = ctx.settingsScope.describe()
      await vi.waitFor(() => { expect(describe.getSnapshot().error).toBe('connection interrupted') })
      const enabled = ctx.settingsScope.developerTools.enabled
      expect(enabled.getSnapshot()).toBe(false)
      window.dispatchEvent(new Event('focus'))
      await vi.waitFor(() => { expect(enabled.getSnapshot()).toBe(true) })
      window.dispatchEvent(new Event('focus'))
      await describe.ensure()
      expect(describeCall).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
      await fiber.dispose()
    }
  })

  it.each([true, false])('uses the read-only coding view preference in project scope (%s)', async (enabled) => {
    const { ctx, describeCall, fiber } = bench(false, [{
      ns: 'ui-settings',
      schema: DeveloperToolsSettingsSchema.toJSON(),
      value: { enabled },
      owner: 'account',
      writable: false,
      writableReason: 'account',
      applies: 'live',
      secrets: [],
      revision: 0,
    }])
    await fiber.await()
    await ctx.settingsScope.describe().ensure()
    const preference = ctx.settingsScope.developerTools
    expect(preference.enabled.getSnapshot()).toBe(enabled)
    expect(preference.writable.getSnapshot()).toBe(false)
    await expect(preference.setEnabled(!enabled)).rejects.toThrow('not saved')
    expect(preference.enabled.getSnapshot()).toBe(enabled)
    expect(describeCall).toHaveBeenCalledTimes(1)
    await fiber.dispose()
  })

  it('fiber disposal retires the service and its invalidation subscriptions', async () => {
    const { ctx, describeCall, fiber } = bench()
    await fiber.await()
    await vi.waitFor(() => { expect(describeCall).toHaveBeenCalledTimes(1) })
    await fiber.dispose()
    expect(ctx.get('settingsScope')).toBeUndefined()
    expect(ctx.get('settingsSchema')).toBeUndefined()
    ctx.remote.$dispatch('settings/document-updated', ['ui-test', 0])
    ctx.emit('connection/reset')
    await Promise.resolve()
    expect(describeCall).toHaveBeenCalledTimes(1)
  })
})

describe('ui-settings node half', () => {
  it('defers the developer-tools namespace registration until a settings provider exists', async () => {
    const ctx = new Context()
    expect(() => { nodeApply(ctx) }).not.toThrow()
    const register = vi.fn()
    ctx.provide('settings', { register } as never)
    await vi.waitFor(() => {
      expect(register).toHaveBeenCalledWith('ui-settings', DeveloperToolsSettingsSchema, {
        owner: 'account', projectWrite: 'never',
      })
    })
  })
})
