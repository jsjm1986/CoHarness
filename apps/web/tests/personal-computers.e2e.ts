/** Unified personal navigation through real independent Hosts and their shipped client plugins. @module */
import { responsiveBrowser } from './responsive-browser.ts'
import { auditWorkflowState, compareWorkflowGolden, workflowTouchOptions } from './workflow-responsive-state.ts'
import type { Page } from 'playwright'
import { fileURLToPath } from 'node:url'
import { mkdir } from 'node:fs/promises'

import { expect, it, onTestFailed } from 'vitest'
import { launchPersonalComputersFixture, personalTargets } from './personal-computers-fixture.ts'
import { acknowledgeReloadConnectionLoss, captureStableAria, watchConsole, webSnapshotMode } from './scaffold.ts'
import { completionBarrier, saveFailureShot } from './support.ts'

async function revealSidebar(page: Page): Promise<void> {
  const drawer = page.locator('[data-viewport] > [class*="drawer"]')
  if (page.viewportSize()!.width < 768 && await drawer.getAttribute('data-open') !== 'true') {
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click()
    await expect.poll(() => drawer.getAttribute('data-open')).toBe('true')
  }
}

it('publishes a fast computer search before a slow peer and keeps computer and conversation matches together', async () => {
  const fixture = await launchPersonalComputersFixture()
  const browser = await responsiveBrowser.launch(process.env['DSH_TEST_BROWSER_EXECUTABLE'] ? { executablePath: process.env['DSH_TEST_BROWSER_EXECUTABLE'] } : {})
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, locale: 'en-US', ...workflowTouchOptions })
  const release = completionBarrier()
  let waiting = false
  onTestFailed(() => saveFailureShot(page, 'personal-computers-search'))
  try {
    await page.goto(fixture.url, { waitUntil: 'networkidle' })
    for (const owner of ['Office', 'Compute']) {
      const computer = page.getByRole('region', { name: `${owner} computer`, exact: true })
      const heading = computer.getByRole('button', { name: `${owner} computer`, exact: true })
      await heading.evaluate((button) => {
        if (button instanceof HTMLButtonElement && button.getAttribute('aria-expanded') === 'false') button.click()
      })
      await expect.poll(() => heading.getAttribute('aria-expanded')).toBe('true')
      const row = computer.locator('[data-row-key^="session:"]').first()
      const workspace = computer.getByText(`${owner} work`, { exact: true })
      await expect.poll(async () => await row.isVisible() || await workspace.isVisible()).toBe(true)
      if (!await row.isVisible()) await workspace.click()
      await row.click()
      await page.locator('[data-conversation-intent]').waitFor({ state: 'hidden' })
    }
    await page.locator('textarea:enabled').last().fill('The active Compute draft stays intact')
    await page.route('**/api/session.search?**', async (route) => {
      if (new URL(route.request().url()).searchParams.get('dshRuntime') !== personalTargets[1]!.runtimeId) return route.continue()
      const response = await route.fetch()
      waiting = true
      await release.promise
      await route.fulfill({ response })
    })
    const search = page.getByPlaceholder('Search computers, workspaces or conversations…')
    await page.getByRole('button', { name: 'Search sessions', exact: true }).click()
    await search.fill('read tool')
    await expect.poll(() => waiting, { timeout: 10_000 }).toBe(true)
    const results = page.getByRole('tree', { name: 'Search results', exact: true })
    await results.getByText('Office conversation', { exact: true }).waitFor()
    await page.getByText('Still searching: Compute computer', { exact: true }).waitFor()
    expect(waiting).toBe(true)
    expect(await results.getByText('Compute conversation', { exact: true }).count()).toBe(0)
    await compareWorkflowGolden(fileURLToPath(new URL('./expected/personal-computers/search-independent.expected.md', import.meta.url)),
      await captureStableAria(page, '[role="tree"][aria-label="Search results"]', fixture.worlds[0]!.workspaceCwd), webSnapshotMode())
    await auditWorkflowState(page, 'workspace-and-computers', 'cross-computer-partial-search', results, [search], () => revealSidebar(page))
    release.resolve()
    await results.getByText('Compute conversation', { exact: true }).waitFor()
    await page.getByText('Still searching: Compute computer', { exact: true }).waitFor({ state: 'hidden' })
    await search.fill('Office')
    await page.getByRole('button', { name: 'Office computer', exact: true }).waitFor()
    await results.getByText('Office conversation', { exact: true }).waitFor()
    await auditWorkflowState(page, 'workspace-and-computers', 'cross-computer-complete-search', results, [search], () => revealSidebar(page))
    expect(await page.locator('textarea:enabled').last().inputValue()).toBe('The active Compute draft stays intact')
    for (const target of personalTargets.slice(2)) expect(fixture.calls.get(target.runtimeId) ?? 0).toBe(0)
    expect(fixture.preparations.size).toBe(0)
    await mkdir(fileURLToPath(new URL('../../../.artifacts/multi-computer-validation/', import.meta.url)), { recursive: true })
    await page.screenshot({ path: fileURLToPath(new URL('../../../.artifacts/multi-computer-validation/search-desktop.jpg', import.meta.url)), type: 'jpeg', quality: 85, animations: 'disabled' })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click()
    await page.getByRole('button', { name: 'Search sessions', exact: true }).click()
    await search.fill('Office')
    await results.getByText('Office conversation', { exact: true }).waitFor()
    const choice = page.getByRole('button', { name: 'Office computer', exact: true })
    await expect.poll(async () => (await choice.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: fileURLToPath(new URL('../../../.artifacts/multi-computer-validation/search-mobile.jpg', import.meta.url)), type: 'jpeg', quality: 85, animations: 'disabled' })
  } catch (error) {
    await saveFailureShot(page, 'personal-computers-search')
    console.error((await page.locator('body').innerText()).slice(0, 5000))
    throw error
  } finally { release.resolve(); await browser.close(); await fixture.close() }
}, 90_000)

it('retains a pending New Session and its origin draft across transport renewal', async () => {
  const fixture = await launchPersonalComputersFixture()
  const browser = await responsiveBrowser.launch(process.env['DSH_TEST_BROWSER_EXECUTABLE'] ? { executablePath: process.env['DSH_TEST_BROWSER_EXECUTABLE'] } : {})
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, locale: 'en-US', ...workflowTouchOptions })
  const warnings = watchConsole(page)
  const held = Promise.withResolvers<undefined>(), release = Promise.withResolvers<undefined>()
  const delivered = Promise.withResolvers<undefined>()
  onTestFailed(() => saveFailureShot(page, 'personal-computers-renewal'))
  try {
    await page.goto(fixture.url, { waitUntil: 'networkidle' })
    const office = page.getByRole('region', { name: 'Office computer', exact: true })
    const heading = office.getByRole('button', { name: 'Office computer', exact: true })
    const firstRow = office.locator('[data-row-key^="session:"]').first()
    const workspaceRow = office.getByText('Office work', { exact: true })
    await expect.poll(async () => {
      // The collapsed default tracks the active computer and remounts drop
      // explicit expansion, so re-arm the click inside the poll.
      if (await heading.getAttribute('aria-expanded') !== 'true') await heading.click()
      return (await firstRow.isVisible()) || (await workspaceRow.isVisible())
    }, { timeout: 60_000 }).toBe(true)
    if (!await firstRow.isVisible()) await workspaceRow.click()
    await firstRow.click()
    const input = page.locator('textarea').first()
    await page.locator('[data-conversation-intent]').waitFor({ state: 'hidden' })
    await input.fill('Keep the original draft across transport renewal')
    await page.route(/\/api\/prepare\/v1\/session\.create(?:\?.*)?$/, async (route) => {
      const response = await route.fetch()
      held.resolve(undefined)
      await release.promise
      await route.fulfill({ response })
      delivered.resolve(undefined)
    })
    await office.getByRole('button', { name: /New session in /i }).click()
    await held.promise
    const editor = page.locator('[data-conversation-intent] textarea')
    expect(await editor.isEditable()).toBe(true)
    expect(await editor.inputValue()).toBe('')
    await editor.press('Enter')
    expect(fixture.receipts.filter(item => item.path === '/api/admit/v1/session.prompt')).toEqual([])
    await editor.fill('Text on the intended new conversation')
    const warningStart = warnings.warnings.length
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/account/api/context')
    fixture.renewEventStreams(personalTargets[0]!.runtimeId)
    await (await refreshed).finished()
    expect(await editor.isEditable()).toBe(true)
    expect(await editor.inputValue()).toBe('Text on the intended new conversation')
    await compareWorkflowGolden(fileURLToPath(new URL('./expected/personal-computers/renewal-preparing.expected.md', import.meta.url)),
      await captureStableAria(page, '[data-conversation-intent]', fixture.worlds[0]!.workspaceCwd), webSnapshotMode())
    await auditWorkflowState(page, 'workspace-and-computers', 'pending-new-session-renewed-draft', page.locator('[data-conversation-intent]'), [editor])
    release.resolve(undefined)
    await delivered.promise
    await page.locator('textarea[placeholder="Describe what you want to build"]').waitFor()
    await expect.poll(() => page.locator('textarea').first().inputValue()).toBe('Text on the intended new conversation')
    expect(await page.evaluate(() => Object.entries(sessionStorage).some(([key, value]) =>
      key.startsWith('dsh.conversation.chat.') && typeof value === 'string' && value.includes('Keep the original draft across transport renewal')))).toBe(false)
    await office.getByText('Office conversation', { exact: true }).click()
    await expect.poll(() => page.locator('textarea').first().inputValue(), { timeout: 10_000 }).toBe('Keep the original draft across transport renewal')
    acknowledgeReloadConnectionLoss(warnings, warningStart)
    expect(warnings.pageErrors).toEqual([])
  } finally {
    release.resolve(undefined)
    await page.close()
    await browser.close()
    await fixture.close()
  }
}, 120_000)

it('reads project names only from the chosen computer in the authorized space picker', async () => {
  const fixture = await launchPersonalComputersFixture({ projectMetadata: true })
  const browser = await responsiveBrowser.launch(process.env['DSH_TEST_BROWSER_EXECUTABLE'] ? { executablePath: process.env['DSH_TEST_BROWSER_EXECUTABLE'] } : {})
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, locale: 'en-US', ...workflowTouchOptions })
  try {
    let hasNextPage = false
    await page.route('**/account/api/runtimes', async (route) => {
      if (!hasNextPage) return route.continue()
      const response = await route.fetch()
      const directory = await response.json() as { items: unknown[]; nextCursor: string | null }
      await route.fulfill({ response, json: { ...directory, nextCursor: 'next-page' } })
    })
    await page.goto(fixture.url, { waitUntil: 'networkidle' })
    await page.getByRole('button', { name: 'Switch personal or project scope', exact: true }).click()
    const selector = page.getByRole('dialog', { name: 'Switch personal or project scope', exact: true })
    const choose = selector.getByRole('combobox', { name: 'Load project names' })
    await choose.waitFor()
    expect(fixture.projectReads).toEqual([])
    expect(await selector.getByText('unverified control-plane name', { exact: true }).count()).toBe(0)
    await choose.selectOption(personalTargets[1]!.nodeId)
    await selector.getByText('Compute project', { exact: true }).waitFor()
    expect(fixture.projectReads).toEqual([[18]])
    await compareWorkflowGolden(fileURLToPath(new URL('./expected/personal-computers/owner-projects.expected.md', import.meta.url)),
      await captureStableAria(page, '[role="dialog"][aria-label="Switch personal or project scope"]', fixture.worlds[0]!.workspaceCwd), webSnapshotMode())
    await auditWorkflowState(page, 'workspace-and-computers', 'computer-owned-project-picker', selector, [choose])
    expect(await selector.getByText('Office project', { exact: true }).count()).toBe(0)
    expect(fixture.preparations.size).toBe(0)
    expect(fixture.calls.get(personalTargets[1]!.runtimeId) ?? 0).toBe(0)
    const more = selector.getByRole('button', { name: 'Load more spaces', exact: true })
    expect(await more.count()).toBe(0)
    hasNextPage = true
    fixture.renewEventStreams(personalTargets[0]!.runtimeId)
    await more.waitFor()
    expect(await more.ariaSnapshot()).toMatchInlineSnapshot('"- button \"Load more spaces\""')
  } finally { await browser.close(); await fixture.close() }
}, 60_000)

it('opens an authorized create tail inline and falls back on the same Session when an older node omits the page', async () => {
  const fixture = await launchPersonalComputersFixture()
  const browser = await responsiveBrowser.launch(process.env['DSH_TEST_BROWSER_EXECUTABLE'] ? { executablePath: process.env['DSH_TEST_BROWSER_EXECUTABLE'] } : {})
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, locale: 'en-US', ...workflowTouchOptions })
  const creates: string[] = [], reads: string[] = [], unguardedReads: string[] = []
  let omit = false
  try {
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname
      if (request.method() !== 'POST' || !['/api/session.history', '/api/prepare/v1/session.history'].includes(path)) return
      const { payload } = request.postDataJSON() as { payload: { sessionId: string } }
      ;(path === '/api/session.history' ? unguardedReads : reads).push(payload.sessionId)
    })
    await page.route('**/api/prepare/v1/session.create?**', async (route) => {
      const response = await route.fetch()
      const body = await response.json() as { result: { value: { sessionId: string; initialHistory?: { records: unknown[] } } } }
      expect(body.result.value.initialHistory?.records).toBeInstanceOf(Array)
      creates.push(body.result.value.sessionId)
      if (omit) delete body.result.value.initialHistory
      await route.fulfill({ response, json: body })
    })
    await page.goto(fixture.url, { waitUntil: 'networkidle' })
    const computer = page.getByRole('region', { name: 'Compute computer', exact: true })
    await computer.getByRole('button', { name: 'Compute computer', exact: true }).click()
    for (const fallback of [false, true]) {
      omit = fallback
      const received = page.waitForResponse(r => new URL(r.url()).pathname === '/api/prepare/v1/session.create')
      await computer.getByRole('button', { name: 'New conversation', exact: true }).click()
      await received
      await page.locator('[data-conversation-intent]').waitFor({ state: 'hidden' })
      await page.locator('textarea:enabled').last().fill(fallback ? 'Fallback draft' : 'Inline draft')
      const id = creates.at(-1)
      expect(reads.filter(value => value === id)).toHaveLength(fallback ? 1 : 0)
      expect(unguardedReads.filter(value => value === id)).toHaveLength(0)
      expect(creates).toHaveLength(fallback ? 2 : 1)
      await auditWorkflowState(page, 'workspace-and-computers', fallback ? 'created-session-fallback' : 'created-session-inline', page.locator('[data-conversation-region="composer"]'), [page.locator('textarea:enabled').last()])
    }
    expect(new Set(creates).size).toBe(2)
  } finally { await browser.close(); await fixture.close() }
}, 120_000)

it('keeps the computer group free of timing labels after a successful session list read', async () => {
  const fixture = await launchPersonalComputersFixture()
  const browser = await responsiveBrowser.launch(process.env['DSH_TEST_BROWSER_EXECUTABLE'] ? { executablePath: process.env['DSH_TEST_BROWSER_EXECUTABLE'] } : {})
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' })
  try {
    await page.goto(fixture.url, { waitUntil: 'networkidle' })
    const compute = page.getByRole('region', { name: 'Compute computer', exact: true })
    const heading = compute.getByRole('button', { name: 'Compute computer', exact: true })
    await heading.click()
    const conversation = compute.getByText('Compute conversation', { exact: true })
    if (!(await conversation.isVisible())) await compute.getByText('Compute work', { exact: true }).click()
    const [response] = await Promise.all([
      page.waitForResponse((response) => {
        const url = new URL(response.url())
        return url.pathname === '/api/session.list' && url.searchParams.get('dshRuntime') === personalTargets[1]!.runtimeId
      }),
      conversation.click(),
    ])
    expect(await response.json()).toMatchObject({ result: { ok: true } })
    const row = compute.getByRole('treeitem', { name: /^Compute conversation\b/u })
    await expect.poll(() => row.getAttribute('aria-selected')).toBe('true')
    const expanded = await captureStableAria(page, 'section[aria-label="Compute computer"]', fixture.worlds[1]!.workspaceCwd)
    expect(expanded).not.toContain('Session list read')
    await heading.click()
    await expect.poll(() => heading.getAttribute('aria-expanded')).toBe('false')
    expect(await compute.getByText(/^Session list read /u).count()).toBe(0)
  } finally { try { await browser.close() } finally { await fixture.close() } }
}, 120_000)

it('confirms an ambiguous send on the original personal Runtime without resubmitting the turn', async () => {
  const file = fileURLToPath(new URL('./snapshots/lifecycle-chrome/session.jsonl', import.meta.url))
  const fixture = await launchPersonalComputersFixture({ remoteReplay: { file, children: [] } })
  const browser = await responsiveBrowser.launch(process.env['DSH_TEST_BROWSER_EXECUTABLE'] ? { executablePath: process.env['DSH_TEST_BROWSER_EXECUTABLE'] } : {})
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, locale: 'en-US', ...workflowTouchOptions })
  const target = personalTargets[1]!.runtimeId
  const sends: { sessionId: string; requestId: string }[] = []
  try {
    await page.route('**/api/admit/v1/session.prompt?**', async (route) => {
      const original = route.request().postDataJSON() as { payload: { sessionId: string; requestId: string } }
      const response = await route.fetch()
      const body = await response.json() as { rpcId: string; result: unknown }
      expect(body.result).toEqual({ ok: true, value: { accepted: true } })
      const { sessionId, requestId } = original.payload
      sends.push({ sessionId, requestId })
      await route.fulfill({ response, json: { ...body, result: { ok: false, error: {
        code: 'prompt-durability-unavailable', message: 'Unconfirmed test receipt', details: { sessionId },
      } } } })
    })
    await page.goto(fixture.url, { waitUntil: 'networkidle' })
    const computer = page.getByRole('region', { name: 'Compute computer', exact: true })
    await computer.getByRole('button', { name: 'Compute computer', exact: true }).click()
    await computer.getByRole('button', { name: 'New conversation', exact: true }).click()
    await page.locator('[data-conversation-intent]').waitFor({ state: 'hidden' })
    const editor = page.locator('textarea:enabled').last()
    await editor.fill('Recover this durable message')
    const resumeFrames = await page.evaluateHandle(() => {
      const request = window.requestAnimationFrame, cancel = window.cancelAnimationFrame
      const pending = new Map<number, FrameRequestCallback>()
      let next = -1
      window.requestAnimationFrame = (fn) => { pending.set(--next, fn); return next }
      window.cancelAnimationFrame = (id) => { if (!pending.delete(id)) cancel.call(window, id) }
      return () => {
        window.requestAnimationFrame = request
        window.cancelAnimationFrame = cancel
        for (const callback of pending.values()) request.call(window, callback)
      }
    })
    const status = await (async () => {
      try {
        const [response] = await Promise.all([
          page.waitForResponse(row => new URL(row.url()).pathname === '/api/admit/v1/session.status'),
          page.keyboard.press('Enter'),
        ])
        return response
      } finally { await resumeFrames.evaluate((resume) =>{  resume() }); await resumeFrames.dispose() }
    })()
    expect(new URL(status.url()).searchParams.get('dshRuntime')).toBe(target)
    expect(status.headers()['x-dsh-runtime-id']).toBe(target)
    expect(status.request().headers()['x-dsh-expected-principal-id']).toBe('7')
    expect(sends).toHaveLength(1)
    expect((status.request().postDataJSON() as { payload: unknown }).payload).toEqual({ ...sends[0], confirmInput: true })
    expect((await status.json() as { result: unknown }).result).toEqual({ ok: true,
      value: { state: 'accepted', inputProof: expect.stringMatching(/^[0-9a-f]{64}$/u) as object } })
    await expect.poll(() => editor.inputValue()).toBe('')
    expect(fixture.receipts.filter(row => row.path === '/api/admit/v1/session.prompt').map(row => row.runtimeId)).toEqual([target])
    await auditWorkflowState(page, 'workspace-and-computers', 'ambiguous-send-confirmed', page.locator('[data-conversation-region="composer"]'), [editor])
  } finally { await browser.close(); await fixture.close() }
}, 120_000)

it('browses twenty cold computers and keeps personal conversations, drafts and tabs independent', async () => {
  const fixture = await launchPersonalComputersFixture()
  await mkdir(fileURLToPath(new URL('../../../.artifacts/multi-computer-validation/', import.meta.url)), { recursive: true })
  const browser = await responsiveBrowser.launch(process.env['DSH_TEST_BROWSER_EXECUTABLE'] ? { executablePath: process.env['DSH_TEST_BROWSER_EXECUTABLE'] } : {})
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US', ...workflowTouchOptions, colorScheme: 'dark' })
  const page = await context.newPage(), warnings = watchConsole(page)
  const releaseHistory = completionBarrier()
  onTestFailed(() => saveFailureShot(page, 'personal-computers'))
  try {
    await page.goto(fixture.url, { waitUntil: 'networkidle' })
    const office = page.getByRole('region', { name: 'Office computer', exact: true })
    const compute = page.getByRole('region', { name: 'Compute computer', exact: true })
    await office.waitFor()
    const composer = () => page.locator('textarea:enabled').last()
    const openOffice = async (owner: typeof page): Promise<void> => {
      const section = owner.getByRole('region', { name: 'Office computer', exact: true })
      const heading = section.getByRole('button', { name: 'Office computer', exact: true })
      const firstRow = section.locator('[data-row-key^="session:"]').first()
      const workspaceRow = section.getByText('Office work', { exact: true })
      await expect.poll(async () => {
        if (await heading.getAttribute('aria-expanded') !== 'true') await heading.click()
        return (await firstRow.isVisible()) || (await workspaceRow.isVisible())
      }, { timeout: 60_000 }).toBe(true)
      if (!await firstRow.isVisible()) await workspaceRow.click()
      await section.locator('[data-row-key^="session:"]').first().click()
      await owner.locator('[data-conversation-intent]').waitFor({ state: 'hidden' })
    }
    await openOffice(page)
    await composer().fill('Office draft stays on Office')
    const other = await context.newPage()
    await other.goto(fixture.url, { waitUntil: 'networkidle' })
    await openOffice(other)
    await other.locator('textarea:enabled').last().fill('Independent tab draft')
    expect(fixture.calls.get(personalTargets[1]!.runtimeId) ?? 0).toBe(0)
    await compute.getByRole('button', { name: 'Compute computer', exact: true }).click()
    await compute.getByText('Compute work', { exact: true }).waitFor()
    expect(fixture.calls.get(personalTargets[1]!.runtimeId) ?? 0).toBe(0)
    expect(fixture.preparations.get(personalTargets[1]!.runtimeId) ?? 0).toBe(0)
    // The server can finish before the tab receives its history. Switch away in that interval.
    await page.route(/\/api\/prepare\/v1\/session\.history(?:\?.*)?$/, async (route) => {
      const response = await route.fetch()
      await releaseHistory.promise
      await route.fulfill({ response })
    }, { times: 1 })
    await compute.getByText('Compute work', { exact: true }).click()
    await compute.locator('[data-row-key^="session:"]').first().click()
    await expect.poll(() => composer().inputValue()).toBe('')
    expect(fixture.calls.get(personalTargets[1]!.runtimeId)).toBeGreaterThan(0)
    await expect.poll(() => fixture.receipts.filter(row => row.runtimeId === personalTargets[1]!.runtimeId && row.path === '/api/prepare/v1/session.history' && row.status === 200).length).toBe(1)
    expect(fixture.preparations.get(personalTargets[1]!.runtimeId) ?? 0).toBe(0)
    const pending = page.locator('[data-conversation-intent]')
    await pending.locator('textarea').fill('Compute draft stays on Compute')
    expect(await other.locator('textarea:enabled').last().inputValue()).toBe('Independent tab draft')
    await office.getByText('Office conversation', { exact: true }).click()
    await expect.poll(() => composer().inputValue()).toBe('Office draft stays on Office')
    const resume = page.getByRole('button', { name: 'Resume draft · Compute conversation · Compute computer', exact: true })
    await resume.waitFor()
    await compareWorkflowGolden(fileURLToPath(new URL('./expected/personal-computers/interrupted-draft.expected.md', import.meta.url)),
      await resume.ariaSnapshot(), webSnapshotMode())
    releaseHistory.resolve()
    await compute.locator('[data-row-key^="session:"]').first().click()
    await pending.waitFor({ state: 'hidden' })
    await expect.poll(() => composer().inputValue()).toBe('Compute draft stays on Compute')
    expect(await resume.count()).toBe(0)
    expect(new URL(page.url()).searchParams.get('dshRuntime')).toBe(personalTargets[0]!.runtimeId)
    const saved = await page.evaluate(() => sessionStorage.getItem('dsh.personal.current.v1.account:7.runtime:10000000-0000-4000-8000-000000000001'))
    expect(saved).toContain(personalTargets[1]!.runtimeId)
    await compareWorkflowGolden(fileURLToPath(new URL('./expected/personal-computers/groups.expected.md', import.meta.url)),
      await captureStableAria(page, 'section[aria-label="Compute computer"]', fixture.worlds[1]!.workspaceCwd), webSnapshotMode())
    await auditWorkflowState(page, 'workspace-and-computers', 'twenty-computers-directory', page.locator('[data-sidebar-root]'), [], () => revealSidebar(page))
    await auditWorkflowState(page, 'workspace-and-computers', 'multi-runtime-independent-draft', page.locator('[data-conversation-region="composer"]'), [composer()], async () => {
      const close = page.getByRole('button', { name: 'Close sidebar', exact: true })
      if (await close.isVisible()) await close.click()
      expect(await composer().inputValue()).toBe('Compute draft stays on Compute')
    })
    const warningStart = warnings.warnings.length
    // Recovery needs the Compute receipt and both acknowledged pointers in this
    // tab's storage before navigation; polling only the composer value leaves a
    // real gap where reload can precede the write-through.
    await expect.poll(() => fixture.draftReceipts.some(row => row.node === 1 && row.method === 'PUT' && row.status === 200 && row.hasText === true), { timeout: 10_000 }).toBe(true)
    await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith('.node-draft.v1')).length), { timeout: 10_000 }).toBe(2)
    const beforeReload = await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.endsWith('.node-draft.v1')).length)
    await page.reload({ waitUntil: 'networkidle' })
    acknowledgeReloadConnectionLoss(warnings, warningStart)
    try { await expect.poll(() => composer().inputValue(), { timeout: 10_000 }).toBe('Compute draft stays on Compute') }
    catch (error) {
      const afterReload = await page.evaluate(() => ({ pointers: Object.keys(sessionStorage).filter(key => key.endsWith('.node-draft.v1')).length,
        preparing: Boolean(document.querySelector('[data-conversation-intent]')) }))
      console.error('Acknowledged draft recovery', { beforeReload, afterReload, receipts: fixture.draftReceipts })
      throw error
    }
    expect(await other.locator('textarea:enabled').last().inputValue()).toBe('Independent tab draft')
    const desktopShot = fileURLToPath(new URL('../../../.artifacts/multi-computer-validation/personal-desktop.jpg', import.meta.url))
    await page.screenshot({ path: desktopShot, type: 'jpeg', quality: 85, animations: 'disabled' })
    await page.emulateMedia({ colorScheme: 'light' })
    await expect.poll(() => page.evaluate(() => document.documentElement.style.colorScheme)).toBe('light')
    await page.screenshot({ path: fileURLToPath(new URL('../../../.artifacts/multi-computer-validation/personal-light.jpg', import.meta.url)),
      type: 'jpeg', quality: 85, animations: 'disabled' })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.getByRole('button', { name: 'Switch personal or project scope', exact: true }).click()
    const spaces = page.getByRole('dialog', { name: 'Switch personal or project scope', exact: true })
    expect(await spaces.getByRole('button', { name: /^Personal/ }).count()).toBe(1)
    expect(await spaces.getByText('Office computer', { exact: true }).count()).toBe(0)
    expect(await spaces.getByText('Compute computer', { exact: true }).count()).toBe(0)
    await spaces.getByRole('button', { name: 'Close', exact: true }).click()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click()
    const mobileComputer = page.getByRole('region', { name: 'Compute computer', exact: true })
      .getByRole('button', { name: 'Compute computer', exact: true })
    await expect.poll(async () => (await page.locator('[data-sidebar-root]').boundingBox())?.x).toBeGreaterThanOrEqual(-0.5)
    await expect.poll(async () => (await mobileComputer.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: fileURLToPath(new URL('../../../.artifacts/multi-computer-validation/personal-mobile.jpg', import.meta.url)),
      type: 'jpeg', quality: 85, animations: 'disabled' })
    expect(warnings.pageErrors).toEqual([])
    expect(warnings.warnings).toEqual([])
  } catch (error) {
    await saveFailureShot(page, 'personal-computers')
    console.error((await page.locator('body').innerText()).slice(0, 6000))
    console.error('Isolated target receipts', fixture.receipts.slice(-20))
    throw error
  } finally {
    releaseHistory.resolve()
    const results = [await context.close().then(() => ({ status: 'fulfilled' as const }), (reason: unknown) => ({ status: 'rejected' as const, reason })),
      await browser.close().then(() => ({ status: 'fulfilled' as const }), (reason: unknown) => ({ status: 'rejected' as const, reason }))]
    await fixture.close()
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
    if (failures.length) throw new AggregateError(failures, 'Personal computer browser cleanup failed')
  }
}, 120_000)
