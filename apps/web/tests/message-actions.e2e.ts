// Web e2e scenario: message IconActions + clocks. Cold-seeds a deterministic
// completed-turn-tail fork case (zero model calls) and pins the settled
// conversation aria after the footers are focus-revealed — the surface package
// jsdom tests cannot substitute for (docs/testing.md snapshot rule).
import { auditWorkflowState, newWorkflowPage, compareWorkflowGolden, workflowMatrixEnabled } from './workflow-responsive-state.ts'
import { nativeTabKey, responsiveBrowser } from './responsive-browser.ts'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'

import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  assertFixtureInventory, captureStableAria, fixtureUserPrompts,
  launchWebScaffold, rewriteSeedEvents, seedSession, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/message-actions', import.meta.url))
// Borrowed read-only: this scenario needs any settled user+assistant pair, not
// a new recording (workspace-management / sidebar-scrollbar pattern).
const SEED = fileURLToPath(new URL('./snapshots/seeded-history/seed.jsonl', import.meta.url))
const UI_EXPECTED = join(SNAPSHOT_DIR, 'ui.expected.md')
const FORK_EXPECTED = join(SNAPSHOT_DIR, 'fork.expected.md')
const MODE = webSnapshotMode()
const SEED_ID = 'message-actions-web-e2e'

const PROMPT = 'Use the read tool twice in one assistant message: read a.txt and b.txt. Then reply with the single word DONE and stop.'
const MID_TURN_TEXT = 'I will read both files before answering.'
const SECOND_PROMPT = 'Now give the final answer.'

/**
 * Adapt the borrowed recording into response -> tools -> interrupted Think,
 * followed by one ordinary completed response. The first response keeps
 * copy/clock but is not a legal branch point; the second is the real turn tail.
 * @param raw - Recorded seeded-history JSONL.
 * @returns A contiguous, closed two-turn fixture.
 */
function completedTailFixture(raw: string): string {
  return rewriteSeedEvents(raw, (events) => {
    const stepTwoStart = events.findIndex(event =>
      event.type === 'step/start' && event.data.turn === 1 && event.data.step === 2)
    if (stepTwoStart < 0) throw new Error('borrowed fixture has no step-two start')
    const kept = events.slice(0, stepTwoStart + 1).map((event) => {
      if (event.type !== 'assistant/message' || event.data.turn !== 1 || event.data.step !== 1) return event
      const finish = event.data.stream.findIndex(record =>
        record.type === 'chunk' && record.chunk.type === 'finish')
      if (finish < 0) throw new Error('borrowed step-one Assistant message has no finish record')
      const finishRecord = event.data.stream[finish]!
      if (finishRecord.type !== 'chunk') throw new Error('borrowed step-one finish is not a chunk record')
      const streamTime = finishRecord.time
      const index = event.data.message.content.length
      return {
        ...event,
        data: {
          ...event.data,
          message: {
            ...event.data.message,
            content: [...event.data.message.content, { type: 'text' as const, text: MID_TURN_TEXT }],
          },
          stream: [
            ...event.data.stream.slice(0, finish),
            { type: 'chunk' as const, time: streamTime, chunk: { type: 'block-start' as const, index, blockType: 'text' as const } },
            { type: 'text-chunks' as const, time0: streamTime, index, dt: [], texts: [MID_TURN_TEXT] },
            {
              type: 'chunk' as const,
              time: streamTime,
              chunk: { type: 'block-end' as const, index, block: { type: 'text' as const, text: MID_TURN_TEXT } },
            },
            ...event.data.stream.slice(finish),
          ],
        },
      }
    })
    const inheritedHeader = kept.findLast(event => event.type === 'request/header')
    if (inheritedHeader?.type !== 'request/header') {
      throw new Error('borrowed recording has no request header')
    }
    let seq = (kept.at(-1)?.seq ?? -1) + 1
    const at = (event: Record<string, unknown>): SessionEvent => ({
      ...event, seq: seq++, time: 0,
    } as unknown as SessionEvent)
    const tail = [
      // Keep the step-two Think output but drop its message and the recorded
      // closure: the turn is interrupted instead, then a second turn completes.
      at({
        type: 'assistant/attempt',
        data: {
          turn: 1,
          step: 2,
          stream: [
            { type: 'chunk', time: 0, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
            { type: 'reasoning-chunks', time0: 0, index: 0, dt: [], texts: ['This path was interrupted.'] },
            {
              type: 'chunk',
              time: 0,
              chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'This path was interrupted.' } },
            },
            { type: 'chunk', time: 0, chunk: { type: 'finish', reason: { kind: 'stop' } } },
          ],
        },
      }),
      at({ type: 'step/end', data: { turn: 1, step: 2 } }),
      at({ type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } }),
      at({ type: 'turn/start', data: { turn: 2 } }),
      at({
        type: 'user/message',
        surfaceOp: 'append',
        data: {
          content: [{ type: 'text', text: SECOND_PROMPT }],
          source: { kind: 'user', rpcId: '{{rpcId}}' },
          role: 'user',
          id: 'legacy-message:{{sessionId}}:second-prompt',
        },
      }),
      at({ type: 'step/start', data: { turn: 2, step: 1 } }),
      at({ type: 'request/header', data: { header: inheritedHeader.data.header, reason: 'resume' } }),
      at({
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          turn: 2,
          step: 1,
          message: {
            role: 'assistant',
            id: 'legacy-message:{{sessionId}}:done-reply',
            source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-flash' },
            content: [{ type: 'text', text: 'DONE' }],
          },
          stream: [
            { type: 'chunk', time: 0, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
            { type: 'text-chunks', time0: 0, index: 0, dt: [], texts: ['DONE'] },
            { type: 'chunk', time: 0, chunk: { type: 'block-end', index: 0, block: { type: 'text', text: 'DONE' } } },
            { type: 'chunk', time: 0, chunk: { type: 'finish', reason: { kind: 'stop' } } },
          ],
        },
      }),
      at({ type: 'step/end', data: { turn: 2, step: 1 } }),
      at({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }),
    ]
    return [...kept, ...tail]
  })
}

describe('web e2e: message IconActions and clocks on settled history', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    const sessionCwd = join(scaffold.workspaceCwd, 'workspace')
    await mkdir(sessionCwd, { recursive: true })
    await writeFile(join(sessionCwd, 'a.txt'), 'alpha\n')
    await writeFile(join(sessionCwd, 'b.txt'), 'beta\n')
    const raw = completedTailFixture(await readFile(SEED, 'utf8'))
    expect(fixtureUserPrompts(raw), 'adapted seed must carry both prompts').toEqual([PROMPT, SECOND_PROMPT])
    await seedSession(scaffold, raw, SEED_ID)
    browser = await responsiveBrowser.launch()
    page = await newWorkflowPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it.skipIf(MODE === 'record')('enables branch only on the completed transcript tail', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-message-actions'))
    const groupRow = page.locator('[role="treeitem"]').first()
    await groupRow.waitFor({ timeout: 15_000 })
    await groupRow.click()
    const sessionRow = page.locator('[role="treeitem"]').nth(1)
    await sessionRow.waitFor({ timeout: 10_000 })
    await sessionRow.click()
    await expect.poll(() => page.getByText(MID_TURN_TEXT, { exact: true }).count(), { timeout: 15_000 }).toBe(1)
    await expect.poll(() => page.getByText('DONE', { exact: true }).count(), { timeout: 15_000 }).toBe(1)

    // Focus-reveal the footers (hover:hover keeps them opacity-hidden until
    // hover/focus-within). Branch renders only under assistant answers — user
    // bubbles carry none — and only a completed transcript tail enables it.
    const copyButtons = page.getByRole('button', { name: 'Copy' })
    await expect.poll(() => copyButtons.count(), { timeout: 10_000 }).toBeGreaterThanOrEqual(4)
    await copyButtons.first().focus()
    const branchButtons = page.getByRole('button', { name: 'Branch into a new conversation' })
    await expect.poll(() => branchButtons.count(), { timeout: 5_000 }).toBe(2)
    await expect.poll(
      () => branchButtons.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-disabled'))),
      { timeout: 5_000 },
    ).toEqual(['true', null])
    // Keyboard focus raises the availability tooltip; a programmatic focus in
    // pointer modality never does (Tooltip suppresses focus after pointer input).
    await branchButtons.first().press(nativeTabKey('backward'))
    await page.keyboard.press(nativeTabKey())
    await expect.poll(() => page.getByRole('tooltip').allTextContents(), { timeout: 5_000 })
      .toEqual(['Available only on the last message of a completed turn'])
    await expect.poll(() => page.getByRole('button', { name: 'Edit' }).count(), { timeout: 5_000 }).toBe(0)
    await page.keyboard.press('Escape')
    await auditWorkflowState(page, 'conversation', 'interrupted-and-settled-message-actions', page.locator('[data-conversation-scroll]'))
    if (workflowMatrixEnabled) {
      const process = page.locator('[data-turn-process="1"]')
      const wasOpen = await process.getAttribute('aria-expanded') === 'true'
      if (!wasOpen) await process.click()
      const reasoning = page.locator('[data-variant="think"]').filter({ hasText: 'The user wants me to read a.txt and b.txt' })
      const disclosure = reasoning.getByRole('button').first()
      await auditWorkflowState(page, 'conversation', 'settled-reasoning-collapsed', reasoning, [disclosure])
      await disclosure.click()
      await expect.poll(() => disclosure.getAttribute('aria-expanded')).toBe('true')
      await auditWorkflowState(page, 'conversation', 'settled-reasoning-expanded', reasoning, [disclosure])
      await disclosure.click()
      if (!wasOpen) await process.click()
    }
  }, 60_000)

  it.skipIf(MODE === 'record')('keeps an action tooltip above the sticky composer', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-message-action-tooltip-layer'))
    await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur() })
    await page.mouse.move(0, 0)
    const copy = page.getByRole('button', { name: 'Copy', exact: true }).last()
    const composer = page.locator('[data-composer-seat]')
    const tooltip = page.getByRole('tooltip', { name: 'Copy', exact: true })
    try {
      // A short viewport raises the sticky seat close to the last message so
      // the bottom tooltip overlaps it without depending on transcript height.
      await page.setViewportSize({ width: 1680, height: 420 })
      await composer.evaluate((element) => { element.style.paddingTop = '48px' })
      await copy.evaluate((button) => {
        const scrollport = button.closest<HTMLElement>('[data-conversation-scroll]')
        const composer = scrollport?.querySelector<HTMLElement>('[data-composer-seat]') ?? null
        if (scrollport === null || composer === null) throw new Error('conversation geometry is unavailable')
        const buttonRect = button.getBoundingClientRect()
        const composerTop = composer.getBoundingClientRect().top
        scrollport.scrollTop += buttonRect.bottom - (composerTop - 8)
      })
      if (workflowMatrixEnabled) {
        await copy.press('Shift+Tab')
        await page.keyboard.press('Tab')
      } else await copy.hover()
      await tooltip.waitFor({ state: 'visible', timeout: 5_000 })
      // Tooltip is intentionally pointer-transparent. Enable hit testing only
      // for this stacking probe; paint order is unchanged.
      await tooltip.evaluate((element) => { element.style.pointerEvents = 'auto' })
      const probe = await tooltip.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        const x = rect.left + rect.width / 2
        const y = rect.top + rect.height / 2
        const composer = document.querySelector<HTMLElement>('[data-composer-seat]')
        if (composer === null) throw new Error('composer geometry is unavailable')
        const composerRect = composer.getBoundingClientRect()
        const hit = document.elementFromPoint(x, y)
        return {
          insideComposer: composerRect.top <= y && y <= composerRect.bottom,
          hitsTooltip: hit !== null && element.contains(hit),
        }
      })
      expect(probe.insideComposer).toBe(true)
      expect(probe.hitsTooltip).toBe(true)
    } finally {
      if (await tooltip.count() > 0) {
        await tooltip.evaluate((element) => { element.style.removeProperty('pointer-events') })
      }
      if (await composer.count() > 0) {
        await composer.evaluate((element) => { element.style.removeProperty('padding-top') })
      }
      await page.setViewportSize({ width: 1680, height: 1000 })
      await page.mouse.move(0, 0)
      if (await copy.count() > 0) await copy.evaluate((element) => { element.blur() })
      if (await tooltip.count() > 0) await tooltip.waitFor({ state: 'hidden', timeout: 5_000 })
    }
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it.skipIf(MODE === 'record')('matches the conversation aria golden with IconActions and clocks', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-message-actions-aria'))
    await page.getByRole('button', { name: /^Select model/ })
      .waitFor({ timeout: 10_000 })
    await page.getByRole('button', { name: /Cache hit \d+%/u }).waitFor({ timeout: 10_000 })
    // Drop keyboard modality left by prior tests: a focus tooltip would leak
    // into the captured tree, and pointer modality keeps the reveal focus silent.
    await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur() })
    await page.evaluate(() => { window.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    // Keep a footer focused so opacity-hidden actions stay in the a11y tree
    // as an active/focused control during the capture.
    await page.getByRole('button', { name: 'Copy' }).first().focus()
    const snapshot = (await captureStableAria(page, '[class*="centerCol"]', scaffold.workspaceCwd))
      .split(SEED_ID).join('{{seededId}}')
    await compareWorkflowGolden(UI_EXPECTED, snapshot, MODE)
  })

  it.skipIf(MODE === 'record')('forks through the settled-message and session-row actions', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-message-fork'))
    // The last message action belongs to the completed second-turn assistant.
    await page.getByRole('button', { name: 'Branch into a new conversation' }).last().click()
    await expect.poll(
      () => scaffold.ctx.agents.list().find(agent => agent.session.header.parentSession === SessionId(SEED_ID)),
      { timeout: 15_000 },
    ).toBeDefined()
    await expect.poll(
      () => page.locator('[role="treeitem"]').count(),
      { timeout: 10_000 },
    ).toBe(3)
    await expect.poll(
      () => page.locator('[role="treeitem"][aria-selected="true"]').count(),
      { timeout: 10_000 },
    ).toBe(1)
    // The row action owns a distinct ui-workspace injection from the message
    // action above, so exercise both through the loaded app before capture.
    const sourceRow = page.locator('[role="treeitem"][aria-selected="true"]')
    // The parent can still be selected when the new row first appears.
    await expect.poll(() => sourceRow.textContent(), { timeout: 10_000 }).toContain('Use the read tool twice (1)')
    const rowBox = await sourceRow.boundingBox()
    if (rowBox === null) throw new Error('fork source row has no layout box')
    const actionButton = sourceRow.locator('button[aria-label^="Session actions for "]')
    await sourceRow.hover({ position: { x: rowBox.width - 16, y: rowBox.height / 2 } })
    await expect.poll(() => actionButton.isVisible(), { timeout: 2_000 }).toBe(true)
    const buttonBox = await actionButton.boundingBox()
    if (buttonBox === null) throw new Error('fork source row action has no layout box')
    await page.mouse.click(buttonBox.x + buttonBox.width / 2, buttonBox.y + buttonBox.height / 2)
    await page.getByRole('menuitem', { name: 'Fork session' }).click()
    await expect.poll(
      () => scaffold.ctx.agents.list().filter(agent => agent.session.header.parentSession !== undefined).length,
      { timeout: 15_000 },
    ).toBe(2)
    await expect.poll(
      () => page.locator('[role="treeitem"]').count(),
      { timeout: 10_000 },
    ).toBe(4)
    await expect.poll(
      () => page.locator('[role="treeitem"][aria-selected="true"]').count(),
      { timeout: 10_000 },
    ).toBe(1)
    // The child row is published before its inherited title rename settles;
    // wait for that second RPC projection before freezing the ARIA tree.
    await expect.poll(
      () => page.locator('[role="treeitem"][aria-selected="true"]').textContent(),
      { timeout: 10_000 },
    ).toContain('Use the read tool twice (2)')
    const tree = await captureStableAria(
      page,
      '[role="tree"][aria-label="Sessions"]',
      scaffold.workspaceCwd,
    )
    await compareWorkflowGolden(FORK_EXPECTED, tree, MODE)
  })

  it.skipIf(MODE === 'record')('issued zero model calls and kept a closed inventory', async () => {
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
    await assertFixtureInventory(SNAPSHOT_DIR, ['fork.expected.md', 'ui.expected.md'])
  })
})
