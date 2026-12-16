/** Both optional Web voice bundles, with a synthetic microphone and isolated Host speech endpoints. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  captureStableAria, compareOrRefreshGolden, launchWebScaffold, selectedSessionFixture, seedSession,
  watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const EXPERIMENTAL = fileURLToPath(new URL('../../../packages/experimental/', import.meta.url))
const GOLDENS = fileURLToPath(new URL('../../../snapshots/web/voice-cloud/', import.meta.url))
const SEED = fileURLToPath(new URL('../../../snapshots/web/seeded-history/session.v7.jsonl', import.meta.url))
const MODE = webSnapshotMode()
const ORIGIN = 'https://voice-fixture.invalid'

it.skipIf(MODE === 'record')('confirms dictation and reading separately, speaks only the reply and inserts an unsubmitted draft', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cloud-voice-'))
  const resources: { scaffold?: WebScaffold; browser?: Browser } = {}
  onTestFinished(async () => {
    try { await resources.browser?.close() } finally {
      try { await resources.scaffold?.close() } finally {
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        await rm(root, { force: true, recursive: true })
      }
    }
  })
  const requests: string[] = [], spoken: unknown[] = []
  const localFetch = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : String(request))
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return localFetch(request, init)
    if (url.origin !== ORIGIN) throw new Error('External requests are disabled in this fixture')
    requests.push(url.pathname)
    const headers = new Headers(init?.headers)
    expect(init?.redirect).toBe('error')
    if (url.pathname === '/asr') {
      expect(headers.get('authorization')).toBe('Bearer fixture-dictation')
      const data = await new Request(url, init).formData()
      const audio = data.get('file')
      if (audio === null || typeof audio === 'string') throw new Error('Expected an audio file')
      expect(Buffer.from(await audio.arrayBuffer()).subarray(0, 4).toString()).toBe('RIFF')
      return Response.json({ text: 'Review this draft', duration_ms: 500 })
    }
    expect(url.pathname).toBe('/tts')
    expect(headers.get('authorization')).toBe('Bearer fixture-reading')
    if (typeof init?.body !== 'string') throw new Error('Expected a JSON body')
    const body: unknown = JSON.parse(init.body)
    spoken.push(body)
    return new Response(new Uint8Array(24_000 * 2 * 15), { headers: { 'content-type': 'audio/pcm' } })
  })
  vi.stubEnv('DSH_FIXTURE_DICTATION_KEY', 'fixture-dictation')
  vi.stubEnv('DSH_FIXTURE_READING_KEY', 'fixture-reading')
  const overlay = join(root, 'fixture.patch.yml')
  await writeFile(overlay, [
    '- id: speech-to-text-sensevoice', '  disabled: true',
    '- id: speech-to-text', '  config:', '    defaultProvider: deepseek-asr',
    '- id: speech-to-text-deepseek', '  config:', '    enabled: true', '    credentialRef: DSH_FIXTURE_DICTATION_KEY',
    '    endpoint: ' + ORIGIN + '/asr',
    '- id: text-to-speech-deepseek', '  config:', '    enabled: true', '    credentialRef: DSH_FIXTURE_READING_KEY',
    '    endpoint: ' + ORIGIN + '/tts', '',
  ].join('\n'))
  const dirs = ['voice-input-bundle', 'read-aloud-bundle'].map(name => join(EXPERIMENTAL, name))
  const scaffold = resources.scaffold = await launchWebScaffold({
    extraInstallAnchors: dirs.map(dir => join(dir, 'package.json')),
    extraOverlayPath: [...dirs.map(dir => join(dir, 'cordis.patch.yml')), overlay],
  })
  await seedSession(scaffold, await readFile(await selectedSessionFixture(SEED), 'utf8'), 'voice-cloud-web')
  const browser = resources.browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--mute-audio'] })
  const page = await newEnglishPage(browser), tripwire = watchConsole(page)
  const confirmations: string[] = []
  let allow = false
  page.on('dialog', async (dialog) => {
    confirmations.push(dialog.message())
    if (allow) await dialog.accept()
    else await dialog.dismiss()
  })
  await page.goto(scaffold.authenticatedUrl)
  await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  await page.locator('[role="treeitem"]').first().waitFor({ timeout: 15_000 })
  await page.locator('[role="treeitem"]').first().click({ timeout: 15_000 })
  await page.locator('[role="treeitem"]').nth(1).click({ timeout: 10_000 })
  const read = page.getByRole('button', { name: 'Read aloud', exact: true })
  const record = page.getByRole('button', { name: 'Start recording', exact: true })
  await read.waitFor({ timeout: 10_000 })
  await record.waitFor({ timeout: 10_000 })
  await read.click()
  await record.click()
  expect(confirmations).toHaveLength(2)
  expect(confirmations[0]).toContain('readable text')
  expect(confirmations[1]).toContain('recording')
  expect(confirmations.every(text => text.includes(ORIGIN))).toBe(true)
  expect(requests).toEqual([])
  expect(await page.locator('[data-voice-activity]').count()).toBe(0)
  allow = true
  await read.click()
  const stop = page.getByRole('button', { name: 'Stop reading', exact: true })
  await stop.waitFor({ timeout: 10_000 })
  await expect.poll(async () => ({
    state: await page.locator('[data-read-aloud]').last().getAttribute('data-read-aloud', { timeout: 500 }),
    calls: requests, notice: await page.getByRole('alert').allTextContents(),
  }), { timeout: 4_000 }).toMatchObject({ state: 'playing', calls: ['/tts'], notice: [] })
  expect(spoken).toEqual([{ text: 'DONE', voice_id: 'stella', format: 'pcm', filter_markdown: false }])
  await compareOrRefreshGolden(join(GOLDENS, 'reading.expected.md'), await captureStableAria(page, '[data-turn-tail]', scaffold.workspaceCwd), MODE)
  await stop.click()
  await read.waitFor({ timeout: 10_000 })
  await record.click()
  const send = page.getByRole('button', { name: 'Stop and transcribe', exact: true })
  await send.waitFor({ timeout: 10_000 })
  await compareOrRefreshGolden(join(GOLDENS, 'recording.expected.md'), await captureStableAria(page, '[data-voice-activity]', scaffold.workspaceCwd), MODE)
  await send.click()
  const input = page.locator('[data-composer-card] textarea:enabled')
  await expect.poll(() => input.inputValue(), { timeout: 10_000 }).toBe('Review this draft')
  expect(requests).toEqual(['/tts', '/asr'])
  expect(confirmations).toHaveLength(4)
  await page.getByRole('button', { name: 'Plugins', exact: true }).click()
  await page.locator('[data-plugin-item="text-to-speech"]').getByRole('button', { name: /View/ }).click({ timeout: 10_000 })
  const panel = '[data-plugin-item-detail="text-to-speech"]'
  const detail = page.locator(panel)
  const voice = detail.getByRole('combobox')
  await voice.selectOption('tide', { timeout: 10_000 })
  await expect.poll(() => voice.inputValue(), { timeout: 5_000 }).toBe('tide')
  const listen = detail.getByRole('button', { name: 'Listen', exact: true })
  allow = false
  await listen.click()
  expect(confirmations).toHaveLength(5)
  expect(requests).toEqual(['/tts', '/asr'])
  await compareOrRefreshGolden(join(GOLDENS, 'settings.expected.md'), await captureStableAria(page, panel, scaffold.workspaceCwd), MODE)
  allow = true
  await listen.click()
  await expect.poll(() => spoken.at(-1), { timeout: 5_000 }).toEqual({
    text: 'Hello, this is how read aloud sounds.', voice_id: 'tide', format: 'pcm', filter_markdown: false,
  })
  expect(confirmations).toHaveLength(6)
  expect(requests).toEqual(['/tts', '/asr', '/tts'])
  await detail.getByRole('button', { name: 'Stop', exact: true }).click({ timeout: 5_000 })
  expect(tripwire.pageErrors).toEqual([])
}, 90_000)
