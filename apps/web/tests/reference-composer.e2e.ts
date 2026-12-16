// Web e2e scenario: the shipped composition discovers local files and cold
// sessions through the real Host, groups both domains in the shared @ menu,
// and projects each pick as a complete inline range without issuing a model call.
import { responsiveBrowser } from './responsive-browser.ts'
import { writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'

import { afterAll, beforeAll, describe, expect, it, onTestFailed, vi } from 'vitest'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-reference/types'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-host-apiproxy'
import {
  assertFixtureInventory,
  captureStableAria,
  launchWebScaffold,
  seedSession,
  watchConsole,
  webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, saveFailureShot } from './support.ts'
import { auditWorkflowState, compareWorkflowGolden as compareOrRefreshGolden, newWorkflowPage as newEnglishPage } from './workflow-responsive-state.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/reference-composer', import.meta.url))
const MENU_EXPECTED = join(SNAPSHOT_DIR, 'menu.expected.md')
const ORDER_EXPECTED = join(SNAPSHOT_DIR, 'order.expected.md')
const DRAFT_EXPECTED = join(SNAPSHOT_DIR, 'drag.expected.md')
const MODE = webSnapshotMode()
const SOURCE_SESSION_ID = 'reference-source-session'
const TARGET_SESSION_ID = 'reference-order-target-session'

/** Build one closed source session with a stable title for reference discovery. */
function sourceSessionFixture(): string {
  const session = Session.create(SessionId(SOURCE_SESSION_ID))
  session.append('turn/start', {
    turn: 1,
  })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('system/message', {
    turn: 1,
    step: 1,
    message: createSystemMessage('Fixture system prompt.'),
  }, { surfaceOp: 'append' })
  const user = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Research context for the reference menu.' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('session/title', {
    title: 'Research notes',
    messageSeqs: [user.seq],
    source: { kind: 'fallback' },
  })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return [
    JSON.stringify({
      type: 'session',
      version: SESSION_FORMAT_VERSION,
      id: '{{sessionId}}',
      createdAt: 0,
      cwd: '{{cwd}}',
      isSeeded: false,
      delegationDepth: 0,
    }),
    ...session.snapshotEvents().map(event => JSON.stringify(event)),
    '',
  ].join('\n')
}

/** Build one target log with the direct message durably before its recalled context. */
function targetSessionFixture(): string {
  const session = Session.create(SessionId(TARGET_SESSION_ID))
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('system/message', {
    turn: 1,
    step: 1,
    message: createSystemMessage('Fixture system prompt.'),
  }, { surfaceOp: 'append' })
  const user = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '@Research notes what changed? @preview.txt' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '## Referenced sessions\n\n<referenced-sessions>snapshot</referenced-sessions>' }],
    source: {
      kind: 'session-reference',
      form: 'recall',
      version: 1,
      references: [{
        sessionId: SOURCE_SESSION_ID,
        label: 'Research notes',
        capturedThroughSeq: SessionSeq(4),
        compacted: false,
        originalMessages: 2,
        retainedMessages: 2,
        omittedMessages: 0,
        omittedBytes: 0,
        truncated: false,
        inputIndex: 0,
      }],
    },
  }), { surfaceOp: 'append' })
  session.append('session/title', {
    title: 'Reference order target',
    messageSeqs: [user.seq],
    source: { kind: 'fallback' },
  })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return [
    JSON.stringify({
      type: 'session',
      version: SESSION_FORMAT_VERSION,
      id: '{{sessionId}}',
      createdAt: 0,
      cwd: '{{cwd}}',
      isSeeded: false,
      delegationDepth: 0,
    }),
    ...session.snapshotEvents().map(event => JSON.stringify(event)),
    '',
  ].join('\n')
}

describe.skipIf(MODE === 'record')('web e2e: file and session references through the real host', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    await writeFile(join(scaffold.workspaceCwd, 'preview.txt'), 'Sent file reference preview.\n')
    await seedSession(scaffold, sourceSessionFixture(), SOURCE_SESSION_ID)
    await seedSession(scaffold, targetSessionFixture(), TARGET_SESSION_ID)
    browser = await responsiveBrowser.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    await writeFile(join(scaffold.workspaceCwd, 'workspace', 'reference.txt'), 'reference fixture\n')
  }, 120_000)

  afterAll(async () => {
    const failures: unknown[] = []
    await browser?.close().catch((error: unknown) => failures.push(error))
    await scaffold?.close().catch((error: unknown) => failures.push(error))
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'reference-composer e2e cleanup failed')
  })

  it('groups both sources and projects files and sessions as structured inline icon labels', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-composer'))
    const input = page.locator('textarea').first()
    const menu = page.getByRole('listbox', { name: 'Trigger suggestions' })

    await input.fill('@')
    await expect.poll(() => menu.getByRole('option').count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(2)
    const snapshot = (await captureStableAria(page, '[role="listbox"]', scaffold.workspaceCwd))
      // Session option descriptions carry the rows' live relative age.
      .replace(/ (?:now|\d+min|\d+h|\d+d|\d+mo|\d+y)(?=\\?"|\n|$)/g, ' {{age}}')
    await compareOrRefreshGolden(MENU_EXPECTED, snapshot, MODE)
    expect(snapshot).toContain('Files & folders')
    expect(snapshot).toContain('Sessions')
    expect(snapshot).not.toContain('text: reference Files & folders')
    expect(snapshot).toContain('reference.txt')
    // A seed reaches disk as a log alone, and the Host labels a session from
    // its projections: no checkpoint until the session is opened once, so the
    // row is its id. The fixture's own title (`Research notes`) is unreachable
    // here by construction; the recall test below exercises the titled path.
    expect(snapshot).toContain(SOURCE_SESSION_ID)
    expect(snapshot).not.toContain('Research notes')
    expect(snapshot).not.toContain('text: Subagents')
    await auditWorkflowState(page, 'reference', 'grouped-files-and-sessions', page.locator('[data-trigger-menu]'))

    await input.fill('@reference')
    await menu.getByRole('option', { name: /reference\.txt/ }).waitFor()
    await auditWorkflowState(page, 'reference', 'filtered-file', page.locator('[data-trigger-menu]'), [], undefined, async () => {
      if ((page.viewportSize()?.width ?? 0) >= 768) return
      for (const title of [SOURCE_SESSION_ID, TARGET_SESSION_ID]) {
        const label = menu.getByRole('option', { name: new RegExp(title) }).getByText(title, { exact: true })
        const overflow = await label.evaluate(node => ({
          horizontal: node.scrollWidth - node.clientWidth,
          vertical: node.scrollHeight - node.clientHeight,
        }))
        expect(overflow.horizontal, `${title} remains readable at compact widths`).toBeLessThanOrEqual(1)
        expect(overflow.vertical, `${title} remains readable at compact heights`).toBeLessThanOrEqual(1)
      }
    })
    await menu.getByRole('option', { name: /reference\.txt/ }).click()
    const fileReference = page.locator('[data-reference-appearance="file"]')
    await expect.poll(() => fileReference.textContent()).toBe('@reference.txt')
    await expect.poll(() => fileReference.locator('svg').count()).toBe(1)
    await expect.poll(() => input.inputValue()).toBe('@reference.txt ')
    await auditWorkflowState(page, 'reference', 'file-inline-range', page.locator('[data-composer-card]'))

    await input.fill('@reference-source')
    await menu.getByRole('option', { name: new RegExp(SOURCE_SESSION_ID) }).click()
    const sessionReference = page.locator('[data-reference-appearance="session"]')
    await expect.poll(() => sessionReference.textContent()).toBe(`@${SOURCE_SESSION_ID}`)
    await expect.poll(() => sessionReference.locator('svg').count()).toBe(1)
    await expect.poll(() => input.inputValue()).toBe(`@${SOURCE_SESSION_ID} `)
    await auditWorkflowState(page, 'reference', 'session-inline-range', page.locator('[data-composer-card]'))

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })

  it('renders the direct message with the following recall as a context node', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-reference-order'))
    const group = page.getByRole('treeitem', { name: /Independent sessions/ })
    await group.waitFor({ timeout: 15_000 })
    if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
    const target = page.locator(`[data-row-key^="session:"][data-row-key*="${TARGET_SESSION_ID}"]`)
    await target.waitFor({ timeout: 15_000 })
    await target.click()
    await page.locator('[data-chat-flow-kind="user"]').filter({ hasText: 'Research notes' }).waitFor({ timeout: 15_000 })
    await expect.poll(() => page.locator('[data-chat-flow-kind="context"]').count(), { timeout: 15_000 }).toBe(1)
    await page.getByRole('button', { name: /^Select model, current / }).waitFor({ timeout: 10_000 })

    const snapshot = (await captureStableAria(page, '[class*="centerCol"]', scaffold.workspaceCwd))
      .split(TARGET_SESSION_ID).join('{{targetId}}')
    await compareOrRefreshGolden(ORDER_EXPECTED, snapshot, MODE)
    expect(snapshot).toContain('Research notes what changed?')
    expect(snapshot).toContain('Referenced session · Research notes')
    await auditWorkflowState(page, 'reference', 'sent-references-and-recall', page.locator('[class*="centerCol"]'))
    const openPath = vi.spyOn(scaffold.ctx.apiProxy.host, 'openPath')
      .mockImplementation(async (request, _signal) => ({
        rpcId: request.rpcId,
        result: { ok: true, value: { opened: true as const } },
      }))
    try {
      const [response] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === '/api/host.openPath'),
        page.getByRole('button', { name: 'preview.txt', exact: true }).click(),
      ])
      expect(response.status()).toBe(200)
      expect(openPath).toHaveBeenCalledTimes(1)
      expect(openPath.mock.calls[0]?.[0].payload.path).toBe(join(scaffold.workspaceCwd, 'preview.txt'))
      expect(await response.json()).toMatchObject({ result: { ok: true, value: { opened: true } } })
    } finally {
      openPath.mockRestore()
    }
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
    await assertFixtureInventory(SNAPSHOT_DIR, ['menu.expected.md', 'order.expected.md', 'drag.expected.md'])
  })

  it('quotes and drags into the same unsent draft, then opens the source beside that Session', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-session-drop'))
    const target = page.locator(`[data-row-key^="session:"][data-row-key*="${TARGET_SESSION_ID}"]`)
    await target.click()
    const input = page.locator('[data-composer-card] textarea').first()
    await input.fill('My draft')
    const toggle = page.locator('[data-session-panel-toggle]').first()
    if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
    const panel = page.locator('[data-session-panel]')
    await panel.waitFor({ state: 'visible' })
    expect(await panel.textContent()).toContain(TARGET_SESSION_ID)
    await toggle.click()
    await panel.waitFor({ state: 'hidden' })
    const body = page.locator('[data-quote-source="user"]').filter({ hasText: 'Research notes' }).first()
    await body.evaluate((element) => {
      const selection = document.getSelection()!
      selection.removeAllRanges()
      const range = document.createRange()
      range.selectNodeContents(element)
      selection.addRange(range)
    })
    await page.locator('[data-quote-action]').click()
    await expect.poll(() => input.inputValue()).toContain('My draft\n\n> Research notes')
    await input.fill('My draft')
    const source = page.locator(`[data-row-key^="session:"][data-row-key*="${SOURCE_SESSION_ID}"]`)
    const order = () => page.locator('[data-row-key^="session:"]').evaluateAll(rows => rows.map(row => row.getAttribute('data-row-key')))
    const before = await order()
    await source.dragTo(input, { targetPosition: { x: 25, y: 10 } })
    await expect.poll(() => input.inputValue()).toContain(SOURCE_SESSION_ID)
    const after = await input.inputValue()
    expect(after.startsWith('My draft ')).toBe(true)
    const row = await source.boundingBox()
    if (row === null) throw new Error('Missing source Session row')
    await page.mouse.move(row.x + 12, row.y + row.height / 2)
    await page.mouse.down()
    await page.mouse.move(row.x + 48, row.y + row.height / 2, { steps: 4 })
    const zone = page.locator('[data-session-drop-zone]')
    await zone.waitFor({ state: 'visible' })
    await zone.hover()
    await zone.hover()
    await page.mouse.up()
    const sidebar = page.locator('[data-sidebar-chat]')
    await sidebar.getByText('Research context for the reference menu.').waitFor()
    expect(await order()).toEqual(before)
    expect(await input.inputValue()).toBe(after)
    await compareOrRefreshGolden(DRAFT_EXPECTED, [
      `Draft before sidebar opens: ${after.trimEnd()}`,
      `Source in sidebar: ${await sidebar.locator('[data-quote-source="user"]').first().innerText()}`,
      `Selected draft after drop: ${(await input.inputValue()).trimEnd()}`,
    ].join('\n'), MODE)
    expect(tripwire.pageErrors).toEqual([])
  }, 45_000)
})
