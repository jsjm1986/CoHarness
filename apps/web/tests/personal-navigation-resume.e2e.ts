/** Restore one personal selection and refresh only directory sections visible in the document. */
import { completionBarrier, selectComputerConversation } from './support.ts'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { computerBrowser } from './computer-browser.ts'
import { launchPersonalComputersFixture, personalTargets } from './personal-computers-fixture.ts'
import { clientSessionKey, type ClientRuntimeTarget } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { compareOrRefreshGolden, webSnapshotMode } from './scaffold.ts'

it('reloads two authenticated computer tabs without reading the other computer\'s raw conversation', async () => {
  const sessionIds = ['office-only-history', 'compute-only-history'] as const
  const fixture = await launchPersonalComputersFixture({ sessionIds })
  for (const [index, world] of fixture.worlds.entries()) {
    const runtimeId = personalTargets[index]!.runtimeId
    world.ctx.on('webserver/index-inject', (rows) => {
      rows.push({ kind: 'global', name: '__DSH_DOCUMENT_IDENTITY__', value: {
        version: 1, principalId: 7, runtimeTarget: { kind: 'personal', runtimeId },
      } })
    })
  }
  const browser = await computerBrowser()
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 } })
  const pages = [await context.newPage(), await context.newPage()]
  const reads: { tab: number; sessionId: string; runtimeId: string | null }[] = []
  const evidence: string[] = []
  try {
    for (const [index, page] of pages.entries()) {
      const target = personalTargets[index]!
      const key = clientSessionKey(target as ClientRuntimeTarget, sessionIds[index]! as SessionId)
      page.on('request', (request) => {
        const url = new URL(request.url())
        if (request.method() !== 'POST' || !/\/api\/(?:prepare\/v1\/)?session\.history$/u.test(url.pathname)) return
        const body = request.postDataJSON() as { payload: { sessionId: string } }
        reads.push({ tab: index, sessionId: body.payload.sessionId, runtimeId: url.searchParams.get('dshRuntime') })
      })
      const url = new URL(fixture.url)
      url.searchParams.set('dshRuntime', target.runtimeId)
      await page.goto(url.href, { waitUntil: 'domcontentloaded' })
      const group = page.getByRole('region', { name: target.nodeName, exact: true })
      await selectComputerConversation(group, target.nodeName,
        index === 0 ? 'Office work' : 'Compute work', index === 0 ? 'Office conversation' : 'Compute conversation')
      await page.locator('[data-conversation-intent]').waitFor({ state: 'hidden' })
      const editor = page.locator(`[data-conversation-session="${key}"] textarea:enabled`)
      await editor.waitFor()
      const saved = page.waitForResponse(response => response.request().method() === 'PUT'
        && new URL(response.url()).pathname.startsWith('/account/api/drafts/') && response.status() === 200)
      await editor.fill(index === 0 ? 'Office tab draft' : 'Compute tab draft')
      await saved
    }
    reads.length = 0
    for (const [index, page] of pages.entries()) {
      const target = personalTargets[index]!
      const key = clientSessionKey(target as ClientRuntimeTarget, sessionIds[index]! as SessionId)
      await page.reload({ waitUntil: 'networkidle' })
      await page.locator('[data-conversation-intent]').waitFor({ state: 'hidden' })
      const editor = page.locator(`[data-conversation-session="${key}"] textarea:enabled`)
      await editor.waitFor()
      const draft = await editor.inputValue()
      expect(draft).toBe(index === 0 ? 'Office tab draft' : 'Compute tab draft')
      const owned = reads.filter(row => row.tab === index)
      expect(owned.length).toBeGreaterThan(0)
      expect(owned.every(row => row.runtimeId === target.runtimeId && row.sessionId === sessionIds[index])).toBe(true)
      evidence.push(`${target.nodeName}: ${sessionIds[index]}; ${draft}; history requests remain on this computer`)
    }
    await compareOrRefreshGolden(fileURLToPath(new URL('./expected/personal-computers/tab-selection.expected.md', import.meta.url)),
      evidence.join('\n'), webSnapshotMode())
  } finally { await context.close(); await browser.close(); await fixture.close() }
}, 120_000)

it('keeps typed input in the same conversation while its authenticated connection renews', async () => {
  const fixture = await launchPersonalComputersFixture()
  const target = personalTargets[0]!
  fixture.worlds[0]!.ctx.on('webserver/index-inject', (rows) => {
    rows.push({ kind: 'global', name: '__DSH_DOCUMENT_IDENTITY__', value: {
      version: 1, principalId: 7, runtimeTarget: { kind: 'personal', runtimeId: target.runtimeId },
    } })
  })
  const browser = await computerBrowser()
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 } })
  const renewal = completionBarrier()
  const resume = completionBarrier()
  try {
    const url = new URL(fixture.url)
    url.searchParams.set('dshRuntime', target.runtimeId)
    await page.goto(url.href, { waitUntil: 'domcontentloaded' })
    const computer = page.getByRole('region', { name: target.nodeName, exact: true })
    await selectComputerConversation(computer, target.nodeName, 'Office work', 'Office conversation')
    await page.locator('[data-conversation-intent]').waitFor({ state: 'hidden' })
    const input = page.locator('[data-composer-seat] textarea:visible')
    const saved = page.waitForResponse(response => response.request().method() === 'PUT' && response.ok()
      && new URL(response.url()).pathname.startsWith('/account/api/drafts/'))
    await input.fill('A draft for this conversation')
    await saved
    await page.route(url => url.pathname === '/account/api/context', async (route) => {
      renewal.resolve()
      await resume.promise
      await route.continue()
    })
    fixture.renewEventStreams(target.runtimeId)
    await renewal.promise
    const during = await input.inputValue()
    expect(during).toBe('A draft for this conversation')
    const confirmed = page.waitForResponse(response => new URL(response.url()).pathname === '/account/api/context' && response.ok())
    resume.resolve()
    await (await confirmed).finished()
    const after = await input.inputValue()
    expect(after).toBe(during)
    expect(fixture.receipts.filter(row => row.path === '/api/admit/v1/session.prompt')).toHaveLength(0)
    await compareOrRefreshGolden(fileURLToPath(new URL('./expected/personal-computers/draft-renewal.expected.md', import.meta.url)),
      `During verification: ${during}\nAfter verification: ${after}\nSubmitted messages: 0`, webSnapshotMode())
  } finally {
    resume.resolve()
    await page.close()
    await browser.close()
    await fixture.close()
  }
}, 120_000)

it('restores the offline computer after reload and transfers input only to its original conversation', async () => {
  const fixture = await launchPersonalComputersFixture()
  const browser = await computerBrowser()
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 } })
  const [bootstrap, remote] = personalTargets
  const saved = clientSessionKey(remote as ClientRuntimeTarget, 'same-personal-session' as SessionId)
  const pointer = `dsh.personal.current.v1.account:7.runtime:${bootstrap!.runtimeId}`
  let unavailable = false
  const reads: string[] = []
  const consoleEvidence: string[] = []
  page.on('console', (message) => { if (message.type() === 'error' || message.type() === 'warning') consoleEvidence.push(`${message.type()}: ${message.text()}`) })
  page.on('pageerror', (error) => { consoleEvidence.push(`pageerror: ${error.message}`) })
  try {
    await page.route('**/api/prepare/v1/session.history*', async (route) => {
      const target = new URL(route.request().url()).searchParams.get('dshRuntime')!
      reads.push(target)
      if (unavailable && target === remote!.runtimeId) await route.fulfill({ status: 503, body: 'Offline' })
      else await route.continue()
    })
    await page.goto(fixture.url, { waitUntil: 'networkidle' })
    const group = page.getByRole('region', { name: 'Compute computer', exact: true })
    // A visible editor can precede the destination's workspace refresh. Reload and
    // teardown must let that POST finish, including when the browser still reports networkidle.
    const switchAndRefresh = async (select: () => Promise<unknown>): Promise<void> => {
      const [response] = await Promise.all([page.waitForResponse((item) => {
        const url = new URL(item.url())
        return item.request().method() === 'POST' && url.pathname === '/api/workspace.list'
          && url.searchParams.get('dshRuntime') === remote!.runtimeId
      }), select()])
      expect(response.ok()).toBe(true)
      expect(await response.finished()).toBeNull()
    }
    await switchAndRefresh(() => selectComputerConversation(group, 'Compute computer', 'Compute work', 'Compute conversation'))
    const stored = () => page.evaluate(key => sessionStorage.getItem(key), pointer)
    const exact = JSON.stringify({ sessionId: saved, nodeId: remote!.nodeId })
    await expect.poll(stored).toBe(exact)
    unavailable = true
    reads.length = 0
    consoleEvidence.length = 0
    await page.reload({ waitUntil: 'networkidle' })
    const editor = page.locator('[data-conversation-intent]')
    try {
      await editor.getByRole('button', { name: 'Retry' }).waitFor({ timeout: 30_000 })
    } catch (error) {
      const intentCount = await page.locator('[data-conversation-intent]').count()
      const intentFacts = await page.locator('[data-conversation-intent]').evaluateAll(nodes => nodes.map(node => ({
        failure: node.getAttribute('data-intent-failure'), runtime: node.getAttribute('data-intent-runtime'),
        phase: node.querySelector('[data-intent-phase]')?.getAttribute('data-intent-phase') ?? null,
      })))
      const bodyText = (await page.locator('body').innerText()).slice(0, 600)
      console.error(`[offline-restore evidence] reads=${JSON.stringify(reads)} intents=${intentCount} facts=${JSON.stringify(intentFacts)}`)
      console.error(`[offline-restore evidence] console=${JSON.stringify(consoleEvidence.slice(0, 12))}`)
      console.error(`[offline-restore evidence] body=${JSON.stringify(bodyText)}`)
      throw error
    }
    expect(await editor.getAttribute('data-intent-runtime')).toBe(remote!.runtimeId)
    await editor.locator('textarea').fill('Keep this input on the Compute computer')
    await editor.locator('textarea').press('Enter')
    const unsent = await editor.locator('textarea').inputValue()
    expect(unsent).toBe('Keep this input on the Compute computer\n')
    expect(fixture.receipts.some(row => row.path === '/api/admit/v1/session.prompt')).toBe(false)
    expect(await stored()).toBe(exact)
    unavailable = false
    await switchAndRefresh(() => page.evaluate(() => window.dispatchEvent(new Event('online'))))
    await editor.waitFor({ state: 'hidden' })
    await expect.poll(() => page.locator('textarea:enabled').last().inputValue()).toBe(unsent)
    expect(reads).toEqual([remote!.runtimeId, remote!.runtimeId])
  } finally { await page.close(); await browser.close(); await fixture.close() }
}, 90_000)

it('refreshes only visible expanded computer sections on page focus without starting a Runtime', async () => {
  const fixture = await launchPersonalComputersFixture()
  const browser = await computerBrowser()
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 680 } })
  const consoleEvidence: string[] = []
  const accountApi: string[] = []
  page.on('console', (message) => { if (message.type() === 'error' || message.type() === 'warning') consoleEvidence.push(`${message.type()}: ${message.text()}`) })
  page.on('pageerror', (error) => { consoleEvidence.push(`pageerror: ${error.message}`) })
  page.on('requestfinished', (request) => {
    const url = new URL(request.url())
    if (url.pathname.startsWith('/account/api/')) accountApi.push(`${url.pathname}${url.search}`)
  })
  try {
    await page.goto(fixture.url, { waitUntil: 'networkidle' })
    await page.getByRole('button', { name: 'All computers (20)' }).click()
    const activeRuntime = new URL(fixture.url).searchParams.get('dshRuntime')
    for (const target of personalTargets) {
      const group = page.getByRole('region', { name: target.nodeName, exact: true })
      const button = group.getByRole('button', { name: target.nodeName, exact: true })
      // The active computer expands on restore. A queued click could close it again.
      if (target.runtimeId !== activeRuntime && await button.getAttribute('aria-expanded') !== 'true') await button.click()
      await expect.poll(() => button.getAttribute('aria-expanded')).toBe('true')
      await expect.poll(() => fixture.passive.get(target.runtimeId) ?? 0).toBeGreaterThan(0)
    }
    const top = page.getByRole('region', { name: 'Office computer', exact: true }).getByRole('button', { name: 'Office computer', exact: true })
    await top.focus()
    await top.scrollIntoViewIfNeeded()
    await page.waitForFunction(() => {
      const first = document.querySelector('section[aria-label="Office computer"]')
      const last = document.querySelector('section[aria-label="Computer 20"]')
      if (!first?.parentElement || !last) return false
      const bounds = first.parentElement.getBoundingClientRect()
      return first.getBoundingClientRect().bottom > bounds.top && last.getBoundingClientRect().top >= bounds.bottom
    })
    await page.waitForLoadState('networkidle')
    expect(await top.getAttribute('aria-expanded')).toBe('true')
    const before = new Map(fixture.passive)
    const grants = page.waitForResponse(r => new URL(r.url()).pathname === '/account/api/runtimes')
    const visibleRows = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname === '/account/api/workbench/rows' && url.searchParams.get('dshRuntime') === personalTargets[0]!.runtimeId
    })
    const requestsBeforeFocus = accountApi.length
    consoleEvidence.length = 0
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    try {
      const [authority, rows] = await Promise.all([grants, visibleRows])
      expect([authority.ok(), rows.ok()]).toEqual([true, true])
      await Promise.all([authority.finished(), rows.finished()])
    } catch (error) {
      const afterFocus = accountApi.slice(requestsBeforeFocus)
      const visible = await page.evaluate(() => {
        const names: string[] = []
        for (const section of document.querySelectorAll('section[aria-label]')) {
          const rect = section.getBoundingClientRect()
          if (rect.bottom > 0 && rect.top < document.documentElement.clientHeight) names.push(section.getAttribute('aria-label') ?? '')
        }
        return names
      }).catch(() => ['<evaluate failed>'])
      const deltas = personalTargets.map(target => `${target.nodeName}:${(fixture.passive.get(target.runtimeId) ?? 0) - (before.get(target.runtimeId) ?? 0)}`)
      console.error(`[focus-refresh evidence] afterFocus=${JSON.stringify(afterFocus.slice(0, 30))}`)
      console.error(`[focus-refresh evidence] rowsDeltas=${JSON.stringify(deltas)} geometricallyVisible=${JSON.stringify(visible)}`)
      console.error(`[focus-refresh evidence] console=${JSON.stringify(consoleEvidence.slice(0, 12))}`)
      throw error
    }
    expect(fixture.passive.get(personalTargets[0]!.runtimeId)).toBe(before.get(personalTargets[0]!.runtimeId)! + 1)
    await page.waitForLoadState('networkidle')
    const counts = personalTargets.map(target => (fixture.passive.get(target.runtimeId) ?? 0) - (before.get(target.runtimeId) ?? 0))
    const file = process.env['DSH_BROWSER_FOCUS_RECEIPT']
    const result = { computers: counts.length, requests: counts.reduce((n, count) => n + count, 0),
      targetCount: counts.filter(count => count > 0).length, perComputer: counts,
      preparations: [...fixture.preparations.values()].reduce((n, x) => n + x, 0) }
    if (file) await writeFile(file, JSON.stringify(result) + '\n', { mode: 0o600 })
    expect(result.preparations).toBe(0)
    expect(counts[19]).toBe(0)
    expect(Math.max(...counts)).toBe(1)
    expect(result.requests).toBeLessThan(20)
  } finally { await page.close(); await browser.close(); await fixture.close() }
}, 120_000)
