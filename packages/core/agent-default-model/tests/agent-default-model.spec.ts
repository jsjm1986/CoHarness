/** Default Agent model settings layered over a real settings provider. */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentDefaultModelConfig, { AGENT_DEFAULT_MODEL_SETTINGS_NAMESPACE } from '../src/index.ts'
import { SettingsProvider } from '@deepseek-ai/dsh-settings'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'

/** The smallest real provider: one in-memory document, always writable. */
class MemorySettings extends SettingsProvider {
  doc: Record<string, unknown> = {}
  beforePersist?: (section: Record<string, unknown>) => Promise<void>

  get writable(): boolean {
    return true
  }

  protected load(): Promise<Record<string, unknown>> {
    return Promise.resolve(structuredClone(this.doc))
  }

  protected async persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void> {
    await this.beforePersist?.(section)
    this.doc = { ...this.doc, [ns]: structuredClone(section) }
  }
}

async function boot(): Promise<{
  ctx: Context
  settingsFiber: Context['fiber']
  defaultModel: AgentDefaultModelConfig
}> {
  const ctx = new Context()
  const settingsFiber = ctx.plugin(MemorySettings)
  await settingsFiber.await()
  await ctx.plugin(AgentDefaultModelConfig, {
    provider: 'deepseek-official',
    model: 'deepseek-v4-flash',
  })
  return { ctx, settingsFiber, defaultModel: ctx.agentDefaultModel }
}

describe('AgentDefaultModelConfig', () => {
  it.each(['dispose', 'restart'] as const)('settles accepted settings writes in order during %s', async (operation) => {
    const ctx = new Context()
    await ctx.plugin(MemorySettings)
    const settings = ctx.settings as MemorySettings
    const fiber = await ctx.plugin(AgentDefaultModelConfig, { provider: 'p', model: 'initial' })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    settings.beforePersist = async (section) => {
      if (section.model === 'first') { entered.resolve(undefined); await release.promise }
    }
    const model = ctx.agentDefaultModel
    const first = model.saveSelection({ provider: 'p', model: 'first' })
    const second = model.saveSelection({ provider: 'p', model: 'second' })
    try {
      await entered.promise
      const withdrawal = operation === 'dispose' ? fiber.dispose() : fiber.restart()
      await expect(model.saveSelection({ provider: 'p', model: 'late' })).rejects.toThrow('Default model settings are closing.')
      release.resolve(undefined)
      await Promise.all([first, second, withdrawal])
      await expect(model.saveSelection({ provider: 'p', model: 'stale' })).rejects.toThrow('Default model settings are closing.')
      expect(settings.doc[AGENT_DEFAULT_MODEL_SETTINGS_NAMESPACE]).toEqual({ provider: 'p', model: 'second' })
    } finally {
      release.resolve(undefined)
      await Promise.allSettled([first, second])
      await ctx.fiber.dispose()
    }
  })
  it('resolves the user layer over the composition entry', async () => {
    const bench = await boot()
    expect(bench.defaultModel.currentSelection()).toEqual({
      provider: 'deepseek-official', model: 'deepseek-v4-flash',
    })

    await bench.defaultModel.saveSelection({
      provider: 'acme-gateway', model: 'acme-large', reasoningEffort: ReasoningEffortId('high'),
    })
    expect(bench.defaultModel.currentSelection()).toEqual({
      provider: 'acme-gateway', model: 'acme-large', reasoningEffort: 'high',
    })
    await bench.ctx.fiber.dispose()
  })

  it('clears a stored effort when the saved selection has none', async () => {
    const bench = await boot()
    await bench.defaultModel.saveSelection({
      provider: 'acme-gateway', model: 'acme-large', reasoningEffort: ReasoningEffortId('high'),
    })
    await bench.defaultModel.saveSelection({ provider: 'acme-gateway', model: 'acme-plain' })
    expect(bench.defaultModel.currentSelection()).toEqual({ provider: 'acme-gateway', model: 'acme-plain' })
    await bench.ctx.fiber.dispose()
  })

  it('layers a hand-written partial section over the entry', async () => {
    const bench = await boot()
    await bench.settingsFiber.ctx.settings.replace(AGENT_DEFAULT_MODEL_SETTINGS_NAMESPACE, {
      model: 'deepseek-reasoner',
    })
    expect(bench.defaultModel.currentSelection()).toEqual({
      provider: 'deepseek-official', model: 'deepseek-reasoner',
    })
    await bench.ctx.fiber.dispose()
  })

  it('falls back to the composition entry when the settings provider detaches', async () => {
    const bench = await boot()
    await bench.defaultModel.saveSelection({ provider: 'acme-gateway', model: 'acme-large' })
    expect(bench.defaultModel.currentSelection().provider).toBe('acme-gateway')
    await bench.settingsFiber.dispose()
    expect(bench.defaultModel.currentSelection()).toEqual({
      provider: 'deepseek-official', model: 'deepseek-v4-flash',
    })
    await bench.ctx.fiber.dispose()
  })

  it('rejects a failed save without blocking later saves', async () => {
    const bench = await boot()
    vi.spyOn(bench.settingsFiber.ctx.settings, 'replace').mockRejectedValueOnce(new Error('disk full'))
    await expect(bench.defaultModel.saveSelection({ provider: 'x', model: 'x' })).rejects.toThrow('disk full')
    await bench.defaultModel.saveSelection({ provider: 'acme-gateway', model: 'acme-large' })
    expect(bench.defaultModel.currentSelection()).toEqual({ provider: 'acme-gateway', model: 'acme-large' })
    await bench.ctx.fiber.dispose()
  })

  it('keeps the composition entry when no settings provider is mounted', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentDefaultModelConfig, { provider: 'p', model: 'm' })
    await ctx.agentDefaultModel.saveSelection({ provider: 'other', model: 'other' })
    expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'p', model: 'm' })
    await ctx.fiber.dispose()
  })
})
