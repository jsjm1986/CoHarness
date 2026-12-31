/** Browser navigation through the real conversation, scoped Sidebar, and a loopback HTTP page. */
import { responsiveBrowser, responsiveBrowserName, responsiveMobileEmulation, responsiveViewports, expectViewportFit } from './responsive-browser.ts'
import { createServer, type Server } from 'node:http'
import type {} from '@deepseek-ai/dsh-workspace'
import type { WebBootGraph } from '@deepseek-ai/dsh-client-modules'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Route, WebSocketRoute } from 'playwright'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { captureStableAria, compareOrRefreshGolden, launchWebScaffold, seedSession, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { saveFailureShot } from './support.ts'
import { auditResponsiveControl } from './responsive-controls.ts'
import { captureTextContrast, expectTextContrast } from './text-contrast.ts'

const SEED = fileURLToPath(new URL('./snapshots/seeded-history/seed.jsonl', import.meta.url))

describe('web e2e: Session-owned Browser', () => {
  let scaffold: WebScaffold | undefined
  let browser: Browser | undefined
  let server: Server | undefined
  let target: string

  beforeAll(async () => {
    server = createServer((request, response) => {
      response.setHeader('content-type', 'text/html; charset=utf-8')
      response.end(request.url === '/second'
        ? '<h1>Second local page</h1>'
        : `<h1>First local page</h1><a href="/second">Continue inside frame</a><a href="${new URL('/manifest.webmanifest', scaffold!.baseUrl).href}">Application manifest</a>`)
    })
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject)
      server!.listen(0, '127.0.0.1', () => { server!.removeListener('error', reject); resolve() })
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Browser test HTTP listener did not bind')
    target = `http://127.0.0.1:${address.port}/first`
    scaffold = await launchWebScaffold({})
    const source = (await readFile(SEED, 'utf8')).replace('"text":"DONE"', `"text":${JSON.stringify(`[Local preview](${target})`)}`)
    const history = await seedSession(scaffold, source, 'sidebar-browser-history')
    const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
    await workspace.attachSession(history)
    const executablePath = process.env.DSH_TEST_BROWSER_EXECUTABLE
    browser = await responsiveBrowser.launch(executablePath === undefined ? undefined : { executablePath })
  }, 120_000)

  afterAll(async () => {
    try { await browser?.close() }
    finally {
      try { await scaffold?.close() }
      finally {
        if (server?.listening) {
          const closed = new Promise<void>((resolve, reject) => { server!.close((error) => { if (error) reject(error); else resolve() }) })
          server.closeAllConnections()
          await closed
        }
      }
    }
  })

  it.skipIf(webSnapshotMode() === 'record')('keeps the managed browser queue visible until a retry succeeds', async () => {
    if (scaffold === undefined) throw new Error('Web scaffold is unavailable')
    const page = await browser!.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } })
    const id = '11111111-1111-4111-8111-111111111111'
    const queueId = '22222222-2222-4222-8222-222222222222'
    const cancellations: unknown[] = []
    const agentQueueId = '33333333-3333-4333-8333-333333333333'
    const promotedTicket = '44444444-4444-4444-8444-444444444444'
    const promotedLeaseId = '55555555-5555-4555-8555-555555555555'
    const releases: unknown[] = []
    const retryLeaseId = '66666666-6666-4666-8666-666666666666'
    const retryQueueId = '77777777-7777-4777-8777-777777777777'
    const claim: { route?: Route } = {}
    const heldId = '88888888-8888-4888-8888-888888888888'
    const viewer: { opening?: Route; socket?: WebSocketRoute; handoff?: Route; reconnect?: Route } = {}
    let fullLease = false
    let promoteOnline = false
    let offline = false
    let ticket = agentQueueId
    try {
      await page.route('**/account/api/browser-profiles**', async (route) => {
        const path = new URL(route.request().url()).pathname
        if (path.endsWith('/lease/acquire')) {
          const reconnect = () => {
            const body: unknown = route.request().postDataJSON()
            if (typeof body !== 'object' || body === null) throw new Error('Expected a browser lease request')
            return 'leaseId' in body && Boolean(body.leaseId)
          }
          if (fullLease) {
            if (reconnect()) viewer.reconnect = route
            else viewer.opening = route
            return
          }
          if (promoteOnline && reconnect()) {
            claim.route = route
            return
          }
          await route.fulfill({ json: {
            status: 'queued', queueId: promoteOnline ? retryQueueId : queueId, requestedControl: 'human', reused: false, position: 2, aheadCount: 1, holderUsername: 'Bob',
          } })
        } else if (path.endsWith('/queue/cancel')) {
          cancellations.push(route.request().postDataJSON())
          if (promoteOnline) {
            await route.fulfill({ json: { cancelled: false, promoted: true, promotedLeaseId: retryLeaseId } })
            return
          }
          if (offline && ticket === promotedTicket) {
            await route.fulfill({ json: { cancelled: false, promoted: true, promotedLeaseId } })
            return
          }
          if (offline) offline = false
          await route.fulfill(cancellations.length === 1
            ? { status: 503, json: { message: 'Queue service unavailable' } }
            : { json: { cancelled: true, promoted: false } })
        } else if (path.endsWith('/lease/handoff')) {
          viewer.handoff = route
        } else if (path.endsWith('/lease/release')) {
          releases.push(route.request().postDataJSON())
          offline = false
          if (fullLease) {
            await route.fulfill({ status: 503, json: { message: 'Release interrupted' } })
            return
          }
          await route.fulfill(releases.length === 2
            ? { status: 503, json: { message: 'Release delayed' } }
            : { json: { releasedLeaseId: promoteOnline ? retryLeaseId : promotedLeaseId } })
        } else {
          await route.fulfill({ json: {
            items: [{ id, displayName: 'Operations', scope: 'system', engineKind: 'chromium_lite',
              allowAgentUse: fullLease,
              ...(offline && { callerAgentQueueId: ticket, callerQueuePosition: 2 }),
              siteTags: [], notes: null, activeLease: { actorUsername: 'Bob' },
              fingerprint: {
                version: 1, seed: 'test', platform: 'Linux', platformString: 'Linux x86_64', secChUaArch: 'x86',
                chromeFullVersion: '135.0.0.0', userAgent: 'Test', locale: 'en-US', timezoneId: 'UTC',
                viewport: { width: 1200, height: 800, deviceScaleFactor: 1 }, collisionKey: 'example',
                hardwareConcurrency: 4, deviceMemory: 8, webrtcPolicy: 'default',
              } }],
            engineAvailable: !offline, canCreatePersonal: false,
          } })
        }
      })
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'domcontentloaded' })
      await page.getByRole('link', { name: 'Local preview', exact: true }).click()
      await page.getByLabel('Browser identity').selectOption(id)
      const queue = page.getByTestId('managed-browser-queue')
      await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }) })
      await page.getByRole('button', { name: 'Fingerprint', exact: true }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('button', { name: 'Copy Fingerprint JSON' }).click()
      const failure = dialog.getByRole('button', { name: 'Copy failed. Retry' })
      await compareOrRefreshGolden(fileURLToPath(new URL('./snapshots/sidebar-browser/copy.expected.md', import.meta.url)),
        await failure.innerText(), webSnapshotMode())
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      const cancel = queue.getByRole('button', { name: 'Leave queue' })
      await cancel.click()
      await queue.getByRole('alert').waitFor()
      const warning = await captureStableAria(page, '[data-testid="managed-browser-queue"]', scaffold.workspaceCwd)
      await compareOrRefreshGolden(fileURLToPath(new URL('./snapshots/sidebar-browser/queue.expected.md', import.meta.url)), warning, webSnapshotMode())
      expect(await page.getByTestId('managed-browser-stage').count()).toBe(0)
      await cancel.click()
      await queue.waitFor({ state: 'detached' })
      await page.frameLocator('[data-sidebar-browser-frame]').getByRole('heading', { name: 'First local page' }).waitFor()
      expect(cancellations).toMatchObject([{ queueId }, { queueId }])
      offline = true
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'domcontentloaded' })
      await page.getByRole('link', { name: 'Local preview', exact: true }).click()
      await page.getByLabel('Browser identity').selectOption(id)
      const error = page.getByTestId('managed-browser-error')
      await error.getByRole('button', { name: 'Leave queue' }).waitFor()
      const unavailable = await captureStableAria(page, '[data-testid="managed-browser-error"]', scaffold.workspaceCwd)
      await compareOrRefreshGolden(fileURLToPath(new URL('./snapshots/sidebar-browser/offline.expected.md', import.meta.url)), unavailable, webSnapshotMode())
      expect(cancellations).toHaveLength(2)
      await error.getByRole('button', { name: 'Leave queue' }).click()
      await error.waitFor({ state: 'detached' })
      expect(cancellations).toMatchObject([{ queueId }, { queueId }, { queueId: agentQueueId }])
      ticket = promotedTicket
      offline = true
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'domcontentloaded' })
      await page.getByRole('link', { name: 'Local preview', exact: true }).click()
      await page.getByLabel('Browser identity').selectOption(id)
      await error.getByRole('button', { name: 'Leave queue' }).click()
      const release = error.getByRole('button', { name: 'Release' })
      await release.waitFor()
      expect(cancellations.at(-1)).toMatchObject({ queueId: promotedTicket })
      expect(releases).toEqual([])
      expect(await page.getByTestId('managed-browser-stage').count()).toBe(0)
      const promoted = await captureStableAria(page, '[data-testid="managed-browser-error"]', scaffold.workspaceCwd)
      await compareOrRefreshGolden(fileURLToPath(new URL('./snapshots/sidebar-browser/promoted.expected.md', import.meta.url)), promoted, webSnapshotMode())
      await release.click()
      await error.waitFor({ state: 'detached' })
      expect(releases).toMatchObject([{ leaseId: promotedLeaseId }])

      promoteOnline = true
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'domcontentloaded' })
      await page.getByRole('link', { name: 'Local preview', exact: true }).click()
      await page.getByLabel('Browser identity').selectOption(id)
      await cancel.click()
      const connecting = page.getByTestId('managed-browser-connecting')
      const pending = connecting.getByRole('button', { name: 'Release' })
      await pending.waitFor()
      await expect.poll(() => claim.route !== undefined).toBe(true)
      expect(cancellations.at(-1)).toMatchObject({ queueId: retryQueueId })
      expect(claim.route!.request().postDataJSON()).toMatchObject({ leaseId: retryLeaseId })
      expect(await page.getByTestId('managed-browser-stage').count()).toBe(0)
      const progress = [await connecting.getByRole('status').innerText(), await pending.innerText()]
      await pending.click()
      await error.getByRole('button', { name: 'Reconnect' }).waitFor()
      await claim.route!.fulfill({ status: 409, json: { message: 'Late claim' } })
      const retry = [await error.getByRole('alert').innerText(), ...await error.getByRole('button').allInnerTexts()]
      await release.click()
      await error.waitFor({ state: 'detached' })
      expect(releases.slice(1)).toMatchObject([{ leaseId: retryLeaseId }, { leaseId: retryLeaseId }])
      expect(await page.getByTestId('managed-browser-stage').count()).toBe(0)

      fullLease = true
      await page.routeWebSocket(url => url.pathname === '/api/browser-profiles/ws', (socket) => { viewer.socket = socket })
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'domcontentloaded' })
      await page.getByRole('link', { name: 'Local preview', exact: true }).click()
      await page.getByLabel('Browser identity').selectOption(id)
      const bar = page.getByTestId('managed-browser-handoff')
      const stream = bar.locator('[aria-live="polite"]')
      const disconnected = page.getByText('Browser stream disconnected', { exact: true })
      await expect.poll(() => viewer.opening !== undefined).toBe(true)
      const opening = await page.getByTestId('managed-browser-stage').getByRole('status').innerText()
      expect(await stream.innerText()).toBe('')
      expect(await disconnected.count()).toBe(0)
      await viewer.opening!.fulfill({ json: {
        status: 'acquired', lease: { id: heldId, fencing: 1, controlOwner: 'human' }, wsPath: '/api/browser-profiles/ws?ticket=viewer',
      } })
      await expect.poll(() => viewer.socket !== undefined).toBe(true)
      const beforeState = [opening, await stream.innerText(), await bar.getByRole('button', { name: 'Release' }).innerText()]
      expect(await bar.getByRole('button', { name: 'Take over' }).count()).toBe(0)
      expect(await bar.getByRole('button', { name: 'Hand back control' }).count()).toBe(0)
      viewer.socket!.send(JSON.stringify({ type: 'state', leaseId: heldId, fencing: 1, controlOwner: 'human' }))
      viewer.socket!.send(JSON.stringify({ type: 'tabs', tabs: [
        { targetId: 'target1', title: 'East', url: 'https://example.org/east', active: true },
      ] }))
      await bar.getByRole('button', { name: 'Ask agent' }).click()
      const taskDialog = page.getByRole('dialog', { name: 'Ask the agent to use this browser' })
      const instruction = taskDialog.getByLabel('Browser instructions')
      await instruction.fill('Compare')
      await taskDialog.getByRole('button', { name: 'Return control and send' }).click()
      await expect.poll(() => viewer.handoff !== undefined).toBe(true)
      const firstReturn = viewer.handoff!
      expect(firstReturn.request().postDataJSON()).toMatchObject({ leaseId: heldId, controlOwner: 'agent' })
      viewer.socket!.send(JSON.stringify({ type: 'control', controlOwner: 'agent' }))
      viewer.socket!.send(JSON.stringify({ type: 'control', controlOwner: 'human', handoffReason: 'Manual takeover' }))
      await bar.getByText('Manual takeover', { exact: false }).waitFor({ state: 'attached' })
      await firstReturn.fulfill({ json: { lease: { id: heldId, fencing: 1, controlOwner: 'agent' } } })
      const interrupted = [await taskDialog.getByRole('alert').innerText(), await instruction.inputValue()]
      await taskDialog.getByRole('button', { name: 'Cancel' }).click()
      await bar.getByRole('button', { name: 'Hand back control' }).click()
      await expect.poll(() => viewer.handoff !== firstReturn).toBe(true)
      await viewer.socket!.close({ code: 1012, reason: 'Connection lost' })
      await bar.getByRole('button', { name: 'Reconnect' }).waitFor()
      expect(await disconnected.count()).toBe(1)
      interrupted.push(await stream.innerText())
      await bar.getByRole('button', { name: 'Reconnect' }).click()
      await pending.waitFor()
      expect(await bar.count()).toBe(0)
      expect(await page.getByTestId('managed-browser-stage').count()).toBe(0)
      await expect.poll(() => viewer.reconnect !== undefined).toBe(true)
      expect(viewer.reconnect!.request().postDataJSON()).toMatchObject({ leaseId: heldId })
      const restored = [await connecting.getByRole('status').innerText(), await pending.innerText()]
      await pending.click()
      await error.getByText('Release interrupted').waitFor()
      expect(releases.at(-1)).toMatchObject({ leaseId: heldId })
      await viewer.handoff!.fulfill({ json: { lease: { id: heldId, fencing: 1, controlOwner: 'agent' } } })
      await viewer.reconnect!.fulfill({ status: 409, json: { message: 'Late claim' } })
      await error.getByRole('button', { name: 'Reconnect' }).waitFor()
      restored.push(await error.getByRole('alert').innerText(), ...await error.getByRole('button').allInnerTexts())
      await compareOrRefreshGolden(fileURLToPath(new URL('./snapshots/sidebar-browser/reconnecting.expected.md', import.meta.url)),
        [...progress, ...retry, ...beforeState, ...interrupted, ...restored].join('\n'), webSnapshotMode())
    } finally { await page.context().close() }
  })

  it('opens the first conversation link in Browser without opening a new tab', async () => {
    if (scaffold === undefined) throw new Error('Web scaffold is unavailable')
    const page = await browser!.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } })
    try {
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'domcontentloaded' })
      const row = await page.evaluate(() => {
        const graph = (window as Window & { __DSH_BOOT__?: WebBootGraph }).__DSH_BOOT__
        return graph?.entries.find(entry => entry.id === '@deepseek-ai/dsh-client-ui-sidebar-browser')
      })
      expect(row).toBeDefined()
      expect(row?.optional).not.toBe(true)
      await page.getByRole('link', { name: 'Local preview', exact: true }).click()
      await page.frameLocator('[data-sidebar-browser-frame]').getByRole('heading', { name: 'First local page' }).waitFor()
      expect(page.context().pages()).toEqual([page])
    } finally { await page.context().close() }
  })

  it.each([true, false])('keeps the application out of the browser pane with sandbox=%s', async (sandboxed) => {
    if (scaffold === undefined) throw new Error('Web scaffold is unavailable')
    const page = await browser!.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } })
    try {
      await page.goto(scaffold.authenticatedUrl)
      const shell = await page.request.get(scaffold.baseUrl)
      expect(shell.status()).toBe(200)
      expect(shell.headers()['content-security-policy']).toContain("frame-ancestors 'none'")
      await page.getByRole('link', { name: 'Local preview', exact: true }).click()
      const frame = page.frameLocator('[data-sidebar-browser-frame]')
      if (!sandboxed) await page.getByRole('button', { name: 'Disable sandbox restrictions' }).click()
      await frame.getByRole('link', { name: 'Application manifest' }).click()
      await page.getByRole('alert').filter({ hasText: 'The embedded browser cannot open the DSH application itself.' }).waitFor()
      expect(await page.locator('[data-sidebar-browser-frame]').count()).toBe(0)
    } finally { await page.context().close() }
  })

  it.each(responsiveViewports)('$name opens a message link, reports unobservable navigation, and restores sandbox after reload', async ({ name, width, height }) => {
    if (scaffold === undefined) throw new Error('Web scaffold is unavailable')
    const page = await browser!.newPage({ viewport: { width, height }, locale: 'en-US', hasTouch: true, isMobile: responsiveMobileEmulation && width < 768, reducedMotion: 'reduce' })
    try {
      const tripwire = watchConsole(page)
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      const panel = page.locator('[data-sidebar-right-panel]')
      await page.getByRole('button', { name: 'Open right sidebar', exact: true }).tap()
      await page.locator('[data-sidebar-right-guide-entry="browser"]').tap()
      await panel.getByText('Enter an HTTP(S) address to start browsing', { exact: true }).waitFor()
      await expectViewportFit(page, panel, [panel.getByRole('textbox', { name: 'Enter an HTTP(S) address' }),
        panel.getByRole('button', { name: 'Go', exact: true })])
      await panel.getByRole('button', { name: 'Close', exact: true }).tap()
      await expect.poll(() => panel.getAttribute('aria-hidden')).toBe('true')
      await page.getByRole('link', { name: 'Local preview', exact: true }).tap()
      const iframe = panel.locator('[data-sidebar-browser-frame]')
      const frame = page.frameLocator('[data-sidebar-browser-frame]')
      await frame.getByRole('heading', { name: 'First local page' }).waitFor()
      expect(await iframe.getAttribute('sandbox')).toContain('allow-scripts')
      expect(await iframe.getAttribute('referrerpolicy')).toBe('no-referrer')
      await panel.getByRole('textbox', { name: 'Enter an HTTP(S) address' }).focus()
      await expectViewportFit(page, panel, [panel.getByRole('textbox', { name: 'Enter an HTTP(S) address' }), panel.getByRole('button', { name: 'Go', exact: true }), panel.getByRole('button', { name: 'Reload', exact: true })])
      for (const label of ['Back', 'Forward', 'Reload', 'Go', 'Open in system browser', 'Disable sandbox restrictions']) {
        const control = panel.getByRole('button', { name: label, exact: true })
        const box = await control.boundingBox()
        expect(box?.width).toBeGreaterThanOrEqual(44)
        expect(box?.height).toBeGreaterThanOrEqual(44)
      }
      expect(await panel.getByRole('textbox', { name: 'Enter an HTTP(S) address' })
        .evaluate(element => Number.parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16)
      expect(await panel.getByText('Localhost and loopback addresses refer to your machine, not the Gateway or SSH host.', { exact: true }).count()).toBe(1)
      expect(await page.locator('[data-slot-error]').count()).toBe(0)
      const addressField = panel.getByRole('textbox', { name: 'Enter an HTTP(S) address' })
      await addressField.fill(target.replace('/first', '/second'))
      await panel.getByRole('button', { name: 'Go', exact: true }).tap()
      await frame.getByRole('heading', { name: 'Second local page' }).waitFor()
      await panel.getByRole('button', { name: 'Back', exact: true }).tap()
      await frame.getByRole('heading', { name: 'First local page' }).waitFor()
      await panel.getByRole('button', { name: 'Forward', exact: true }).tap()
      await frame.getByRole('heading', { name: 'Second local page' }).waitFor()
      await panel.getByRole('button', { name: 'Back', exact: true }).tap()
      await frame.getByRole('heading', { name: 'First local page' }).waitFor()
      const [external] = await Promise.all([
        page.context().waitForEvent('page'),
        panel.getByRole('button', { name: 'Open in system browser', exact: true }).tap(),
      ])
      await external.getByRole('heading', { name: 'First local page' }).waitFor()
      expect(external.url()).toBe(target)
      await external.close()
      await panel.getByRole('button', { name: 'Collapse right sidebar', exact: true }).tap()
      await page.getByRole('button', { name: 'Open right sidebar', exact: true }).tap()
      await frame.getByRole('heading', { name: 'First local page' }).waitFor()
      await expect.poll(async () => {
        const bounds = await iframe.boundingBox()
        return bounds !== null && bounds.x >= -1 && bounds.x + bounds.width <= width + 1
      }).toBe(true)
      await auditResponsiveControl(page, iframe, 'browser-readable-frame', 'center')
      const firstHeading = frame.getByRole('heading', { name: 'First local page' })
      const headingBox = await firstHeading.boundingBox()
      const frameBox = await iframe.boundingBox()
      expect(headingBox).not.toBeNull()
      expect(frameBox).not.toBeNull()
      expect(headingBox!.y).toBeGreaterThanOrEqual(frameBox!.y)
      expect(headingBox!.y + headingBox!.height).toBeLessThanOrEqual(frameBox!.y + frameBox!.height)
      await frame.getByRole('link', { name: 'Continue inside frame' }).tap()
      await frame.getByRole('heading', { name: 'Second local page' }).waitFor()
      await panel.getByText('URL changed', { exact: true }).waitFor()
      expect(await panel.getByRole('button', { name: 'Back', exact: true }).isEnabled()).toBe(false)
      expect(await panel.getByRole('button', { name: 'Open in system browser', exact: true }).isEnabled()).toBe(false)
      await panel.getByRole('button', { name: 'Reload', exact: true }).click()
      await frame.getByRole('heading', { name: 'First local page' }).waitFor()
      await panel.getByRole('textbox', { name: 'Enter an HTTP(S) address' }).fill(scaffold.baseUrl)
      await panel.getByRole('button', { name: 'Go', exact: true }).click()
      const rejectedAddress = panel.getByRole('alert')
      await rejectedAddress.waitFor()
      expect(await iframe.getAttribute('src')).toBe(target)
      const rejectionContrast = await captureTextContrast(page, [
        { label: 'address-refusal', text: rejectedAddress },
      ], `browser-address-refused-${name}`)
      await panel.getByRole('button', { name: 'Disable sandbox restrictions', exact: true }).click()
      await expect.poll(() => iframe.getAttribute('sandbox')).toBeNull()
      await frame.getByRole('heading', { name: 'First local page' }).waitFor()
      const sandboxWarning = panel.getByRole('status').filter({ hasText: 'Sandbox restrictions are disabled;' })
      await sandboxWarning.waitFor()
      const sandboxContrast = await captureTextContrast(page, [
        { label: 'sandbox-warning', text: sandboxWarning },
      ], `browser-sandbox-disabled-${name}`)
      const failedUrl = target.replace('/first', '/unavailable')
      await page.route(failedUrl, route => route.abort('connectionfailed'), { times: 1 })
      await addressField.fill(failedUrl)
      const [failedRequest] = await Promise.all([
        page.waitForEvent('requestfailed', request => request.url() === failedUrl),
        panel.getByRole('button', { name: 'Go', exact: true }).click(),
      ])
      expect(failedRequest.failure()).not.toBeNull()
      expect(await addressField.inputValue()).toBe(failedUrl)
      expect(await iframe.getAttribute('src')).toBe(failedUrl)
      const reload = panel.getByRole('button', { name: 'Reload', exact: true })
      await expectViewportFit(page, panel, [addressField, reload])
      await auditResponsiveControl(page, iframe, 'browser-network-failed-frame', 'center')
      const failedScreenshots = process.env.DSH_MOBILE_SCREENSHOTS
      if (failedScreenshots !== undefined) {
        await mkdir(failedScreenshots, { recursive: true })
        await page.screenshot({ path: join(failedScreenshots, `browser-network-failed-${responsiveBrowserName}-${name}.png`), animations: 'disabled' })
      }
      // Centering the failed iframe scrolls the toolbar offscreen on short displays. Reveal and
      // hit-test Reload before clicking so Chrome routes the pointer to the toolbar after scrolling.
      await auditResponsiveControl(page, reload, 'browser-network-reload', 'center')
      const [reloaded] = await Promise.all([
        page.waitForResponse(response => response.url() === failedUrl && response.request().isNavigationRequest()),
        reload.click(),
      ])
      expect(reloaded.ok()).toBe(true)
      await frame.getByRole('heading', { name: 'First local page' }).waitFor()
      await addressField.fill(target)
      await panel.getByRole('button', { name: 'Go', exact: true }).click()
      await frame.getByRole('heading', { name: 'First local page' }).waitFor()
      await page.reload({ waitUntil: 'load' })
      // A restored checkpoint is offered, never auto-loaded: the page surfaces
      // the last location and the user restores it explicitly.
      await panel.getByText('Previously opened', { exact: true }).waitFor()
      await panel.getByText(target, { exact: true }).waitFor()
      await panel.getByRole('button', { name: 'Restore page', exact: true }).click()
      await page.frameLocator('[data-sidebar-browser-frame]').getByRole('heading', { name: 'First local page' }).waitFor()
      expect(await iframe.getAttribute('sandbox')).toContain('allow-scripts')
      expect(await panel.getByRole('button', { name: 'Disable sandbox restrictions', exact: true }).count()).toBe(1)
      expect(await panel.count()).toBe(1)
      expect(tripwire.pageErrors).toEqual([])
      await auditResponsiveControl(page, iframe, 'browser-restored-readable-frame', 'center')
      const screenshots = process.env.DSH_MOBILE_SCREENSHOTS
      if (screenshots !== undefined) {
        await mkdir(screenshots, { recursive: true })
        await page.screenshot({ path: join(screenshots, `browser-${responsiveBrowserName}-${name}.png`), animations: 'disabled' })
      }
      expectTextContrast(rejectionContrast)
      expectTextContrast(sandboxContrast)
    } catch (error) {
      await saveFailureShot(page, `browser-${responsiveBrowserName}-${name}`)
      throw error
    } finally { await page.close() }
  }, 60_000)
})
