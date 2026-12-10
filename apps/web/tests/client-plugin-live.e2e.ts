/** Real profile, Remote, bundle scripts and Cordis slots: page-local client lifecycle without navigation. */
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { cp, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { chromium, type Page } from 'playwright'
import { expect, it, onTestFailed, onTestFinished } from 'vitest'
import { launchWebScaffold, watchConsole, captureStableAria, compareOrRefreshGolden, webSnapshotMode } from './scaffold.ts'
import { saveFailureShot, ZH_BROWSER_LOCALE } from './support.ts'
import { stampClientArtifact } from '../../../packages/client/modules/src/artifact-revision.ts'

const FIXTURE = fileURLToPath(new URL('./fixtures/plugins/fixture-live-client', import.meta.url))
const EXPECTED = fileURLToPath(new URL('./expected/client-plugin-live', import.meta.url))

it('reuses a content-stamped plugin after a filesystem generation and preserves drafts through a real code rebuild', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'dsh-client-content-cache-'))
  onTestFinished(() => rm(fixture, { recursive: true, force: true }))
  await cp(FIXTURE, fixture, { recursive: true })
  const file = join(fixture, 'client.js')
  const source = await readFile(file, 'utf8')
  await writeFile(file, stampClientArtifact(source, []))
  const scaffold = await launchWebScaffold({ extraInstallAnchors: [join(fixture, 'package.json')] })
  onTestFinished(() => scaffold.close())
  await scaffold.ctx.loader.create({ name: '@fixture/live-client' })
  const browser = await chromium.launch()
  onTestFinished(async () => { await browser.close() })
  const page = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
  onTestFailed(() => saveFailureShot(page, 'web-e2e-client-content-cache'))
  const console = watchConsole(page)
  await openPluginSettings(page, scaffold.authenticatedUrl)
  await page.locator('[data-live-client]').waitFor()
  const graph = scaffold.ctx.clientModules.graph()
  const row = graph.entries.find(row => row.id === '@fixture/live-client')!
  const batch = graph.batches.find(batch => batch.entries.includes(row.id))!
  const resourceUrl = new URL(batch.url, page.url()).href
  const transfer = (url: string) => page.evaluate(url => performance.getEntriesByName(url, 'resource')
    .map(entry => (entry as PerformanceResourceTiming).transferSize).at(-1), url)
  const initialTransfer = await transfer(resourceUrl)
  expect(initialTransfer).toBeGreaterThan(0)
  const original = await stat(file)
  await utimes(file, original.atime, new Date(original.mtimeMs + 10_000))
  const touchedRevision = scaffold.ctx.clientModules.rebuilt('@fixture/live-client')
  const afterTouch = scaffold.ctx.clientModules.graph()
  const currentBatch = afterTouch.batches.find(batch => batch.entries.includes(row.id))!
  const reloadResourceUrl = new URL(currentBatch.url, page.url()).href

  const reloadStarted = performance.now()
  await page.reload({ waitUntil: 'load' })
  await page.locator('[data-live-client]').waitFor()
  const reloadVisibleMs = performance.now() - reloadStarted
  const reloadedTransfer = await transfer(reloadResourceUrl)
  process.stdout.write(`client-content-cache ${JSON.stringify({
    initialTransfer, reloadedTransfer, reloadVisibleMs,
    resourceUrlStable: reloadResourceUrl === resourceUrl, graphRetained: afterTouch === graph,
  })}\n`)
  expect(touchedRevision).toBe(row.rev)
  expect(afterTouch).toBe(graph)
  expect(reloadedTransfer).toBe(0)
  await compareOrRefreshGolden(join(EXPECTED, 'enabled.expected.md'), await captureStableAria(page, '[data-live-client]', scaffold.workspaceCwd), webSnapshotMode())
  const settings = await openPluginSettings(page, page.url())
  const draft = settings.getByLabel('命令超时（毫秒）')
  await draft.fill('123456')
  const changed = source.replace('动态插件已启用', '动态插件内容更新已启用').replace('Live plugin enabled', 'Live plugin content updated')
  expect(changed).not.toBe(source)
  await writeFile(file, stampClientArtifact(changed, []))
  const updated = await stat(file)
  await utimes(file, updated.atime, new Date(updated.mtimeMs + 20_000))
  expect(scaffold.ctx.clientModules.rebuilt('@fixture/live-client')).not.toBe(row.rev)
  await page.getByText('动态插件内容更新已启用', { exact: true }).waitFor()
  expect(await draft.inputValue()).toBe('123456')
  expect(await page.evaluate(() => document.documentElement.dataset.liveMounts)).toBe('2')
  await compareOrRefreshGolden(join(EXPECTED, 'content-rebuilt.expected.md'), await captureStableAria(page, '[data-live-client]', scaffold.workspaceCwd), webSnapshotMode())
  expect(console.pageErrors).toEqual([])
}, 90_000)

/** Open the sidebar Plugins panel — it owns this page's module-sync diagnostics. */
async function openPluginsPanel(page: Page, url: string) {
  await page.goto(url, { waitUntil: 'load' })
  await page.getByRole('navigation', { name: '面板' }).getByRole('button', { name: '插件', exact: true }).click()
  await page.locator('[data-plugin-panel]').waitFor()
}

/**
 * Open the terminal item's page inside the sidebar Plugins panel; its staged
 * timeout edit is the page-owned state these tests track across live
 * composition.
 */
async function openPluginSettings(page: Page, url: string) {
  await openPluginsPanel(page, url)
  const panel = page.locator('[data-plugin-panel]')
  try {
    await panel.getByRole('button', { name: '查看 终端', exact: true }).click()
    await panel.getByLabel('命令超时（毫秒）').waitFor()
    return panel
  } catch (error) {
    await saveFailureShot(page, 'web-e2e-client-plugins')
    throw error
  }
}

it('synchronizes two pages, disposes effects and restores an offline page from the latest graph without navigation', async () => {
  const scaffold = await launchWebScaffold({
    extraInstallAnchors: [join(FIXTURE, 'package.json')],
  })
  onTestFinished(() => scaffold.close())
  const host = scaffold.ctx.loader.ctx.fiber.uid
  const browser = await chromium.launch()
  onTestFinished(async () => { await browser.close() })
  try {
    const context = await browser.newContext({ viewport: { width: 1680, height: 1000 }, locale: ZH_BROWSER_LOCALE })
    const otherContext = await browser.newContext({ viewport: { width: 1680, height: 1000 }, locale: ZH_BROWSER_LOCALE })
    const page = await context.newPage()
    const other = await otherContext.newPage()
    const consoles = [watchConsole(page), watchConsole(other)]
    onTestFailed(() => saveFailureShot(page, 'web-e2e-client-live'))
    await openPluginSettings(page, scaffold.authenticatedUrl)
    const otherSettings = await openPluginSettings(other, scaffold.authenticatedUrl)
    let entryId: string | undefined
    const toggle = async () => {
      if (entryId === undefined) entryId = await scaffold.ctx.loader.create({ name: '@fixture/live-client' })
      else { scaffold.ctx.loader.remove(entryId); entryId = undefined }
    }
    let navigations = 0
    for (const target of [page, other]) target.on('framenavigated', () => { navigations++ })
    const live = (target: Page) => target.locator('[data-live-client]')
    const dataset = (target: Page) => target.evaluate(() => ({
      liveMounts: document.documentElement.dataset.liveMounts,
      liveDisposals: document.documentElement.dataset.liveDisposals,
      liveHits: document.documentElement.dataset.liveHits,
    }))
    const ping = (target: Page) => target.evaluate(() => { window.dispatchEvent(new Event('dsh-fixture-ping')) })
    expect(await live(page).count()).toBe(0)
    expect(scaffold.ctx.clientModules.graph().entries.some(row => row.id === '@fixture/live-client')).toBe(false)

    await toggle()
    for (const target of [page, other]) {
      await live(target).waitFor()
      expect(await live(target).evaluate(el => getComputedStyle(el).color)).toBe('rgb(12, 34, 56)')
      await ping(target)
      expect((await dataset(target)).liveHits).toBe('1')
    }
    await compareOrRefreshGolden(join(EXPECTED, 'enabled.expected.md'), await captureStableAria(page, '[data-live-client]', scaffold.workspaceCwd), webSnapshotMode())

    // The staged card edit is page-owned state that live composition must preserve.
    const draft = otherSettings.getByLabel('命令超时（毫秒）')
    await draft.fill('123456')
    await toggle()
    for (const target of [page, other]) {
      await expect.poll(() => live(target).count()).toBe(0)
      await expect.poll(async () => (await dataset(target)).liveDisposals).toBe('1')
      await ping(target)
      expect((await dataset(target)).liveHits).toBe('1')
      expect(await target.locator('style[data-plugin="@fixture/live-client"]').count()).toBe(0)
    }
    expect(await draft.inputValue()).toBe('123456')
    await toggle()
    for (const target of [page, other]) {
      await live(target).waitFor()
      expect(await live(target).count()).toBe(1)
      expect((await dataset(target)).liveMounts).toBe('2')
      expect(await target.locator('style[data-plugin="@fixture/live-client"]').count()).toBe(1)
    }

    const disconnected = other.waitForEvent('requestfailed', request => request.url().includes('/plugins/events'))
    await otherContext.setOffline(true)
    // Chromium offline emulation leaves established SSE sockets open. Cycling this
    // fixture's transport plugin closes them without replacing the Host or profile.
    const transport = [...scaffold.ctx.loader.entries()].find(entry => entry.options.name === '@deepseek-ai/dsh-client-hmr')!.fiber!
    const reconnected = page.waitForResponse(response => response.url().includes('/plugins/events') && response.status() === 200)
    await transport.restart()
    await disconnected
    await reconnected
    await toggle()
    await expect.poll(() => live(page).count()).toBe(0)
    expect(await live(other).count()).toBe(1)
    await otherContext.setOffline(false)
    await expect.poll(() => live(other).count(), { timeout: 20_000 }).toBe(0)
    expect(await draft.inputValue()).toBe('123456')
    expect(navigations).toBe(0)
    expect(scaffold.ctx.loader.ctx.fiber.uid).toBe(host)
    for (const console of consoles) expect(console.pageErrors).toEqual([])
  } finally {
    await browser.close()
    await scaffold.close()
  }
}, 90_000)

it('keeps a failed client download local and retries without changing Host enablement', async () => {
  const scaffold = await launchWebScaffold({ extraInstallAnchors: [join(FIXTURE, 'package.json')] })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  onTestFinished(async () => { await browser.close() })
  try {
    const page = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
    onTestFailed(() => saveFailureShot(page, 'web-e2e-client-live-retry'))
    await openPluginsPanel(page, scaffold.authenticatedUrl)
    const bundle = (url: URL) => url.pathname.startsWith('/plugins/') && url.search.includes('@fixture/live-client/client.js')
    await page.route(bundle, route => route.abort())
    const entryId = await scaffold.ctx.loader.create({ name: '@fixture/live-client' })
    const failure = page.locator('[data-client-sync-failure]')
    await failure.waitFor()
    expect(scaffold.ctx.loader.resolve(entryId).fiber?.state).toBe(2)
    expect(await page.locator('[data-live-client]').count()).toBe(0)
    expect(scaffold.ctx.clientModules.graph().entries.some(row => row.id === '@fixture/live-client')).toBe(true)
    await page.unroute(bundle)
    await failure.getByRole('button', { name: '重试本页面同步' }).click()
    await page.locator('[data-live-client]').waitFor()
    await expect.poll(() => failure.count()).toBe(0)
    expect(scaffold.ctx.loader.resolve(entryId).fiber?.state).toBe(2)
  } finally {
    await browser.close()
    await scaffold.close()
  }
}, 90_000)

it('removes a client activation notice when its service arrives in the same page', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-client-activation-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const consumer = join(root, 'consumer'), provider = join(root, 'provider')
  const providerId = '@fixture/late-client-service'
  await cp(FIXTURE, consumer, { recursive: true })
  await mkdir(provider)
  const file = join(consumer, 'client.js')
  await writeFile(file, (await readFile(file, 'utf8')).replace("inject: ['slots', 'locale']", "inject: ['slots', 'locale', 'fixtureLateService']"))
  const manifest = join(consumer, 'package.json')
  await writeFile(manifest, (await readFile(manifest, 'utf8')).replace('"platform": "web"', '"platform": "web", "optional": true'))
  await writeFile(join(provider, 'package.json'), JSON.stringify({
    name: providerId, version: '0.0.1', type: 'module',
    exports: { '.': './index.js', './client': './client.js' }, dsh: { client: { platform: 'web' } },
  }))
  await cp(join(FIXTURE, 'index.js'), join(provider, 'index.js'))
  await writeFile(join(provider, 'client.js'), `window.__ModuleLoader__.load({
    id: ${JSON.stringify(providerId)},
    factory: () => ({ apply(ctx) { ctx.effect(() => {
      const enable = () => { ctx.provide('fixtureLateService', {}) }
      window.addEventListener('fixture-ready', enable, { once: true })
      return () => { window.removeEventListener('fixture-ready', enable) }
    }) } }),
  })\n`)
  const scaffold = await launchWebScaffold({ extraInstallAnchors: [manifest, join(provider, 'package.json')] })
  onTestFinished(() => scaffold.close())
  await scaffold.ctx.loader.create({ name: providerId })
  const entry = await scaffold.ctx.loader.create({ name: '@fixture/live-client' })
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
  await openPluginsPanel(page, scaffold.authenticatedUrl)
  const failure = page.locator('[data-client-sync-failure]')
  await failure.getByText(/missing services: fixtureLateService/).waitFor()
  await compareOrRefreshGolden(join(EXPECTED, 'activation-waiting.expected.md'), await captureStableAria(page, '[data-client-sync-failure]', scaffold.workspaceCwd), webSnapshotMode())

  await page.evaluate(() => { window.dispatchEvent(new Event('fixture-ready')) })
  await page.locator('[data-live-client]').waitFor()
  await failure.waitFor({ state: 'detached' })
  await compareOrRefreshGolden(join(EXPECTED, 'enabled.expected.md'), await captureStableAria(page, '[data-live-client]', scaffold.workspaceCwd), webSnapshotMode())
  expect(scaffold.ctx.loader.resolve(entry).fiber?.state).toBe(2)
}, 90_000)

it('recovers an uncreated client entry with rebuilt factory code without navigation', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'dsh-client-rebuild-'))
  // Finished hooks unwind in reverse order, so the Host closes before its fixture is removed.
  onTestFinished(() => rm(fixture, { recursive: true, force: true }))
  await cp(FIXTURE, fixture, { recursive: true })
  const file = join(fixture, 'client.js')
  const source = await readFile(file, 'utf8')
  const broken = source.replace("const React = require('react')", "throw new Error('fixture r0 factory failed')")
  expect(broken).not.toBe(source)
  await writeFile(file, broken)
  const scaffold = await launchWebScaffold({ extraInstallAnchors: [join(fixture, 'package.json')] })
  onTestFinished(() => scaffold.close())
  const host = scaffold.ctx.loader.ctx.fiber.uid
  const browser = await chromium.launch()
  onTestFinished(async () => { await browser.close() })
  try {
    const page = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
    onTestFailed(() => saveFailureShot(page, 'web-e2e-client-factory-rebuild'))
    const settings = await openPluginSettings(page, scaffold.authenticatedUrl)
    const draft = settings.getByLabel('命令超时（毫秒）')
    await draft.fill('123456')
    let navigations = 0
    page.on('framenavigated', () => { navigations++ })
    const entryId = await scaffold.ctx.loader.create({ name: '@fixture/live-client' })
    const failure = page.locator('[data-client-sync-failure]')
    await failure.getByText(/fixture r0 factory failed/).waitFor()
    const rebuilt = source.replace('动态插件已启用', '动态插件 r1 已启用').replace('Live plugin enabled', 'Live plugin r1 enabled')
    await writeFile(file, rebuilt)
    scaffold.ctx.clientModules.rebuilt('@fixture/live-client')
    await page.getByText('动态插件 r1 已启用', { exact: true }).waitFor()
    await expect.poll(() => failure.count()).toBe(0)
    await compareOrRefreshGolden(join(EXPECTED, 'recovered.expected.md'), await captureStableAria(page, '[data-live-client]', scaffold.workspaceCwd), webSnapshotMode())
    expect(await draft.inputValue()).toBe('123456')
    expect(await page.locator('style[data-plugin="@fixture/live-client"]').count()).toBe(1)
    expect(await page.evaluate(() => document.documentElement.dataset.liveMounts)).toBe('1')
    expect(scaffold.ctx.loader.resolve(entryId).fiber?.state).toBe(2)
    expect(scaffold.ctx.loader.ctx.fiber.uid).toBe(host)
    expect(navigations).toBe(0)
  } finally {
    await browser.close()
  }
})

it('reports bootstrap rebuilds without remounting the settings page or navigating', async () => {
  const scaffold = await launchWebScaffold()
  onTestFinished(() => scaffold.close())
  const host = scaffold.ctx.loader.ctx.fiber.uid
  const browser = await chromium.launch()
  onTestFinished(async () => { await browser.close() })
  try {
    const page = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
    const console = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-client-bootstrap-rebuild'))
    const publication = Promise.withResolvers<undefined>()
    onTestFinished(() => { publication.resolve(undefined) })
    await page.route('**/plugins/events', async (route) => {
      await publication.promise
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: `data: ${JSON.stringify({ type: 'rebuilt', id: '@deepseek-ai/dsh-client-modules', rev: 'fixture-changed-bootstrap' })}\n\n`,
      })
    })
    const settings = await openPluginSettings(page, scaffold.authenticatedUrl)
    const draft = settings.getByLabel('命令超时（毫秒）')
    await draft.fill('123456')
    const originalInput = await draft.elementHandle()
    let navigations = 0
    page.on('framenavigated', () => { navigations++ })
    publication.resolve(undefined)
    const failure = page.locator('[data-client-sync-failure]')
    await failure.getByText(/replacing bootstrap module .* requires a page reload/).waitFor()
    // The banner sits above the panel's item page, so the retry clicks directly.
    await failure.getByRole('button', { name: '重试本页面同步' }).click()
    await failure.getByText(/replacing bootstrap module .* requires a page reload/).waitFor()
    await compareOrRefreshGolden(join(EXPECTED, 'bootstrap-rebuild.expected.md'), await captureStableAria(page, '[data-client-sync-failure]', scaffold.workspaceCwd), webSnapshotMode())
    expect(await originalInput.evaluate(input => input.isConnected)).toBe(true)
    expect(await draft.inputValue()).toBe('123456')
    expect(scaffold.ctx.loader.ctx.fiber.uid).toBe(host)
    expect(navigations).toBe(0)
    expect(console.pageErrors).toEqual([])
  } finally {
    await browser.close()
  }
})

it('removes the client UI and resources while Host cleanup is still pending', async () => {
  const scaffold = await launchWebScaffold({ extraInstallAnchors: [join(FIXTURE, 'package.json')] })
  let release!: () => void
  const cleanup = new Promise<void>((resolve) => { release = resolve })
  onTestFinished(async () => { release(); await scaffold.close() })
  const host = scaffold.ctx.loader.ctx.fiber.uid
  const browser = await chromium.launch()
  onTestFinished(async () => { await browser.close() })
  try {
    const page = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
    await openPluginSettings(page, scaffold.authenticatedUrl)
    let navigations = 0
    page.on('framenavigated', () => { navigations++ })
    const entryId = await scaffold.ctx.loader.create({ name: '@fixture/live-client' })
    const live = page.locator('[data-live-client]')
    await live.waitFor()
    const fiber = scaffold.ctx.loader.resolve(entryId).fiber!
    let hostDisposed = false
    fiber.ctx.effect(() => async () => { await cleanup; hostDisposed = true })
    scaffold.ctx.loader.remove(entryId)
    await expect.poll(() => live.count()).toBe(0)
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.liveDisposals)).toBe('1')
    expect(await page.locator('style[data-plugin="@fixture/live-client"]').count()).toBe(0)
    await page.evaluate(() => { window.dispatchEvent(new Event('dsh-fixture-ping')) })
    expect(await page.evaluate(() => document.documentElement.dataset.liveHits)).toBeUndefined()
    expect(hostDisposed).toBe(false)
    expect(scaffold.ctx.loader.ctx.fiber.uid).toBe(host)
    expect(navigations).toBe(0)
    release()
    while (fiber.inertia !== undefined) await fiber.inertia
    expect(hostDisposed).toBe(true)
  } finally {
    await browser.close()
  }
})
