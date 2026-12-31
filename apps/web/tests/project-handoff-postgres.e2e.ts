/** Real PostgreSQL receipts read in Chromium by two writers, a read-only member and the original Session owner. */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { BrowserContext, Page } from 'playwright'
import { projectHandoffBrowserFixture } from '../../../gateway/tests/project-handoff-browser-fixture.ts'
import { computerBrowser } from './computer-browser.ts'
import { compareOrRefreshGolden, webSnapshotMode } from './expected.ts'

const ci = Boolean(process.env.CI || process.env.GITHUB_ACTIONS)
const database = ci ? process.env.DSH_WEB_HANDOFF_DATABASE_URL : process.env.HGW_TEST_DATABASE_URL
const directory = join(import.meta.dirname, 'expected/project-handoff')

it.skipIf(!ci && !database)('keeps two writers, a read-only member and a manually stopped workbench on one project decision', async ({ onTestFinished }) => {
  if (!database) throw new Error('Project handoff requires the Web runner’s private PostgreSQL database')
  const f = await projectHandoffBrowserFixture(database)
  onTestFinished(f.close)
  const browser = await computerBrowser()
  const contexts: BrowserContext[] = []
  const faults: string[] = []
  const account = async (user: typeof f.writer): Promise<Page> => {
    const context = await browser.newContext({ locale: 'en-US', viewport: { width: 390, height: 844 } })
    contexts.push(context)
    const login = await context.request.post(f.origin + '/login', { form: { username: user.username, password: f.password },
      headers: { origin: f.origin }, maxRedirects: 0 })
    expect(login.status()).toBe(302)
    await context.addCookies([{ url: f.origin, name: 'hgw_lang', value: 'en' }])
    const page = await context.newPage()
    page.on('pageerror', (error) => { faults.push(error.message) })
    await page.goto(f.origin + '/?' + f.selectors.toString())
    const handoff = page.getByRole('link', { name: 'View project progress and decisions' })
    const href = new URL((await handoff.getAttribute('href'))!, f.origin)
    const expected = new URLSearchParams(f.selectors)
    expected.set('dshPrincipal', String(user.id))
    expect([...href.searchParams.entries()].sort()).toEqual([...expected.entries()].sort())
    await handoff.click()
    await page.getByText(f.question, { exact: true }).waitFor()
    expect(await page.getByText(f.summary, { exact: true }).isVisible()).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    return page
  }
  try {
    const [first, second, read] = await Promise.all([account(f.writer), account(f.other), account(f.observer)])
    const switched = await read.request.get(first.url())
    expect(switched.status()).toBe(409)
    expect(await switched.text()).not.toContain(f.question)
    const previous = await read.context().newPage()
    const declined = await previous.goto(first.url())
    expect(declined?.status()).toBe(409)
    expect(declined?.headers()['x-dsh-principal-id']).toBe(String(f.observer.id))
    await previous.getByRole('heading', { name: 'The signed-in account has changed' }).waitFor()
    expect(await previous.getByText(f.question).count()).toBe(0)
    const hidden = new URL(read.url())
    hidden.searchParams.set('sessionId', 'private-release')
    hidden.searchParams.set('decisionId', 'private-review')
    hidden.searchParams.set('callId', 'private-call')
    const absent = await previous.goto(hidden.href)
    expect(absent?.headers()['cache-control']).toContain('no-store')
    expect(await absent?.text()).not.toContain('Private owner discussion')
    await previous.getByText('This decision is unavailable. Refresh to check again.').waitFor()
    const unsigned = new URL(hidden)
    unsigned.searchParams.delete('dshPrincipal')
    expect((await previous.request.get(unsigned.href)).status()).toBe(400)
    hidden.searchParams.append('callId', 'duplicate')
    expect((await previous.request.get(hidden.href)).status()).toBe(400)
    const cached = await account(f.observer)
    await cached.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })) })
    expect(await cached.getByText(f.question, { exact: true }).count()).toBe(0)
    expect(await cached.getByText(f.summary, { exact: true }).count()).toBe(0)
    const replacement = await cached.request.post(f.origin + '/login', { form: { username: f.writer.username, password: f.password },
      headers: { origin: f.origin }, maxRedirects: 0 })
    expect(replacement.status()).toBe(302)
    const reauthorized = cached.waitForResponse(response => response.request().isNavigationRequest() && response.url() === cached.url())
    await cached.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })) })
    expect((await reauthorized).status()).toBe(409)
    await cached.getByRole('heading', { name: 'The signed-in account has changed' }).waitFor()
    expect(await cached.getByText(f.question, { exact: true }).count()).toBe(0)
    for (const page of [first, second, read]) expect(await page.getByText('Private owner discussion').count()).toBe(0)
    expect(await read.getByText('Read only', { exact: true }).isVisible()).toBe(true)
    expect(await read.getByRole('button', { name: 'Submit answer' }).count()).toBe(0)
    await compareOrRefreshGolden(join(directory, 'offline-open.expected.md'), await first.locator('main').ariaSnapshot(), webSnapshotMode())
    const evidence = process.env.DSH_WEB_ARTIFACT_DIR
    if (evidence) {
      await mkdir(evidence, { recursive: true })
      await first.screenshot({ path: join(evidence, 'handoff-mobile.png'), fullPage: true })
    }
    await first.getByRole('radio', { name: 'Thursday 09:00 UTC', exact: true }).check()
    await second.getByRole('radio', { name: 'Friday 14:00 UTC', exact: true }).check()
    const post = (page: Page) => page.waitForResponse(res => res.request().method() === 'POST' && new URL(res.url()).pathname.endsWith('/answer'))
    const answers = Promise.all([post(first), post(second)])
    await Promise.all([first, second].map(page => page.getByRole('button', { name: 'Submit answer' }).click()))
    const results = await answers
    expect(results.map(result => result.status()).sort()).toEqual([200, 409])
    const firstWon = results[0].ok(), winner = firstWon ? first : second, loser = firstWon ? second : first
    const winnerAccount = firstWon ? f.writer : f.other, winnerId = winnerAccount.id
    const value = firstWon ? 'Thursday 09:00 UTC' : 'Friday 14:00 UTC'
    await loser.getByText('This decision has changed. Review its current state before submitting again.').waitFor()
    await read.getByRole('button', { name: 'Refresh' }).click()
    await read.getByText('Receipt · Version 2 · ' + winnerAccount.displayName).waitFor()
    expect(await read.getByText(value, { exact: true }).isVisible()).toBe(true)
    if (evidence) {
      await read.setViewportSize({ width: 1280, height: 900 })
      await read.screenshot({ path: join(evidence, 'handoff-read-only-receipt.png'), fullPage: true })
    }
    expect(await loser.getByRole('button', { name: 'Withdraw answer' }).count()).toBe(0)
    await winner.getByRole('button', { name: 'Withdraw answer' }).click()
    await winner.getByRole('radio', { name: 'Friday 14:00 UTC', exact: true }).check()
    const operationIds: string[] = []
    await winner.route('**/account/api/project-decisions/*/answer?*', async (route) => {
      const body = route.request().postDataJSON() as { operationId: string }
      operationIds.push(body.operationId)
      if (operationIds.length === 1) {
        const response = await route.fetch()
        expect(response.status()).toBe(200)
        await route.abort('failed')
      } else await route.continue()
    })
    await winner.getByRole('button', { name: 'Submit answer' }).click()
    await winner.getByRole('button', { name: 'Check submission' }).click()
    await winner.getByText('Receipt · Version 4 · ' + winnerAccount.displayName).waitFor()
    expect(operationIds).toEqual([expect.any(String), operationIds[0]])
    expect(await f.witness()).toEqual({ version: 4, state: 'received', answers: [{ id: 'window', selected: ['Friday 14:00 UTC'] }] })
    await f.restrictWriter(winnerId)
    const manager = await account(f.owner)
    const decision = manager.locator('[data-decision]').filter({ hasText: f.question })
    await decision.getByText('Invalidate answer', { exact: true }).first().click()
    await decision.getByRole('textbox', { name: 'Reason for invalidation' }).fill('The release owner changed.')
    await decision.getByRole('button', { name: 'Invalidate answer' }).click()
    await decision.getByRole('button', { name: 'Submit answer' }).waitFor()
    expect(await f.witness()).toEqual({ version: 5, state: 'open', answers: null })
    expect((await f.readSession())?.events.filter(event => event.type === 'user/message')).toHaveLength(0)
    expect(f.starts()).toBe(0)
    expect(faults).toEqual([])
  } finally {
    try { await Promise.all(contexts.map(context => context.close())) }
    finally { await browser.close() }
  }
}, 60_000)
