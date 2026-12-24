/** Keyless browser acceptance of a personal image model: setup, a new image, an edit of it, and the model choice. */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-image-generation'
import { ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { responsiveBrowser } from './responsive-browser.ts'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden, launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/image-generation', import.meta.url))
const MODE = webSnapshotMode()
/** Plain 480x320 images: red for a new image, green for an edit. */
const RED = 'iVBORw0KGgoAAAANSUhEUgAAAeAAAAFAAQMAAABeBj04AAAAA1BMVEXIKChQLvxyAAAAKklEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAAAAAAAAAAIAXA0xAAAF+fq1VAAAAAElFTkSuQmCC'
const GREEN = 'iVBORw0KGgoAAAANSUhEUgAAAeAAAAFAAQMAAABeBj04AAAAA1BMVEUooEagnHLOAAAAKklEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAAAAAAAAAAIAXA0xAAAF+fq1VAAAAAElFTkSuQmCC'

function reply(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function draw(id: string, args: object): StreamChunk[] {
  const block = { type: 'tool-call' as const, id: ToolCallId(id), name: 'generate_image', arguments: JSON.stringify(args) }
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments },
    { type: 'block-end', index: 0, block },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

describe.skipIf(MODE === 'record')('web e2e: image generation', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let relay: Server
  let scratch: string
  const requests: { path: string; type: string; key: string | undefined; body: string }[] = []
  const logged: SessionEvent[] = []

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'dsh-image-generation-'))
    requests.length = 0
    logged.length = 0
    relay = createServer((request, response) => {
      const parts: Buffer[] = []
      request.on('data', (part: Buffer) => { parts.push(part) })
      request.on('end', () => {
        response.setHeader('content-type', 'application/json')
        if (request.url === '/v1/models') {
          response.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-image-relay' }, { id: 'cogview-relay' }] }))
          return
        }
        requests.push({
          path: request.url!, type: request.headers['content-type'] ?? '', key: request.headers.authorization,
          body: Buffer.concat(parts).toString('latin1'),
        })
        response.end(JSON.stringify({ data: [{ b64_json: request.url === '/v1/images/edits' ? GREEN : RED }] }))
      })
    })
    await new Promise<void>((resolve) => { relay.listen(0, '127.0.0.1', resolve) })
  })

  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail') await saveFailureShot(page, 'web-e2e-image-generation')
    try { await browser?.close() } finally {
      try { await scaffold?.close() } finally {
        relay.closeAllConnections()
        await new Promise((resolve) => { relay.close(resolve) })
        await rm(scratch, { recursive: true, force: true })
      }
    }
  })

  const settings = () => page.getByRole('dialog', { name: 'Settings', exact: true })
  const images = () => page.locator('[data-generated-images] img')

  async function openModels(): Promise<void> {
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await settings().getByRole('button', { name: 'Models', exact: true }).click()
  }

  async function ask(prompt: string): Promise<void> {
    const settled = scaffold.whenTurnSettled()
    await page.locator('textarea:enabled').last().fill(prompt)
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    await settled
  }

  it('adds a personal image model, draws and edits an image, and follows the chosen model', async () => {
    const replayOverride = join(scratch, 'replay.override.json')
    await writeFile(replayOverride, JSON.stringify([
      draw('first', { prompt: 'A red kite in a blue sky', save_path: 'kite.png' }), reply('KITE_DONE'),
      draw('second', { prompt: 'Make the kite green', reference_images: ['kite.png'] }), reply('EDIT_DONE'),
      draw('third', { prompt: 'A paper boat' }), reply('BOAT_DONE'),
    ].map(chunks => ({ kind: 'chunks', chunks }))))
    scaffold = await launchWebScaffold({ replayFixture: join(scratch, 'override-only.jsonl'), replayOverride })
    scaffold.ctx.on('session/event', (_session, event: SessionEvent) => { logged.push(event) })
    browser = await responsiveBrowser.launch()
    page = await newEnglishPage(browser)
    page.setDefaultTimeout(10_000)
    const tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)

    await openModels()
    const form = settings().getByRole('region', { name: 'Image generation', exact: true })
    await form.getByText('No image model', { exact: false }).first().waitFor()
    await settings().getByRole('button', { name: 'Add provider', exact: true }).click()
    await settings().getByRole('tab', { name: 'Custom', exact: true }).click()
    const custom = settings().locator('#models-add-custom-panel')
    await custom.getByLabel('Provider ID').fill('relay')
    await custom.getByLabel('Display name').fill('My relay')
    await custom.getByLabel('API key', { exact: true }).first().fill('personal-key')
    await custom.getByLabel('Base URL').fill(`http://127.0.0.1:${String((relay.address() as AddressInfo).port)}/v1`)
    await custom.getByRole('button', { name: 'Fetch available models' }).click()
    const picker = page.getByRole('dialog', { name: 'Choose models to add' })
    await picker.waitFor()
    await picker.getByRole('button', { name: 'Add selected' }).click()
    // A listing that states only ids still yields image models.
    await custom.getByRole('button', { name: 'Capacities 1', exact: true }).click()
    expect(await custom.getByLabel('Purpose 1').inputValue()).toBe('image-generation')
    await custom.getByRole('button', { name: 'Create provider', exact: true }).click()
    await expect.poll(() => form.getByLabel('Image model').locator('option').allTextContents()).toHaveLength(3)
    await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'settings.expected.md'),
      await captureStableAria(page, '[role="dialog"] section[aria-label="Image generation"]', scaffold.workspaceCwd), MODE)
    await page.keyboard.press('Escape')

    await ask('Draw a red kite and keep the file.')
    await expect.poll(() => images().count()).toBe(1)
    expect(await page.locator('[data-tool="generate_image"] img').count()).toBe(0)
    expect(requests[0]).toMatchObject({ path: '/v1/images/generations', key: 'Bearer personal-key' })
    expect(JSON.parse(requests[0]!.body)).toEqual({ model: 'gpt-image-relay', prompt: 'A red kite in a blue sky', n: 1 })
    expect((await readFile(join(scaffold.workspaceCwd, 'workspace', 'kite.png'))).toString('base64')).toBe(RED)

    await ask('Make it green.')
    await expect.poll(() => images().count()).toBe(2)
    expect(requests[1]).toMatchObject({ path: '/v1/images/edits', type: expect.stringMatching(/^multipart\/form-data/) as string })
    await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'conversation.expected.md'),
      await captureStableAria(page, '[data-generated-images]', scaffold.workspaceCwd), MODE)
    await images().first().click()
    await page.getByRole('dialog', { name: 'Image preview' }).waitFor()
    await page.keyboard.press('Escape')

    await openModels()
    await form.getByLabel('Image model').selectOption({ label: 'cogview-relay · My relay' })
    await page.keyboard.press('Escape')
    await ask('Draw a paper boat.')
    await expect.poll(() => requests.length).toBe(3)
    expect(JSON.parse(requests[2]!.body)).toMatchObject({ model: 'cogview-relay' })

    const recorded = logged.filter(event => event.type === 'image/generation-request')
    expect(recorded).toHaveLength(3)
    expect(JSON.stringify(recorded)).not.toContain('personal-key')
    expect(tripwire.pageErrors).toEqual([])
    await assertFixtureInventory(SNAPSHOT_DIR, ['conversation.expected.md', 'settings.expected.md'])
  }, 120_000)

  it('withdraws and restores the tool with the plugin', async () => {
    scaffold = await launchWebScaffold()
    const { ctx } = scaffold
    const handle = await ctx.agents.create({
      sessionId: SessionId('image-switch'),
      setup: agentCtx => ctx.agentPresets.mount(agentCtx).then(() => undefined),
    })
    try {
      const offered = () => ctx.tools.schemas(handle.agent).some(schema => schema.name === 'generate_image')
      const row = [...ctx.loader.entries()].find(entry => entry.options.name === '@deepseek-ai/dsh-image-generation')!
      expect(offered()).toBe(true)
      await ctx.loader.update(row.id, { disabled: true })
      await expect.poll(offered).toBe(false)
      await ctx.loader.update(row.id, { disabled: false })
      await expect.poll(offered).toBe(true)
    } finally { await handle.dispose() }
  }, 60_000)
})
