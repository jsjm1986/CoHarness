/** The public deployment CLI's self-contained directory remains usable without any application server. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { responsiveBrowser, responsiveMobileEmulation } from './responsive-browser.ts'
import { auditResponsiveControls } from './responsive-controls.ts'
import { auditWorkflowState } from './workflow-responsive-state.ts'

it('opens an offline three-node directory and enters direct or tunnel destinations without sharing opener state', async (test) => {
  const root = await mkdtemp(join(tmpdir(), 'rescue-directory-browser-'))
  test.onTestFinished(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'maintenance.html')
  await promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx/esm'),
    fileURLToPath(new URL('../../../gateway/scripts/steward-rescue.ts', import.meta.url)),
    fileURLToPath(new URL('../../cli/config/examples/steward-rescue/fleet.example.json', import.meta.url)), '--fleet', directory],
  { signal: test.signal, env: { ...process.env, TSX_TSCONFIG_PATH: fileURLToPath(new URL('../../../gateway/tsconfig.run.json', import.meta.url)) } })
  const browser = await responsiveBrowser.launch({ headless: true })
  test.onTestFinished(() => browser.close())
  const context = await browser.newContext({ hasTouch: true, isMobile: responsiveMobileEmulation,
    viewport: { width: 390, height: 844 } })
  test.onTestFinished(() => context.close())
  let blockedRequests = 0
  await context.route(/^https?:/u, (route) => { blockedRequests++; return route.abort('internetdisconnected') })
  const probe = await context.newPage()
  await expect(probe.goto('https://network-fence.example.test/')).rejects.toThrow()
  await probe.close()
  expect(blockedRequests).toBe(1)
  const page = await context.newPage()
  const network: string[] = []
  page.on('request', (request) => { if (/^https?:/u.test(request.url())) network.push(request.url()) })
  await page.goto(pathToFileURL(directory).href)
  expect(await page.getByRole('heading', { name: '救援中心 / Recovery center', exact: true, level: 1 }).count()).toBe(1)
  expect(await page.locator('li').count()).toBe(3)
  expect(await page.getByRole('link').count()).toBe(6)
  expect(await page.locator('main').evaluate(element => getComputedStyle(element).paddingTop)).toBe('40px')
  await auditResponsiveControls(page, page.locator('main'), 'rescue/offline-directory')
  await auditWorkflowState(page, 'rescue', 'offline-directory', page.locator('main'))
  await page.emulateMedia({ colorScheme: 'dark' })
  await auditWorkflowState(page, 'rescue', 'offline-directory-dark', page.locator('main'))
  expect(network).toEqual([])
  expect(blockedRequests).toBe(1)
  if (process.env.DSH_FEATURE_LAYOUT_SCREENSHOTS !== undefined) {
    await mkdir(process.env.DSH_FEATURE_LAYOUT_SCREENSHOTS, { recursive: true })
    await page.screenshot({ path: join(process.env.DSH_FEATURE_LAYOUT_SCREENSHOTS, 'rescue-directory-dark.png'), fullPage: true })
  }
  await context.unrouteAll({ behavior: 'wait' })
  const requests: Array<{ url: string; referer: string | undefined }> = []
  await context.route('https://**/*', async (route) => {
    requests.push({ url: route.request().url(), referer: route.request().headers().referer })
    await route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Independent service</title>' })
  })
  for (const destination of ['https://192.0.2.10:19099/', 'https://mac.rescue.example.test/']) {
    const opened = page.waitForEvent('popup')
    await page.locator(`a[href="${destination}"]`).click()
    const popup = await opened
    await popup.waitForLoadState('domcontentloaded')
    expect(popup.url()).toBe(destination)
    expect(await popup.evaluate(() => window.opener === null)).toBe(true)
    await popup.close()
  }
  expect(requests).toEqual([
    { url: 'https://192.0.2.10:19099/', referer: undefined },
    { url: 'https://mac.rescue.example.test/', referer: undefined },
  ])
  expect(page.url()).toBe(pathToFileURL(directory).href)
})
