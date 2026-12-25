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
  let subscribed = 0, closedAt = 0, connectedAt = 0, subscribedAt = 0
  await page.routeWebSocket('**/api/events.*', (client) => {
    if (closedAt > 0 && !connectedAt) connectedAt = performance.now()
    const server = client.connectToServer()
    sockets.push(client, server)
    client.onMessage((message) => { server.send(message) })
    server.onMessage((message) => {
      if (typeof message === 'string' && (JSON.parse(message) as { method?: string }).method === 'session/subscribed') {
        subscribed++
        if (connectedAt > 0 && !subscribedAt) subscribedAt = performance.now()
      }
      client.send(message)
    })
  })
  const frame = () => page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => { requestAnimationFrame(() => { resolve() }) })
  }))
  // The driver polls on a backoff. Measure the first visible frame in the page as well as that end-to-end wait.
  const last = fixture.markers.assistant(fixture.turns)
  await page.addInitScript(({ title, last }) => {
    const observeRow = () => {
      const row = Array.from(document.querySelectorAll('[role="treeitem"]')).find(el => el.textContent?.includes(title))
      const size = row?.getBoundingClientRect()
      if (!row || !size?.width || !size.height || getComputedStyle(row).visibility !== 'visible') {
        requestAnimationFrame(observeRow)
        return
      }
      performance.mark('workspace:row')
      document.addEventListener('click', (event) => {
        if (!(event.target instanceof Element) || !event.target.closest('[role="treeitem"]')?.textContent?.includes(title)) return
        performance.mark('workspace:open')
        const observeTurn = () => {
          const chat = document.querySelector('[data-conversation-scroll]')
          if (!chat?.textContent?.includes(last)) {
            requestAnimationFrame(observeTurn)
            return
          }
          // Let Chromium render the resolved turn before measuring the next frame.
          requestAnimationFrame(() => { performance.measure('workspace:paint', 'workspace:open') })
        }
        requestAnimationFrame(observeTurn)
      }, { capture: true })
    }
    requestAnimationFrame(observeRow)
  }, { title: fixture.title, last })
  const start = performance.now()
  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  const onboarding = page.locator('[class*="onboardingOverlay"]')
  if (await onboarding.count() > 0) await onboarding.getByRole('button').first().click()
  const item = page.getByRole('treeitem').filter({ hasText: fixture.title })
  await item.waitFor({ timeout: 12_000 })
  const list = performance.now() - start
  await page.waitForFunction(() => performance.getEntriesByName('workspace:row').length > 0)
  const [mount, visible] = await page.evaluate(() => [
    performance.getEntriesByName('dsh:boot:mounted')[0]?.startTime ?? 0,
    performance.getEntriesByName('workspace:row')[0]?.startTime ?? 0,
  ] as const)
  expect(visible).toBeGreaterThan(0)
  expect(mount).toBeGreaterThan(0)
  await waitForOptionalSettled(page)
  const opened = performance.now()
  await item.click()
  await page.getByText(last, { exact: false }).last().waitFor()
  await frame()
  const paint = performance.now() - opened
  await page.waitForFunction(() => performance.getEntriesByName('workspace:paint').length > 0)
  const turn = await page.evaluate(() => performance.getEntriesByName('workspace:paint')[0]?.duration ?? 0)
  expect(turn).toBeGreaterThan(0)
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
  closedAt = performance.now()
  await Promise.all(sockets.splice(0).map(socket => socket.close({ code: 1012, reason: 'test connection loss' })))
  await expect.poll(() => subscribed, { interval: 20, timeout: 20_000 }).toBeGreaterThan(baseline)
  await frame()
  await expect.poll(() => composer.inputValue(), { interval: 20, timeout: 15_000 }).toBe('Draft kept across reconnect')
  const recovery = performance.now() - closedAt
  expect(connectedAt).toBeGreaterThan(closedAt)
  expect(subscribedAt).toBeGreaterThanOrEqual(connectedAt)
  const retry = connectedAt - closedAt
  const subscribe = subscribedAt - connectedAt
  const afterRetry = recovery - retry
  expect(errors.pageErrors).toEqual([])
  console.log('workspace-latency', JSON.stringify({ sample, mount, visible, list, turn, paint, scroll, retry, subscribe, afterRetry, recovery }))
})
