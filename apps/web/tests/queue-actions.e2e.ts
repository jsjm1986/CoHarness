// Keyless browser coverage for pending queue actions through the shipped Web
// composition and real HTTP/SSE wire. Replay overrides park consecutive turns
// so the page can edit and remove exact occurrences, then stop the active turn
// while proving the preserved Queue advances in FIFO order.
import { responsiveBrowser } from './responsive-browser.ts'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'

import { afterEach, describe, expect, it, onTestFailed } from 'vitest'
import { deriveReplayScript, parseSessionLog, type ReplayEntry } from '@deepseek-ai/dsh-llm-replay'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-user-questions'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden,
  launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, expectTooltipOnTop, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/queue-actions', import.meta.url))
const FIXTURE = fileURLToPath(new URL('./snapshots/live-interactions/session.jsonl', import.meta.url))
const COLLAPSED_EXPECTED = join(SNAPSHOT_DIR, 'collapsed.expected.md')
const RECOVERED_EXPECTED = join(SNAPSHOT_DIR, 'recovered-draft.expected.md')
const EDITING_EXPECTED = join(SNAPSHOT_DIR, 'editing.expected.md')
const LAYOUT_EXPECTED = join(SNAPSHOT_DIR, 'layout.expected.md')
const PRESERVED_EXPECTED = join(SNAPSHOT_DIR, 'preserved.expected.md')
const POLICY_PAUSED_EXPECTED = join(SNAPSHOT_DIR, 'policy-paused.expected.md')
const UI_EXPECTED = join(SNAPSHOT_DIR, 'ui.expected.md')
const MODE = webSnapshotMode()

const ACTIVE_PROMPT = 'Reply with a one-sentence description of event sourcing, then stop.'
const REMOVE = 'Queue item to remove'
const EDIT = 'Queue item to edit'
const EDITED = 'Edited queue item'
const TAIL = 'Queue item preserved after stop'
const WAKE = 'Wake the preserved queue'

/** Durable turn-end classifications observed by the scenario. */
function turnEndReasons(events: readonly SessionEvent[]): string[] {
  return events.flatMap(event => event.type === 'turn/end' ? [event.data.reason.kind] : [])
}

describe('web e2e: queue row actions', () => {
  let scaffold: WebScaffold | undefined
  let browser: Browser | undefined
  let page: Page
  let overrideDir: string | undefined

  afterEach(async () => {
    const failures: unknown[] = []
    await browser?.close().catch((error: unknown) => failures.push(error))
    browser = undefined
    const closing = scaffold
    scaffold = undefined
    await closing?.close().catch((error: unknown) => failures.push(error))
    if (overrideDir !== undefined) {
      await rm(overrideDir, { recursive: true, force: true })
        .catch((error: unknown) => failures.push(error))
    }
    overrideDir = undefined
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'queue-actions teardown failed')
  })

  it.skipIf(MODE === 'record')('edits and removes exact occurrences and preserves Queue across stop', async () => {
    overrideDir = await mkdtemp(join(tmpdir(), 'dsh-web-queue-actions-'))
    const readyFile = join(overrideDir, '.hang-ready')
    const overridePath = join(overrideDir, 'replay.override.json')
    const recorded = deriveReplayScript(parseSessionLog(await readFile(FIXTURE, 'utf8')))
    expect(recorded).toHaveLength(1)
    const replay: ReplayEntry[] = [
      { kind: 'hang', readyFile },
      recorded[0]!,
      recorded[0]!,
      recorded[0]!,
    ]
    await writeFile(overridePath, JSON.stringify(replay))

    const sessionEvents: SessionEvent[] = []
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE, replayOverride: overridePath })
    scaffold.ctx.on('session/event', (_session, event: SessionEvent) => { sessionEvents.push(event) })
    browser = await responsiveBrowser.launch()
    page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-queue-actions'))

    const input = page.locator('textarea').first()
    const firstSettled = scaffold.whenTurnSettled()
    await input.fill(ACTIVE_PROMPT)
    await input.press('Enter')
    await expect.poll(() => existsSync(readyFile), { timeout: 15_000 }).toBe(true)

    for (const text of [REMOVE, EDIT]) {
      await input.fill(text)
      await input.press('Enter')
    }
    const queueHeader = page.getByRole('button', { name: '2 queued messages' })
    await expect.poll(() => queueHeader.getAttribute('aria-expanded'), { timeout: 10_000 })
      .toBe('false')
    // The dock lists a queued row from the session stream before the submit
    // round-trip settles the composer; the golden captures the settled composer.
    await expect.poll(() => input.inputValue(), { timeout: 10_000 }).toBe('')
    const collapsedSnapshot = await captureStableAria(
      page,
      '[data-queue-dock]',
      scaffold.workspaceCwd,
    )
    await compareOrRefreshGolden(COLLAPSED_EXPECTED, collapsedSnapshot, MODE)
    await queueHeader.click()
    await expect.poll(
      () => page.getByRole('button', { name: 'Remove queued message' }).count(),
      { timeout: 10_000 },
    ).toBe(2)

    await page.setViewportSize({ width: 640, height: 1000 })
    const readQueueLayout = () => page.evaluate(() => {
      const visible = (selector: string): HTMLElement | undefined => [...document.querySelectorAll(selector)]
        .map(element => element as HTMLElement)
        .find(element => element.getClientRects().length > 0)
      const card = visible('[data-composer-card]')
      const queue = visible('[data-queue-dock]')
      if (card === undefined || queue === undefined) return undefined
      const cardBox = card.getBoundingClientRect()
      const queueBox = queue.getBoundingClientRect()
      return {
        left: queueBox.x - cardBox.x,
        right: cardBox.right - queueBox.right,
        within: queueBox.x >= cardBox.x && queueBox.right <= cardBox.right,
      }
    })
    await expect.poll(async () => {
      const layout = await readQueueLayout()
      return layout === undefined ? Number.POSITIVE_INFINITY : Math.max(Math.abs(layout.left - 8), Math.abs(layout.right - 8))
    }, { timeout: 10_000 }).toBeLessThanOrEqual(1)
    const queueLayout = await readQueueLayout()
    expect(queueLayout).toMatchObject({ within: true })
    expect(queueLayout?.left).toBeCloseTo(8, 1)
    expect(queueLayout?.right).toBeCloseTo(8, 1)
    await page.setViewportSize({ width: 1680, height: 1000 })

    const editRow = page.getByText(EDIT, { exact: true }).locator('..')
    await editRow.getByRole('button', { name: 'Edit queued message' }).click()
    const editor = page.getByRole('textbox', { name: 'Edit queued message' })
    await editor.fill(EDITED)
    const save = page.getByRole('button', { name: 'Save queued message' })
    await save.hover()
    const saveTooltip = page.getByRole('tooltip', { name: 'Save queued message', exact: true })
    await saveTooltip.waitFor()
    // The dock tucks under the input card, which paints later; the bubble must
    // escape the panel's stacking context instead of landing behind it.
    await expectTooltipOnTop(saveTooltip)
    const editingSnapshot = await captureStableAria(page, '[data-queue-dock]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(EDITING_EXPECTED, editingSnapshot, MODE)
    await page.getByRole('button', { name: 'Save queued message' }).click()
    await page.getByText(EDITED, { exact: true }).waitFor()

    const removeRow = page.getByText(REMOVE, { exact: true }).locator('..')
    await removeRow.getByRole('button', { name: 'Remove queued message' }).click()
    await expect.poll(() => page.getByText(REMOVE, { exact: true }).count()).toBe(0)

    const snapshot = await captureStableAria(page, '[data-queue-dock]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(UI_EXPECTED, snapshot, MODE)
    expect(sessionEvents.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')).toHaveLength(1)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])

    await input.fill(TAIL)
    await input.press('Enter')
    await expect.poll(
      () => page.getByRole('button', { name: 'Remove queued message' }).count(),
      { timeout: 10_000 },
    ).toBe(2)

    await page.getByRole('button', { name: 'Stop generating' }).click()
    await firstSettled
    await expect.poll(() => page.getByRole('button', { name: 'Stop generating' }).count())
      .toBe(0)
    await expect.poll(() => page.getByRole('button', { name: 'Remove queued message' }).count())
      .toBe(2)

    const preservedSnapshot = await captureStableAria(page, '[data-queue-dock]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(PRESERVED_EXPECTED, preservedSnapshot, MODE)

    const settled = scaffold.whenTurnSettled()
    await input.fill(WAKE)
    await input.press('Enter')
    await settled
    await expect.poll(() => turnEndReasons(sessionEvents), { timeout: 15_000 })
      .toEqual(['aborted', 'completed', 'completed', 'completed'])
    expect(sessionEvents.flatMap(event => event.type === 'user/message' && event.data.source.kind === 'user'
      ? event.data.content.flatMap(block => block.type === 'text' ? [block.text] : [])
      : [])).toEqual([ACTIVE_PROMPT, EDITED, TAIL, WAKE])
    await expect.poll(() => page.locator('[data-queue-dock]').count()).toBe(0)
  }, 120_000)

  it.skipIf(MODE === 'record')('shows a policy stop while retaining the queue for an explicit new send', async () => {
    overrideDir = await mkdtemp(join(tmpdir(), 'dsh-web-policy-queue-'))
    const readyFile = join(overrideDir, '.hang-ready'), overridePath = join(overrideDir, 'replay.override.json')
    const recorded = deriveReplayScript(parseSessionLog(await readFile(FIXTURE, 'utf8')))
    expect(recorded).toHaveLength(1)
    await writeFile(overridePath, JSON.stringify([{ kind: 'hang', readyFile }, recorded[0], recorded[0]]))
    const events: SessionEvent[] = []
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE, replayOverride: overridePath })
    scaffold.ctx.on('session/event', (_session, event: SessionEvent) => { events.push(event) })
    browser = await responsiveBrowser.launch()
    page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-policy-queue'))
    const input = page.locator('textarea').first(), stopped = scaffold.whenTurnSettled()
    await input.fill(ACTIVE_PROMPT)
    await input.press('Enter')
    await expect.poll(() => existsSync(readyFile), { timeout: 15_000 }).toBe(true)
    await input.fill(TAIL)
    await input.press('Enter')
    await expect.poll(() => page.locator('[data-queue-dock]').count()).toBe(1)
    await expect.poll(() => input.inputValue()).toBe('')
    const agents = scaffold.ctx.agents.roots()
    expect(agents).toHaveLength(1)
    expect(agents[0]!.inbox.nextTurn).toHaveLength(1)
    const reason = 'Gateway execution authority was revoked or could not be verified. Remaining queued input is kept. Send a new message to continue.'
    agents[0]!.cancel({ kind: 'hook', reason }, { keepInbox: true })
    await stopped
    expect(events.flatMap(event => event.type === 'turn/end' ? [event.data.reason] : []))
      .toEqual([{ kind: 'aborted', reason: { kind: 'hook', reason } }])
    const notice = page.getByRole('status').filter({
      hasText: 'Access was revoked or could not be verified. Queued messages were kept. '
        + 'Check your permissions and task progress, then send a new message to continue.',
    })
    await notice.waitFor({ state: 'visible' })
    expect(await page.getByText(TAIL, { exact: true }).count()).toBeGreaterThan(0)
    expect(agents[0]!.inbox.nextTurn).toHaveLength(1)
    const snapshot = `${await notice.ariaSnapshot()}\n${await captureStableAria(page, '[data-queue-dock]', scaffold.workspaceCwd)}`
    await compareOrRefreshGolden(POLICY_PAUSED_EXPECTED, snapshot, MODE)
    const settled = scaffold.whenTurnSettled()
    await input.fill(WAKE)
    await input.press('Enter')
    await settled
    await expect.poll(() => turnEndReasons(events), { timeout: 15_000 }).toEqual(['aborted', 'completed', 'completed'])
    await expect.poll(() => page.locator('[data-queue-dock]').count()).toBe(0)
    expect(events.flatMap(event => event.type === 'user/message' && event.data.source.kind === 'user'
      ? event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []) : []))
      .toEqual([ACTIVE_PROMPT, TAIL, WAKE])
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  /** Hold the active model call until the user stops it, so the queue stays editable. */
  async function beginParkedTurn(prompt: string, shot: string) {
    overrideDir = await mkdtemp(join(tmpdir(), 'dsh-web-parked-turn-'))
    const readyFile = join(overrideDir, '.hang-ready')
    const overridePath = join(overrideDir, 'replay.override.json')
    await writeFile(overridePath, JSON.stringify([{ kind: 'hang', readyFile } satisfies ReplayEntry]))

    const sessionEvents: SessionEvent[] = []
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE, replayOverride: overridePath })
    scaffold.ctx.on('session/event', (_session, event: SessionEvent) => { sessionEvents.push(event) })
    browser = await responsiveBrowser.launch()
    page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    onTestFailed(() => saveFailureShot(page, shot))

    const input = page.locator('textarea').first()
    const settled = scaffold.whenTurnSettled()
    await input.fill(prompt)
    await input.press('Enter')
    await expect.poll(() => existsSync(readyFile), { timeout: 15_000 }).toBe(true)
    return { host: scaffold, sessionEvents, input, settled, tripwire }
  }

  it.skipIf(MODE === 'record')('recovers unsent queue edits and withdrawn answers without submitting them', async () => {
    const { host, sessionEvents, input, settled, tripwire } = await beginParkedTurn(ACTIVE_PROMPT, 'web-e2e-queue-recovery')
    await input.fill(EDIT)
    await input.press('Enter')
    const edit = page.getByRole('button', { name: 'Edit queued message' })
    await edit.waitFor()
    await expect.poll(() => input.inputValue()).toBe('')
    const draft = 'Keep this draft.'
    const unfinished = 'Unsent changes to the queued message.'
    await input.fill(draft)
    await edit.click()
    const editor = page.getByRole('textbox', { name: 'Edit queued message' })
    await editor.fill(unfinished)

    // The Host retires the exact occurrence while the browser is still editing.
    const agents = host.ctx.agents.roots()
    expect(agents).toHaveLength(1)
    const inbox = agents[0]!.inbox
    expect(inbox.nextTurn).toHaveLength(1)
    expect(inbox.remove(inbox.nextTurn[0]!.id)).toBe(true)
    await expect.poll(() => page.locator('[data-queue-dock]').count()).toBe(0)
    const composer = '[data-composer-card] textarea'
    const recovered = [draft, unfinished].join('\n\n')
    await expect.poll(() => page.locator(composer).inputValue()).toBe(recovered)
    const afterRemoval = await captureStableAria(page, composer, host.workspaceCwd)

    const request = new AbortController()
    const question = host.ctx.userQuestions.ask({
      agent: agents[0]!,
      questions: [{ id: 'notes', question: 'Anything else?' }],
      signal: request.signal,
    })
    const card = page.locator('[data-question-key]')
    const answer = 'Add a short summary.'
    try {
      await card.getByRole('textbox').fill(answer)
    } finally {
      request.abort()
      await expect(question).rejects.toMatchObject({ code: 'ASK_ABORTED' })
    }
    await expect.poll(() => card.count()).toBe(0)
    const completeDraft = [recovered, 'Anything else?\nAnswer: ' + answer].join('\n\n')
    await expect.poll(() => page.locator(composer).inputValue()).toBe(completeDraft)

    // A nonempty composer offers Send. End the parked turn on the Host and
    // retain any pending input so an accidental submission remains observable.
    agents[0]!.cancel({ kind: 'hook', reason: 'Finish the parked turn' }, { keepInbox: true })
    await settled
    const afterWithdrawal = await captureStableAria(page, composer, host.workspaceCwd)
    await compareOrRefreshGolden(RECOVERED_EXPECTED, [afterRemoval, afterWithdrawal].join('\n'), MODE)
    expect(await page.locator(composer).inputValue()).toBe(completeDraft)
    expect(inbox.nextTurn).toHaveLength(0)
    expect(inbox.nextStep).toHaveLength(0)
    expect(turnEndReasons(sessionEvents)).toEqual(['aborted'])
    expect(sessionEvents.flatMap(event => event.type === 'user/message' && event.data.source.kind === 'user'
      ? event.data.content.flatMap(block => block.type === 'text' ? [block.text] : [])
      : [])).toEqual([ACTIVE_PROMPT])
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('orders Todo before Goal and Queue on one responsive card column', async () => {
    const { host, sessionEvents, input, settled, tripwire } = await beginParkedTurn(
      '/goal Keep the composer context panels aligned', 'web-e2e-context-layout',
    )
    await page.locator('[data-goal-bar]').waitFor({ timeout: 10_000 })

    const sessions = host.ctx.sessions.list()
    expect(sessions).toHaveLength(1)
    sessions[0]!.append('todo/write', {
      todos: [
        { content: 'Confirm the panel order', status: 'completed' },
        { content: 'Align the panel widths', status: 'in_progress' },
      ],
    })
    await page.locator('[data-testid="todo-panel"]').waitFor({ timeout: 10_000 })

    for (const text of ['Layout queue first', 'Layout queue second']) {
      await input.fill(text)
      await input.press('Enter')
    }
    const queueHeader = page.getByRole('button', { name: '2 queued messages' })
    await expect.poll(() => queueHeader.getAttribute('aria-expanded'), { timeout: 10_000 })
      .toBe('false')
    await expect.poll(() => input.inputValue(), { timeout: 10_000 }).toBe('')

    const layoutSnapshot = await captureStableAria(
      page,
      '[data-composer-seat]',
      host.workspaceCwd,
    )
    await compareOrRefreshGolden(LAYOUT_EXPECTED, layoutSnapshot, MODE)

    const expectAlignedContextPanels = async () => {
      await expect.poll(async () => {
        const queuePanelBox = await page.locator('[data-queue-dock]:visible > div').boundingBox()
        const todoBox = await page.locator('[data-testid="todo-panel"]:visible').boundingBox()
        const goalBox = await page.locator('[data-goal-bar]:visible > div').boundingBox()
        if (queuePanelBox === null || todoBox === null || goalBox === null) return false
        return todoBox.y < goalBox.y && goalBox.y < queuePanelBox.y
          && Math.abs(todoBox.x - goalBox.x) <= 1
          && Math.abs(todoBox.x - queuePanelBox.x) <= 1
          && Math.abs(todoBox.width - goalBox.width) <= 1
          && Math.abs(todoBox.width - queuePanelBox.width) <= 1
      }, { timeout: 10_000 }).toBe(true)
    }
    await expectAlignedContextPanels()
    await page.setViewportSize({ width: 640, height: 1000 })
    await expectAlignedContextPanels()
    await page.setViewportSize({ width: 1680, height: 1000 })

    await queueHeader.click()
    const removeButtons = page.getByRole('button', { name: 'Remove queued message' })
    await expect.poll(() => removeButtons.count(), { timeout: 10_000 }).toBe(2)
    await removeButtons.first().click()
    await expect.poll(() => removeButtons.count(), { timeout: 10_000 }).toBe(1)
    await removeButtons.first().click()
    await expect.poll(() => page.locator('[data-queue-dock]').count(), { timeout: 10_000 }).toBe(0)
    await page.getByRole('button', { name: 'Clear goal' }).click()
    await expect.poll(() => page.locator('[data-goal-bar]').count(), { timeout: 10_000 }).toBe(0)
    await page.getByRole('button', { name: 'Stop generating' }).click()
    await settled

    expect(turnEndReasons(sessionEvents)).toEqual(['aborted'])
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('keeps its snapshot inventory closed', async () => {
    await assertFixtureInventory(
      SNAPSHOT_DIR,
      [
        'collapsed.expected.md', 'editing.expected.md', 'layout.expected.md', 'policy-paused.expected.md',
        'preserved.expected.md', 'recovered-draft.expected.md', 'ui.expected.md',
      ],
    )
  })
})
