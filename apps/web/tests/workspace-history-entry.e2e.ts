/**
 * Workspace entry semantics through the shipped Web composition: an existing
 * Workspace opens its latest historical Session, while the explicit New Session
 * control always mints a fresh Session+Agent and leaves the Workspace's blank
 * member parked for reconnection. Keyless replay; no model turn.
 */
import { responsiveBrowser, responsiveMobileEmulation } from './responsive-browser.ts'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, BrowserContext, Page } from 'playwright'

import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden, launchWebScaffold, seedBlankSession,
  seedSession, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { saveFailureShot } from './support.ts'

const SEED = fileURLToPath(new URL('./snapshots/seeded-history/seed.jsonl', import.meta.url))
const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/workspace-history-entry', import.meta.url))
const GEOMETRY_DIR = fileURLToPath(new URL('./expected/workspace-history-entry/', import.meta.url))
const DESKTOP_EXPECTED = join(SNAPSHOT_DIR, 'desktop.expected.md')
const COMPACT_EXPECTED = join(SNAPSHOT_DIR, 'compact.expected.md')
const PREPARING_EXPECTED = join(SNAPSHOT_DIR, 'preparing.expected.md')
const MODE = webSnapshotMode()
const HISTORY_ID = 'workspace-history-entry-history'
const SECOND_HISTORY_ID = 'workspace-history-entry-second'
const BLANK_ID = 'workspace-history-entry-blank'

/**
 * Observe conversation geometry from the expansion commit through four frames.
 * @param page - private browser page with a collapsed auxiliary panel.
 * @returns ordered content-column widths, including the commit's first layout.
 */
async function expandWithWidthSamples(page: Page): Promise<number[]> {
  const probe = await page.locator('[data-viewport][data-details-collapsed]').first().evaluateHandle((element) => {
    const column = element.querySelector('[class*="centerCol"]')
    if (column === null) throw new Error('Conversation column is absent')
    const widths: number[] = []
    let started = false
    let complete = false
    let frame: number | undefined
    const sample = (): void => {
      widths.push(column.getBoundingClientRect().width)
      if (widths.length === 5) { frame = undefined; complete = true }
      else frame = requestAnimationFrame(sample)
    }
    const observer = new MutationObserver(() => {
      if (started || element.hasAttribute('data-details-collapsed')) return
      started = true
      observer.disconnect()
      sample()
    })
    observer.observe(element, { attributes: true, attributeFilter: ['style', 'data-details-collapsed'] })
    return {
      complete: () => complete,
      widths: () => widths,
      stop: () => { observer.disconnect(); if (frame !== undefined) cancelAnimationFrame(frame) },
    }
  })
  try {
    await page.getByRole('button', { name: 'Open right sidebar', exact: true }).click()
    await expect.poll(() => probe.evaluate(value => value.complete())).toBe(true)
    return await probe.evaluate(value => value.widths())
  } finally {
    try { await probe.evaluate((value) => { value.stop() }) } finally { await probe.dispose() }
  }
}

describe('web e2e: Workspace history-first entry', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let compactContext: BrowserContext | undefined

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    const seed = await readFile(SEED, 'utf8')
    const secondHistory = await seedSession(scaffold, seed, SECOND_HISTORY_ID)
    const history = await seedSession(scaffold, seed, HISTORY_ID)
    const blank = await seedBlankSession(scaffold, BLANK_ID, scaffold.workspaceCwd)
    const workspace = await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)
    await workspace.attachSession(secondHistory)
    await workspace.attachSession(history)
    await workspace.attachSession(blank)
    browser = await responsiveBrowser.launch()
  }, 120_000)

  afterAll(async () => {
    await compactContext?.close()
    await browser?.close()
    await scaffold?.close()
  })

  async function openPage(viewport: { width: number; height: number }, compact = false): Promise<{
    page: Page
    tripwire: ReturnType<typeof watchConsole>
  }> {
    const page = await browser.newPage({
      viewport,
      locale: 'en-US',
      ...(compact ? { hasTouch: true, isMobile: responsiveMobileEmulation } : {}),
    })
    const tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await page.getByText('DONE', { exact: true }).waitFor({ timeout: 30_000 })
    await page.getByRole('button', { name: 'Select model, current DeepSeek-V4-Flash', exact: true }).waitFor()
    return { page, tripwire }
  }

  it('desktop opens the existing history and exposes an explicit blank-session action', async () => {
    const opened = await openPage({ width: 1280, height: 800 })
    const { page } = opened
    onTestFailed(() => saveFailureShot(page, 'web-e2e-workspace-history-entry-desktop'))
    expect(await page.locator('[data-phase]').getByText('COHARNESS', { exact: true }).count()).toBe(0)
    const snapshot = await captureStableAria(page, '[data-conversation-scroll]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(DESKTOP_EXPECTED, snapshot, MODE)

    // The Workspace row keeps its creation affordance visible even while the
    // historical Session is active; no hover-only discovery is required.
    const workspaceNew = page.getByRole('button', { name: /New session in /i }).first()
    await workspaceNew.waitFor({ timeout: 15_000 })
    const durableCount = async () => (await scaffold.ctx.sessionPersistence.listHeaders()).length
    const beforeCreate = await durableCount()
    await workspaceNew.click()
    await page.locator('[data-phase]').getByText('COHARNESS', { exact: true }).waitFor({ timeout: 15_000 })
    await page.locator('textarea[placeholder="Describe what you want to build"]').waitFor({ timeout: 15_000 })
    expect((await scaffold.ctx.sessionPersistence.listHeaders()).filter(session =>
      session.id === SessionId(BLANK_ID) || session.id === SessionId(HISTORY_ID)).length).toBe(2)
    // A bare New Session always mints a fresh Session+Agent: the workspace's
    // blank member stays parked for reconnection flows, and a repeated
    // gesture mints another Session rather than reopening either.
    expect(await durableCount()).toBe(beforeCreate + 1)
    await workspaceNew.click()
    await expect.poll(durableCount, { timeout: 15_000 }).toBe(beforeCreate + 2)
    expect(opened.tripwire.pageErrors).toEqual([])
    await page.close()
  }, 60_000)

  it('a delayed New Session response cannot replace a later history selection or its draft', async () => {
    const { page, tripwire } = await openPage({ width: 1280, height: 800 })
    onTestFailed(() => saveFailureShot(page, 'web-e2e-workspace-history-entry-navigation-race'))
    const requestStarted = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const responseDelivered = Promise.withResolvers<undefined>()
    await page.route(/\/api\/session\.create(?:\?.*)?$/, async (route) => {
      requestStarted.resolve(undefined)
      await release.promise
      try {
        const response = await route.fetch()
        await route.fulfill({ response })
        responseDelivered.resolve(undefined)
      } catch (error) { responseDelivered.reject(error) }
    })
    try {
      const input = page.locator('textarea').first()
      await input.fill('Keep this history draft after delayed navigation')
      await page.getByRole('button', { name: /New session in /i }).first().click()
      await requestStarted.promise
      await expect.poll(() => input.isDisabled()).toBe(true)
      expect(await input.getAttribute('placeholder')).toBe('Opening the new conversation…')
      expect(await input.inputValue()).toBe('Keep this history draft after delayed navigation')
      const pendingSnapshot = await captureStableAria(page, '[data-phase]', scaffold.workspaceCwd)
      await compareOrRefreshGolden(PREPARING_EXPECTED, pendingSnapshot, MODE)
      await page.locator('[role="treeitem"][aria-selected="true"]').click()
      await expect.poll(() => input.isDisabled()).toBe(false)
      const finished = page.waitForEvent('requestfinished', request => new URL(request.url()).pathname === '/api/session.create')
      release.resolve(undefined)
      await responseDelivered.promise
      await finished
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => { requestAnimationFrame(() => { resolve() }) })
      }))
      expect(await input.inputValue()).toBe('Keep this history draft after delayed navigation')
      expect(await page.getByText('DONE', { exact: true }).count()).toBe(1)
      expect(await page.locator('[data-phase]').getByText('COHARNESS', { exact: true }).count()).toBe(0)
      await input.fill('')
      const snapshot = await captureStableAria(page, '[data-conversation-scroll]', scaffold.workspaceCwd)
      await compareOrRefreshGolden(DESKTOP_EXPECTED, snapshot, 'replay')
      expect(tripwire.pageErrors).toEqual([])
    } finally {
      release.resolve(undefined)
      await page.unrouteAll({ behavior: 'wait' })
      await page.close()
    }
  }, 60_000)

  it('keeps the current draft when history loading fails, then opens successfully on retry', async () => {
    const { page, tripwire } = await openPage({ width: 1280, height: 800 })
    onTestFailed(() => saveFailureShot(page, 'web-e2e-workspace-history-entry-loading-failure'))
    try {
      const histories = page.locator(`[data-row-key*="${HISTORY_ID}"], [data-row-key*="${SECOND_HISTORY_ID}"]`)
      const coldKey = await histories.and(page.getByRole('treeitem', { selected: false })).getAttribute('data-row-key')
      const history = page.locator(`[data-row-key="${coldKey}"]`)
      const create = page.getByRole('button', { name: /New session in /i }).first()
      await create.click()
      await page.locator('[data-phase]').getByText('COHARNESS', { exact: true }).waitFor()
      const draft = page.locator('textarea').first()
      await draft.fill('Draft survives failed history loading')
      const historyRequest = /\/api\/(?:prepare\/v1\/)?session\.history(?:\?.*)?$/
      await page.route(historyRequest, route => route.abort('failed'))
      await Promise.all([
        page.waitForEvent('requestfailed', request => historyRequest.test(request.url())),
        history.click(),
      ])
      await page.getByRole('alert').waitFor()
      expect(await draft.inputValue()).toBe('Draft survives failed history loading')
      expect(await page.locator('[data-phase]').getByText('COHARNESS', { exact: true }).count()).toBe(1)
      expect(await history.getAttribute('aria-selected')).toBe('false')
      await page.unrouteAll({ behavior: 'wait' })
      await Promise.all([
        page.waitForResponse(response => historyRequest.test(response.url()) && response.ok()),
        history.click(),
      ])
      await page.getByText('DONE', { exact: true }).waitFor()
      expect(await history.getAttribute('aria-selected')).toBe('true')
      expect(await page.getByRole('alert').count()).toBe(0)
      // A bare New Session mints another fresh Session: its composer starts
      // empty while the parked draft stays with the Session it was typed in.
      await create.click()
      await page.locator('[data-phase]').getByText('COHARNESS', { exact: true }).waitFor()
      expect(await draft.inputValue()).toBe('')
      expect(tripwire.pageErrors).toEqual([])
    } finally {
      await page.unrouteAll({ behavior: 'wait' })
      await page.close()
    }
  }, 60_000)

  it('compact opens the same historical conversation instead of the Hero blank state', async () => {
    compactContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      locale: 'en-US',
      hasTouch: true,
      isMobile: responsiveMobileEmulation,
    })
    const page = await compactContext.newPage()
    const tripwire = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-workspace-history-entry-compact'))
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await page.getByText('DONE', { exact: true }).waitFor({ timeout: 30_000 })
    expect(await page.locator('[data-phase]').getByText('COHARNESS', { exact: true }).count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Open sidebar' }).count()).toBe(1)
    const snapshot = await captureStableAria(page, '[data-conversation-scroll]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(COMPACT_EXPECTED, snapshot, MODE)
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click()
    const drawer = page.locator('[class*="drawer"]').first()
    await drawer.getByRole('button', { name: /new session/i }).first().click()
    await page.locator('[data-phase]').getByText('COHARNESS', { exact: true }).waitFor({ timeout: 15_000 })
    expect(tripwire.pageErrors).toEqual([])
    await page.close()
  }, 60_000)

  it('keeps one auxiliary sidebar across collapse, reload and compact presentation', async () => {
    const { page, tripwire } = await openPage({ width: 1440, height: 900 })
    onTestFailed(() => saveFailureShot(page, 'web-e2e-auxiliary-sidebar'))
    try {
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      const beforeWidth = await page.locator('[class*="centerCol"]').first().evaluate(element => element.getBoundingClientRect().width)
      const widths = await expandWithWidthSamples(page)
      const distinctWidths = new Set(widths).size
      expect(widths).toHaveLength(5)
      expect(widths[0]).toBeLessThan(beforeWidth)
      expect(distinctWidths).toBe(1)
      await compareOrRefreshGolden(join(GEOMETRY_DIR, 'geometry.expected.md'),
        `Distinct conversation widths while expanding: ${String(distinctWidths)}`, MODE)
      const panel = page.locator('[data-sidebar-right-panel]')
      // Guide descriptions hide once entries outgrow MAX_DESCRIBED_ENTRIES, so the
      // accessible name is the entry title alone in that state.
      await panel.getByRole('button', { name: /^Browser\b/ }).click()
      await panel.locator('[data-dockkit-tab]').first().waitFor()
      await expect.poll(() => panel.getByRole('button', { name: 'Disable sandbox restrictions', exact: true }).isEnabled()).toBe(true)
      expect(await panel.count()).toBe(1)
      expect(await panel.getAttribute('data-sidebar-right-open')).not.toBeNull()
      expect(await page.locator('[class*="detailsPanel"]').count()).toBe(0)
      const snapshot = await captureStableAria(page, '[data-sidebar-right-panel]', scaffold.workspaceCwd)
      await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'auxiliary.expected.md'), snapshot, MODE)
      await page.getByRole('button', { name: 'Collapse right sidebar', exact: true }).click()
      await page.getByRole('button', { name: 'Open right sidebar', exact: true }).waitFor()
      expect(await panel.count()).toBe(1)
      await page.getByRole('button', { name: 'Open right sidebar', exact: true }).click()
      await page.locator('[data-sidebar-right-panel][data-sidebar-right-open]').waitFor()
      await page.reload({ waitUntil: 'load' })
      await page.getByRole('button', { name: 'Collapse right sidebar', exact: true }).waitFor()
      expect(await page.locator('[data-sidebar-right-panel]').count()).toBe(1)
      await page.setViewportSize({ width: 390, height: 844 })
      await page.locator('[data-sidebar-right-panel="fullscreen"]').waitFor()
      await page.getByRole('button', { name: 'Collapse right sidebar', exact: true }).click()
      await page.getByRole('button', { name: 'Open right sidebar', exact: true }).waitFor()
      expect(await page.getByText('DONE', { exact: true }).count()).toBe(1)
      expect(tripwire.pageErrors).toEqual([])
    } finally { await page.close() }
  }, 60_000)

  it('keeps the workspace-entry snapshot inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['auxiliary.expected.md', 'compact.expected.md', 'desktop.expected.md', 'preparing.expected.md'])
    await assertFixtureInventory(GEOMETRY_DIR, ['geometry.expected.md'])
  })
})
