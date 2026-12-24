/** `generate_image` through a real agent turn: model step, image request, stored attachment, and saved file. */
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import ImageGeneration, { type ImageGenerationParameters } from '@deepseek-ai/dsh-image-generation'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmModelKind, PreparedAdapterCall, StreamChunk, ToolResultMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import * as ToolImageGeneration from '../src/index.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64')

/** One scripted chat model beside one image model of the same provider. */
class StudioAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  readonly images: ImageGenerationParameters[] = []
  script: (object | undefined)[] = []
  constructor(private readonly offersImages: boolean) { super() }
  override async listModels(provider: string, _signal?: AbortSignal, kind: LlmModelKind = 'chat'): Promise<LlmModelInfo[]> {
    if (kind === 'chat') return [{ provider, id: 'chat', name: 'Chat' }]
    return this.offersImages ? [{ provider, id: 'painter', name: 'Painter', kind, inputModalities: ['text', 'image'] }] : []
  }
  override async prepareCall(provider: string, model: string): Promise<PreparedAdapterCall> {
    if (model === 'chat') return super.prepareCall(provider, model)
    return {
      model: { provider, id: model, name: model, kind: 'image-generation' },
      stream: () => { throw new Error('An image model must not receive a conversation') },
      operations: {
        'image-generation': (parameters, config) => ({
          request: { api: 'openai-images', endpoints: ['https://images.test/v1/images/generations'], body: { model: config.model, prompt: parameters.prompt }, references: parameters.references },
          run: async (_options, observer) => observer.dispatch(async () => {
            this.images.push(parameters)
            return { data: PNG, mediaType: 'image/png' as const }
          }),
        }),
      },
    }
  }
  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const args = this.script.shift()
    if (args === undefined) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Done' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const block = { type: 'tool-call' as const, id: ToolCallId(`call-${String(this.requests.length)}`), name: 'generate_image', arguments: JSON.stringify(args) }
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

async function bench(options: { offersImages?: boolean; config?: ToolImageGeneration.Config } = {}) {
  const ctx = new Context()
  const root = await realpath(await mkdtemp(join(tmpdir(), 'generate-image-')))
  onTestFinished(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(LocalAttachmentStore, { dshHome: join(root, '.home') })
  const loop = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(ImageGeneration, {})
  await ctx.plugin(ToolImageGeneration, options.config ?? {})
  const adapter = new StudioAdapter(options.offersImages ?? true)
  ctx.llm.registerAdapter(['studio'], adapter)
  const agent = await loop.create(SessionId('image-chat'), { provider: 'studio', model: 'chat' }, { cwd: root })
  const run = async (...script: object[]) => {
    adapter.script = script
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Draw it' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    return results(adapter).slice(-script.length)
  }
  return { ctx, root, adapter, agent, run }
}

/** Tool results as the next model request carries them. */
function results(adapter: StudioAdapter): ToolResultMessage[] {
  return adapter.requests.at(-1)?.messages.filter((message): message is ToolResultMessage => message.role === 'tool') ?? []
}

const text = (message: ToolResultMessage | undefined): string =>
  message?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') ?? ''
const imageId = (message: ToolResultMessage | undefined): string =>
  message?.content.flatMap(block => block.type === 'image' ? [String(block.attachment.attachmentId)] : [])[0] ?? ''

describe('generate_image', () => {
  it('is offered only while an image model is available', async () => {
    const without = await bench({ offersImages: false })
    await without.run()
    expect(without.adapter.requests[0]?.tools?.map(tool => tool.name) ?? []).not.toContain('generate_image')
    const having = await bench()
    await having.run()
    expect(having.adapter.requests[0]?.tools?.map(tool => tool.name)).toContain('generate_image')
  })

  it('stores the picture, shows it to the model, and saves the original beside the project', async () => {
    const { root, adapter, run } = await bench()
    const [result] = await run({ prompt: 'a red kite', size: '1024x1024', transparent_background: true, save_path: 'kite.jpg' })
    expect(result).toMatchObject({ isError: false, content: [{ type: 'text' }, { type: 'image', attachment: { mediaType: 'image/png', width: 1, height: 1 } }] })
    expect(adapter.images).toMatchObject([{ prompt: 'a red kite', references: [], size: '1024x1024', background: 'transparent' }])
    // The provider answered with PNG, so the file is named for its real format.
    expect(await readFile(join(root, 'kite.png'))).toEqual(PNG)
    expect(text(result)).toContain(`Original file: ${join(root, 'kite.png')} (the extension names the real format, image/png; do not rename it).`)
  })

  it('edits an earlier picture by id and follows a picture file', async () => {
    const { root, adapter, run } = await bench()
    await writeFile(join(root, 'style.png'), PNG)
    const [first] = await run({ prompt: 'a red kite' })
    const id = imageId(first)
    const [second] = await run({ prompt: 'make it blue', reference_images: [id.slice(0, 20), 'style.png'] })
    expect(second?.isError).toBe(false)
    expect(adapter.images[1]?.references).toMatchObject([{ attachmentId: id }, { name: 'style.png', mediaType: 'image/png' }])
  })

  it('never replaces a file and keeps the paid picture', async () => {
    const { root, run } = await bench()
    await writeFile(join(root, 'kite.png'), 'mine')
    const [result] = await run({ prompt: 'a red kite', save_path: 'kite.png' })
    expect(result?.isError).toBe(false)
    expect(imageId(result)).toMatch(/^sha256:/)
    expect(text(result)).toContain('the file was not saved')
    expect(await readFile(join(root, 'kite.png'), 'utf8')).toBe('mine')
  })

  it.each([
    ['an empty prompt', { prompt: ' ' }, 'prompt must be a non-empty string'],
    ['too many references', { prompt: 'x', reference_images: ['a.png', 'b.png'] }, 'at most 1 images'],
    ['an empty reference', { prompt: 'x', reference_images: [''] }, 'must not contain empty strings'],
    ['an empty save path', { prompt: 'x', save_path: ' ' }, 'save_path must be a non-empty path'],
    ['an image of another conversation', { prompt: 'x', reference_images: [`sha256:${'b'.repeat(64)}`] }, 'is not an image in this conversation'],
    ['a missing file', { prompt: 'x', reference_images: ['absent.png'] }, 'does not exist'],
    ['a directory', { prompt: 'x', reference_images: ['.'] }, 'is not a file'],
    ['a file that is not a picture', { prompt: 'x', reference_images: ['notes.txt'] }, 'is not a PNG, JPEG, WebP, or GIF file'],
  ])('refuses %s before any paid request', async (_case, args, message) => {
    const { root, adapter, run } = await bench({ config: { maxReferences: 1 } })
    await writeFile(join(root, 'notes.txt'), 'plain text')
    const [result] = await run(args)
    expect(result?.isError).toBe(true)
    expect(text(result)).toContain(message)
    expect(adapter.images).toEqual([])
  })

  it('refuses a protected location before any paid request', async () => {
    const { ctx, adapter, run } = await bench()
    ctx.on('fs/authorize-target', (path, access) => { if (access === 'write') throw new Error(`Writing ${path} is not allowed.`) })
    const [result] = await run({ prompt: 'x', save_path: 'kite.png' })
    expect(result?.isError).toBe(true)
    expect(text(result)).toContain('is not allowed')
    expect(adapter.images).toEqual([])
  })
})
