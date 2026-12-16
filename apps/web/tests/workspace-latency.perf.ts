/** Compare the same cold workspace, first history paint, scroll and socket recovery on built clients. */
import { chromium, type WebSocketRoute } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { launchWebScaffold, seedSession, watchConsole } from './scaffold.ts'
import { newEnglishPage, waitForOptionalSettled } from './support.ts'

it.each([1, 2, 3, 4, 5])('measures a fresh browser context with long history, sample %i', async (sample) => {
  const scaffold = await launchWebScaffold({})
  onTestFinished(() => scaffold.close())
  const fixture = createChatScrollFixture({ markerPrefix: 'LATENCY', title: 'Workspace latency sample', turns: 88 })
  const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
  await workspace.attachSession(await seedSession(scaffold, fixture.log, 'workspace-latency-session'))
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  const errors = watchConsole(page)
  const sockets: WebSocketRoute[] = []
  let subscribed = 0
  await page.routeWebSocket('**/api/events.*', (client) => {
    const server = client.connectToServer()
    sockets.push(client, server)
    client.onMessage((message) => { server.send(message) })
    server.onMessage((message) => {
      if (typeof message === 'string' && (JSON.parse(message) as { method?: string }).method === 'session/subscribed') subscribed++
      client.send(message)
    })
  })
  const frame = () => page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => { requestAnimationFrame(() => { resolve() }) })
  }))
  const start = performance.now()
  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  const onboarding = page.locator('[class*="onboardingOverlay"]')
  if (await onboarding.count() > 0) await onboarding.getByRole('button').first().click()
  const item = page.getByRole('treeitem').filter({ hasText: fixture.title })
  await item.waitFor({ timeout: 12_000 })
  const list = performance.now() - start
  const mount = await page.evaluate(() => performance.getEntriesByName('dsh:boot:mounted')[0]?.startTime ?? 0)
  expect(mount).toBeGreaterThan(0)
  await waitForOptionalSettled(page)
  const opened = performance.now()
  await item.click()
  await page.getByText(fixture.markers.assistant(fixture.turns), { exact: false }).last().waitFor()
  await frame()
  const paint = performance.now() - opened
  const scroll = await page.locator('[data-conversation-scroll]').evaluate(async (host) => {
    const before = host.scrollTop
    const frames: number[] = []
    let previous = await new Promise<number>(resolve => requestAnimationFrame(resolve))
    for (let index = 0; index < 30; index++) {
      host.scrollTop -= 18
      const now = await new Promise<number>(resolve => requestAnimationFrame(resolve))
      frames.push(now - previous)
      previous = now
    }
    return {
      moved: before - host.scrollTop, total: frames.reduce((sum, duration) => sum + duration, 0),
      slow: frames.filter(ms => ms > 25).length,
    }
  })
  expect(scroll.moved).toBeGreaterThan(0)
  const composer = page.locator('textarea').last()
  await composer.fill('Draft kept across reconnect')
  const baseline = subscribed
  expect(baseline).toBeGreaterThan(0)
  const closed = performance.now()
  await Promise.all(sockets.splice(0).map(socket => socket.close({ code: 1012, reason: 'test connection loss' })))
  await expect.poll(() => subscribed, { interval: 20, timeout: 20_000 }).toBeGreaterThan(baseline)
  await frame()
  await expect.poll(() => composer.inputValue(), { interval: 20, timeout: 15_000 }).toBe('Draft kept across reconnect')
  const recovery = performance.now() - closed
  expect(errors.pageErrors).toEqual([])
  console.log('workspace-latency', JSON.stringify({ sample, mount, list, paint, scroll, recovery }))
})
