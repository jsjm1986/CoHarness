/** Image-model choice, access, and recording, over the real model runtime. */
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { LlmModelInfo, LlmModelKind, PreparedAdapterCall, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { SettingsProvider } from '@deepseek-ai/dsh-settings'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import ImageGeneration, { IMAGE_GENERATION_SETTINGS_NAMESPACE, type Config, type ImageGenerationParameters } from '../src/index.ts'

const REF: ImageAttachmentRef = { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), mediaType: 'image/png', bytes: 9, width: 1, height: 1 }
const signal = new AbortController().signal
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64')

/** One in-memory settings document. */
class MemorySettings extends SettingsProvider {
  private doc: Record<string, unknown> = {}
  get writable(): boolean { return true }
  protected override async load(): Promise<Record<string, unknown>> { return structuredClone(this.doc) }
  protected override async persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void> {
    this.doc = { ...this.doc, [ns]: structuredClone(section) }
  }
}

/** Lists `models`, and answers every image request with fixed bytes. */
class ImageAdapter extends LlmAdapter {
  readonly calls: ImageGenerationParameters[] = []
  constructor(private readonly models: Omit<LlmModelInfo, 'provider'>[] | Error) { super() }
  override async listModels(provider: string, _signal?: AbortSignal, kind: LlmModelKind = 'chat'): Promise<LlmModelInfo[]> {
    if (this.models instanceof Error) throw this.models
    return this.models.filter(model => (model.kind ?? 'chat') === kind).map(model => ({ ...model, provider }))
  }
  override async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    return {
      model: { provider, id: model, name: model, kind: 'image-generation' },
      stream: () => this.stream(),
      operations: {
        'image-generation': (parameters, config) => ({
          request: { api: 'openai-images', endpoints: ['https://images.test/v1/images/generations'], body: { model: config.model, prompt: parameters.prompt }, references: parameters.references },
          run: async (_options, observer) => observer.dispatch(async () => {
            this.calls.push(parameters)
            return { data: Buffer.from('image'), mediaType: 'image/png' as const }
          }),
        }),
      },
    }
  }
  override stream(): AsyncIterable<StreamChunk> { throw new Error('An image model must not receive a conversation') }
}

const image = (id: string, edits = false): Omit<LlmModelInfo, 'provider'> =>
  ({ id, name: id.toUpperCase(), kind: 'image-generation', inputModalities: edits ? ['text', 'image'] : ['text'] })

async function bench(providers: Record<string, Omit<LlmModelInfo, 'provider'>[] | Error>, config: Config = {}, denied?: string[],
  mount: (ctx: Context) => PromiseLike<unknown> = ctx => ctx.plugin(ImageGeneration, config)) {
  const ctx = new Context()
  const dshHome = await mkdtemp(join(tmpdir(), 'image-generation-'))
  onTestFinished(async () => { await ctx.fiber.dispose(); await rm(dshHome, { recursive: true, force: true }) })
  if (denied !== undefined) {
    ctx.provide('modelAccessRequired', true)
    ctx.provide('modelAccess', { decide: (target: { model: string }) => denied.includes(target.model)
      ? { allowed: false, reason: 'not granted' } : { allowed: true } })
  }
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(LocalAttachmentStore, { dshHome })
  await mount(ctx)
  const adapters = Object.fromEntries(Object.entries(providers).map(([id, models]) => {
    const adapter = new ImageAdapter(models)
    ctx.llm.registerAdapter([id], adapter)
    return [id, adapter]
  }))
  const session = ctx.sessions.create(SessionId('image-session'), {})
  return { ctx, adapters, session }
}

describe('image model choice', () => {
  it('offers only image models and starts with the first callable one', async () => {
    const { ctx } = await bench({ mine: [{ id: 'chat', name: 'Chat' }, image('painter', true)], company: [image('studio')] })
    const catalog = await ctx.imageGeneration.models(signal)
    expect(catalog.models.map(({ provider, model, acceptsReferences }) => [provider, model, acceptsReferences]))
      .toEqual([['mine', 'painter', true], ['company', 'studio', false]])
    expect(catalog.current?.model).toBe('painter')
  })

  it('leaves out models the runtime is not granted, and is unavailable when none remain', async () => {
    const some = await bench({ company: [image('allowed'), image('blocked')] }, {}, ['blocked'])
    expect((await some.ctx.imageGeneration.models(signal)).models.map(entry => entry.model)).toEqual(['allowed'])
    const none = await bench({ company: [image('blocked')] }, {}, ['blocked'])
    expect(await none.ctx.imageGeneration.available(signal)).toBe(false)
  })

  it('offers nothing while a required access policy is not loaded', async () => {
    const { ctx } = await bench({ company: [image('painter')] })
    ctx.provide('modelAccessRequired', true)
    expect(await ctx.imageGeneration.models(signal)).toEqual({ models: [], current: null, failures: [] })
  })

  it('stays available and names the provider while its list cannot be read', async () => {
    const { ctx } = await bench({ relay: new Error('offline') })
    expect(await ctx.imageGeneration.models(signal)).toEqual({ models: [], current: null, failures: ['relay'] })
    expect(await ctx.imageGeneration.available(signal)).toBe(true)
  })

  it('follows the stored choice, refuses one it could not act on, and returns to the composed one', async () => {
    const { ctx } = await bench({ mine: [image('first'), image('second'), image('third')] }, { route: { provider: 'mine', model: 'second' } })
    const current = async () => (await ctx.imageGeneration.models(signal)).current?.model
    const settings = await ctx.plugin(MemorySettings)
    expect(await current()).toBe('second')
    await ctx.settings.update(IMAGE_GENERATION_SETTINGS_NAMESPACE, { route: { provider: 'mine', model: 'third' }, size: '16:9 2K' })
    expect(await current()).toBe('third')
    await expect(ctx.settings.update(IMAGE_GENERATION_SETTINGS_NAMESPACE, { size: 'huge' })).rejects.toThrow('Image size "huge" is not understood')
    await settings.dispose()
    expect(await current()).toBe('second')
  })

  it('refuses a stored choice that names only a provider', async () => {
    const { ctx } = await bench({ mine: [image('first')] })
    await ctx.plugin(MemorySettings)
    await expect(ctx.settings.update(IMAGE_GENERATION_SETTINGS_NAMESPACE, { route: { provider: 'mine' } }))
      .rejects.toThrow('route needs both a provider and a model')
    expect((await ctx.imageGeneration.models(signal)).current?.model).toBe('first')
  })
})

describe('image requests', () => {
  it('records the request in the session, then uses the chosen model and the configured output options', async () => {
    const { ctx, adapters, session } = await bench({ mine: [image('first'), image('second')] },
      { route: { provider: 'mine', model: 'second' }, size: '1024x1536', quality: 'low' })
    const result = await ctx.imageGeneration.generate({ prompt: 'a kite', references: [] }, session, signal)
    expect(result).toMatchObject({ mediaType: 'image/png', model: { provider: 'mine', model: 'second' } })
    expect(adapters.mine!.calls).toMatchObject([{ prompt: 'a kite', size: '1024x1536', quality: 'low' }])
    await ctx.imageGeneration.generate({ prompt: 'a kite', references: [], size: '512x512', quality: 'high', background: 'transparent' }, session, signal)
    expect(adapters.mine!.calls[1]).toMatchObject({ size: '512x512', quality: 'high', background: 'transparent' })
    const recorded = session.snapshotEvents().filter(event => event.type === 'image/generation-request')
    expect(recorded.map(event => event.data)).toMatchObject([{ body: { model: 'second', prompt: 'a kite' } }, { body: { model: 'second' } }])
  })

  it('does not switch models when the chosen one is withdrawn', async () => {
    const { ctx, adapters, session } = await bench({ mine: [image('first'), image('chosen')] }, { route: { provider: 'mine', model: 'chosen' } }, ['chosen'])
    await expect(ctx.imageGeneration.generate({ prompt: 'x', references: [] }, session, signal))
      .rejects.toMatchObject({ code: 'IMAGE_MODEL_UNAVAILABLE', message: expect.stringContaining('mine/chosen') as string })
    expect(adapters.mine!.calls).toEqual([])
  })

  it('says how to add a model when none exists', async () => {
    const { ctx, session } = await bench({ mine: [] })
    await expect(ctx.imageGeneration.generate({ prompt: 'x', references: [] }, session, signal))
      .rejects.toMatchObject({ code: 'IMAGE_MODEL_UNAVAILABLE', message: expect.stringContaining('No image model is available. Add one') as string })
    expect(session.snapshotEvents().filter(event => event.type === 'image/generation-request')).toEqual([])
  })

  it('lets the provider read the stored bytes of a reference image', async () => {
    const { ctx, adapters, session } = await bench({ mine: [image('painter', true)] })
    const ref = await ctx.attachments.saveImage({ data: PNG, mediaType: 'image/png', name: 'kite.png' })
    await ctx.imageGeneration.generate({ prompt: 'make it blue', references: [ref] }, session, signal)
    const [call] = adapters.mine!.calls
    expect(call?.references).toEqual([ref])
    const stored = await call!.readReference(ref, signal)
    expect(Buffer.from(stored.data)).toEqual(PNG)
  })

  it('bounds a request when code composes the service without the config schema', async () => {
    const { ctx, adapters, session } = await bench({ mine: [image('painter')] }, {}, undefined, ctx => ctx.plugin({
      name: 'composed-image-generation', inject: ImageGeneration.inject, apply: (scope: Context) => { new ImageGeneration(scope, {}) },
    }))
    await ctx.imageGeneration.generate({ prompt: 'x', references: [] }, session, signal)
    expect(adapters.mine!.calls).toMatchObject([{ maxResponseBytes: 64 * 1024 * 1024, pollIntervalMs: 1000 }])
    expect(adapters.mine!.calls[0]).not.toHaveProperty('quality')
  })

  it('refuses reference images for a model that only reads text', async () => {
    const { ctx, adapters, session } = await bench({ mine: [image('painter')] })
    await expect(ctx.imageGeneration.generate({ prompt: 'x', references: [REF] }, session, signal))
      .rejects.toMatchObject({ code: 'IMAGE_REFERENCES_UNSUPPORTED' })
    expect(adapters.mine!.calls).toEqual([])
  })
})
