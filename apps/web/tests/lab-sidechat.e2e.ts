/** The shipped optional conversation bundles coexist in the Web application without sending a model request. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { Browser } from 'playwright'
import { responsiveBrowser } from './responsive-browser.ts'
import { captureStableAria, compareOrRefreshGolden, launchWebScaffold, seedSession, watchConsole, webSnapshotMode } from './scaffold.ts'
import { newEnglishPage, REPO_ROOT } from './support.ts'

const mode = webSnapshotMode()
const packages = ['client-ui-sidechat', 'timeline', 'session-auto-resume'].map(name =>
  join(REPO_ROOT, 'packages/experimental', name))

it.skipIf(mode === 'record')('opens a side conversation through the shipped panels, keeping the parent draft and history separate', async () => {
  const host = await launchWebScaffold({
    extraOverlayPath: packages.map(dir => join(dir, 'cordis.patch.yml')),
    extraInstallAnchors: packages.map(dir => join(dir, 'package.json')),
  })
  let browser: Browser | undefined
  try {
    const source = 'lab-main'
    const seed = await readFile(join(REPO_ROOT, 'apps/web/tests/snapshots/seeded-history/seed.jsonl'), 'utf8')
    await seedSession(host, seed, source)
    browser = await responsiveBrowser.launch()
    const page = await newEnglishPage(browser)
    const errors = watchConsole(page)
    await page.addInitScript((id) => {
      if (window === window.top) localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: id }))
    }, source)
    await page.goto(host.authenticatedUrl, { waitUntil: 'domcontentloaded' })
    const trigger = page.getByRole('button', { name: 'Side conversations', exact: true })
    await trigger.waitFor({ timeout: 30_000 })
    const input = page.locator('[data-composer-card] textarea:enabled').first()
    await input.fill('Keep this parent draft.')
    await trigger.click()
    const menu = page.getByRole('dialog', { name: 'Side conversations' })
    await menu.getByRole('button', { name: 'New side conversation' }).click()
    const aside = page.locator('[data-sidebar-chat]')
    await aside.waitFor({ timeout: 15_000 })
    const childInput = aside.locator('textarea:enabled')
    await childInput.click({ timeout: 5000 })
    await childInput.fill('Only in the side conversation.')
    expect(await input.inputValue()).toBe('Keep this parent draft.')
    expect(await childInput.inputValue()).toBe('Only in the side conversation.')
    const quote = aside.getByRole('button', { name: 'Quote in main conversation' }).last()
    await quote.click({ timeout: 5000 })
    await expect.poll(() => input.inputValue()).toContain('> DONE')
    const feedback = aside.getByRole('status').filter({ hasText: 'Added to the main conversation draft' })
    await feedback.waitFor()
    const quoted = [await quote.ariaSnapshot(), await feedback.ariaSnapshot()].join('\n')
    const retained = await input.inputValue()
    expect(retained).toContain('Keep this parent draft.')
    expect(retained).not.toContain('Both files have been read')
    await trigger.click()
    await menu.getByRole('button', { name: 'Rename' }).click()
    await menu.getByRole('textbox').fill('Review notes')
    await menu.getByRole('button', { name: 'Save' }).click()
    await menu.getByRole('button', { name: 'Review notes' }).waitFor()
    await expect.poll(() => menu.getByRole('button', { name: 'Rename' }).isEnabled()).toBe(true)
    await expect.poll(() => menu.getByRole('button', { name: 'New side conversation' }).isEnabled()).toBe(true)
    const dialog = '[role="dialog"]'
    const named = await captureStableAria(page, dialog, host.workspaceCwd)
    await menu.getByRole('button', { name: 'Archive', exact: true }).click()
    const confirming = await captureStableAria(page, dialog, host.workspaceCwd)
    await menu.getByRole('button', { name: 'Confirm archive' }).click()
    await menu.getByRole('button', { name: 'Undo archive' }).waitFor()
    const archived = await captureStableAria(page, dialog, host.workspaceCwd)
    await menu.getByRole('button', { name: 'Undo archive' }).click()
    await menu.getByRole('button', { name: 'Review notes' }).waitFor()
    await compareOrRefreshGolden(join(REPO_ROOT, 'snapshots/web/lab-sidechat.expected.md'),
      [quoted, named, confirming, archived].join('\n'), mode)
    expect(await input.inputValue()).toBe(retained)
    expect(errors.pageErrors).toEqual([])
    expect(errors.warnings).toEqual([])
  } finally {
    await browser?.close()
    await host.close()
  }
}, 120_000)
