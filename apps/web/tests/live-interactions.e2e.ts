// Web e2e scenarios: live-turn interactions — running-draft submission,
// cancellation, error surfacing, and transient-retry recovery, all through the
// real composition and wire. The model adapter is dsh-llm-replay with override
// sidecars: `hang` (+ a readyFile marker) makes mid-stream cancel deterministic
// by construction, `throw` entries express provider failures by stable code,
// and `{ patches }` augmentation injects a transient throw before the recorded
// success so llm-retry's recovery is proven end-to-end in the browser. Sidecar
// CONTENT is authored here (single-sourced against the fixture via
// deriveReplayScript — no committed copy of recorded chunks); the file is a
// per-run artifact in the temp workspace. One recorded base fixture serves all scenarios.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterEach, describe, expect, it, onTestFailed } from 'vitest'
import { deriveReplayScript, parseSessionLog } from '@deepseek-ai/dsh-llm-replay'
import type { ReplayOverrideDoc } from '@deepseek-ai/dsh-llm-replay'
import type { RetryPolicyConfig } from '@deepseek-ai/dsh-llm'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden, fixtureUserPrompts,
  launchWebScaffold, recordFixture, waitForIdleSessionDot, watchConsole, webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/live-interactions', import.meta.url))
const FIXTURE = join(SNAPSHOT_DIR, 'session.jsonl')
// One golden pins the empty mid-turn loading state, one pins the sendable draft
// state, and the others capture cancellation, failure guidance and retry recovery.
const CANCEL_EXPECTED = join(SNAPSHOT_DIR, 'cancel.expected.md')
const LOADING_EXPECTED = join(SNAPSHOT_DIR, 'loading.expected.md')
const RUNNING_DRAFT_EXPECTED = join(SNAPSHOT_DIR, 'running-draft.expected.md')
const ERROR_EXPECTED = join(SNAPSHOT_DIR, 'error-auth.expected.md')
const RESOURCE_BUSY_EXPECTED = join(SNAPSHOT_DIR, 'resource-busy.expected.md')
const PERSISTENCE_ERROR_EXPECTED = join(SNAPSHOT_DIR, 'persistence-error.expected.md')
const RETRY_EXPECTED = join(SNAPSHOT_DIR, 'retry.expected.md')
const MODE = webSnapshotMode()
const AUTH_PROVIDER_MESSAGE = 'Authentication Fails, Your api key: sk-preview-secret is invalid'
const PERSISTENCE_FAILURE_MESSAGE = 'Gateway session persistence returned invalid JSON: internal error'

// The recorded base: one text-only turn whose derived script the sidecars
// patch. Kept deliberately tool-free so the derived script is exactly one
// model call.
const PROMPT = 'Reply with a one-sentence description of event sourcing, then stop.'
const RUNNING_DRAFT = 'Queue this follow-up while the current turn is running.'

/** turn/end reasons observed, in order. */
function turnEndReasons(events: SessionEvent[]): string[] {
  return events
    .filter(e => e.type === 'turn/end')
    .map(e => (e as SessionEvent & { data: { reason: { kind: string } } }).data.reason.kind)
}

describe('web e2e: live-turn interactions (cancel / error / retry)', () => {
  let scaffold: WebScaffold | undefined
  let browser: Browser | undefined
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let sessionEvents: SessionEvent[]
  let sidecarDir: string | undefined

  afterEach(async () => {
    // scaffold.close() failures MUST fail the scenario: assertConsumed() is
    // the fixture-drift tripwire and cleanup problems are real defects. Run
    // every teardown step regardless, then rethrow what failed.
    const failures: unknown[] = []
    await browser?.close().catch((error: unknown) => failures.push(error))
    browser = undefined
    const closing = scaffold
    scaffold = undefined
    await closing?.close().catch((error: unknown) => failures.push(error))
    if (sidecarDir !== undefined) await rm(sidecarDir, { recursive: true, force: true }).catch((error: unknown) => failures.push(error))
    sidecarDir = undefined
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'live-interactions teardown failed')
  })

  /** Boot scaffold + page with an optional override doc materialized per run. */
  async function launch(
    buildOverride?: (sidecarHome: string) => ReplayOverrideDoc,
    retryPolicy?: RetryPolicyConfig,
  ): Promise<void> {
    sessionEvents = []
    let overridePath: string | undefined
    if (buildOverride !== undefined) {
      // The sidecar CONTENT is authored in this spec; the file is a per-run
      // artifact minted in a spec-owned temp dir. It must exist BEFORE the
      // scaffold boots — installLlmReplay resolves the script at install.
      sidecarDir = await mkdtemp(join(tmpdir(), 'dsh-web-e2e-sidecar-'))
      overridePath = join(sidecarDir, 'replay.override.json')
      await writeFile(overridePath, JSON.stringify(buildOverride(sidecarDir)))
    }
    scaffold = await launchWebScaffold({
      replayFixture: FIXTURE,
      ...(overridePath === undefined ? {} : { replayOverride: overridePath }),
      ...(retryPolicy === undefined ? {} : { replayRetryPolicy: retryPolicy }),
    })
    scaffold.ctx.on('session/event', (_session, event: SessionEvent) => { sessionEvents.push(event) })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    // Fresh world: connect a Workspace so the composer scenarios start live.
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }

  /**
   * Type the recorded prompt and send, with the settled barrier pre-armed.
   * Returned WRAPPED ({ settled }) — a bare returned promise would be
   * flattened by the caller's await, blocking on turn/end before the caller
   * can act mid-turn (the cancel scenario's whole point).
   */
  async function sendPrompt(timeoutMs?: number): Promise<{ settled: ReturnType<WebScaffold['whenTurnSettled']> }> {
    const input = page.locator('textarea').first()
    await input.waitFor({ timeout: 10_000 })
    const settled = scaffold!.whenTurnSettled(timeoutMs)
    await input.fill(PROMPT)
    await input.press('Enter')
    return { settled }
  }

  it.skipIf(MODE !== 'record')('records the base fixture live through the composer', async () => {
    await launch()
    onTestFailed(() => saveFailureShot(page, 'web-e2e-interactions-record'))
    const { settled } = await sendPrompt(180_000)
    const sessionId = await settled
    await recordFixture(scaffold!, sessionId, FIXTURE)
  }, 200_000)

  it.skipIf(MODE === 'record')('cancels a hung stream deterministically via the readyFile marker', async () => {
    expect(fixtureUserPrompts(await readFile(FIXTURE, 'utf8'))).toEqual([PROMPT])
    let marker = ''
    await launch((sidecarHome) => {
      marker = join(sidecarHome, '.hang-ready')
      return { patches: [{ at: 0, entry: { kind: 'hang', readyFile: marker } }] }
    })
    onTestFailed(() => saveFailureShot(page, 'web-e2e-cancel'))
    const { settled } = await sendPrompt()
    // The marker IS the synchronization: the stream is provably parked in the
    // hang (prefix chunks delivered to the loop) before the stop click.
    await expect.poll(() => existsSync(marker), { timeout: 15_000 }).toBe(true)
    await expect.poll(
      () => page.locator('[class*="centerCol"]').getByText('partial', { exact: true }).count(),
      { timeout: 10_000 },
    ).toBeGreaterThan(0)
    await expect.poll(
      () => page.getByRole('status').filter({ hasText: 'Deep diving...' }).isVisible(),
      { timeout: 10_000 },
    ).toBe(true)
    await page.locator('[data-streaming="true"]')
      .getByText('partial', { exact: true })
      .waitFor({ timeout: 30_000 })
    const loadingSnapshot = await captureStableAria(page, '[class*="centerCol"]', scaffold!.workspaceCwd)
    await compareOrRefreshGolden(LOADING_EXPECTED, loadingSnapshot, MODE)

    const input = page.locator('textarea').first()
    await input.fill(RUNNING_DRAFT)
    const send = page.getByRole('button', { name: 'Queue message', exact: true })
    await send.waitFor({ timeout: 10_000 })
    expect(await page.getByRole('button', { name: 'Send message', exact: true }).count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Stop generating', exact: true }).count()).toBe(0)
    const runningDraftSnapshot = await captureStableAria(page, '[class*="centerCol"]', scaffold!.workspaceCwd)
    await compareOrRefreshGolden(RUNNING_DRAFT_EXPECTED, runningDraftSnapshot, MODE)
    await send.click()
    await expect.poll(() => input.inputValue(), { timeout: 10_000 }).toBe('')
    const queuedRow = page.locator('[data-queue-dock]').getByRole('listitem').filter({ hasText: RUNNING_DRAFT })
    await queuedRow.waitFor({ timeout: 10_000 })
    await page.getByRole('button', { name: 'Stop generating', exact: true }).waitFor({ timeout: 10_000 })
    await queuedRow.getByRole('button', { name: 'Remove queued message' }).click()
    await expect.poll(() => queuedRow.count(), { timeout: 10_000 }).toBe(0)

    await page.getByRole('button', { name: 'Stop generating' }).click()
    await settled
    expect(turnEndReasons(sessionEvents).at(-1)).toBe('aborted')
    // Composer recovered; no streaming node lingers. The host settled first
    // (awaited above), but the abort frame reaches the browser over SSE — the
    // frozen-partial swap is eventually consistent, so poll rather than count.
    await expect.poll(() => page.locator('textarea').first().isEnabled(), { timeout: 10_000 }).toBe(true)
    await expect.poll(() => page.locator('[data-streaming="true"]').count(), { timeout: 10_000 }).toBe(0)
    await expect.poll(() => page.locator('[class*="centerCol"]').getByText('partial', { exact: true }).count(), { timeout: 10_000 })
      .toBeGreaterThan(0)
    // Golden of the aborted end-state: the prompt bubble plus the frozen
    // partial ('partial' is the hang entry's replayed prefix) and no more.
    await waitForIdleSessionDot(page)
    const snapshot = await captureStableAria(page, '[class*="centerCol"]', scaffold!.workspaceCwd)
    await compareOrRefreshGolden(CANCEL_EXPECTED, snapshot, MODE)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('the running Send button follows Steer and persists a next-step admission', async () => {
    let marker = ''
    await launch((sidecarHome) => {
      marker = join(sidecarHome, '.busy-send-ready')
      return { patches: [{ at: 0, entry: { kind: 'hang', readyFile: marker } }] }
    })
    onTestFailed(() => saveFailureShot(page, 'web-e2e-busy-send-steer'))
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Settings' })
    await dialog.getByRole('button', { name: 'Queue', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Steer', exact: true }).click()
    await dialog.getByRole('button', { name: 'Steer', exact: true }).waitFor({ timeout: 10_000 })
    await page.keyboard.press('Escape')

    const { settled } = await sendPrompt()
    // A failed browser assertion still leaves the owned turn deadline handled.
    void settled.catch(() => {})
    await expect.poll(() => existsSync(marker), { timeout: 15_000 }).toBe(true)
    const input = page.locator('textarea').first()
    await input.fill(RUNNING_DRAFT)
    const send = page.getByRole('button', { name: 'Steer message', exact: true })
    await send.waitFor({ timeout: 10_000 })
    expect(await page.getByRole('button', { name: 'Queue message', exact: true }).count()).toBe(0)
    await send.click()
    await page.locator('[data-pending-steering]').filter({ hasText: RUNNING_DRAFT }).waitFor({ timeout: 10_000 })
    expect(await page.locator('[data-queue-dock]').count()).toBe(0)
    await expect.poll(() => input.inputValue(), { timeout: 10_000 }).toBe('')
    await page.getByRole('button', { name: 'Stop generating', exact: true }).click()
    const sessionId = await settled

    const persisted = await scaffold!.ctx.sessionPersistence.inspect(sessionId)
    const admissions = persisted.events.flatMap(event => event.type === 'agent/inbox/spliced'
      ? event.data.inserted.filter(message => message.content.some(block => block.type === 'text' && block.text === RUNNING_DRAFT))
        .map(() => event.data.target)
      : [])
    expect(admissions).toEqual(['next-step'])
    expect(turnEndReasons(sessionEvents).at(-1)).toBe('aborted')
    expect(tripwire!.pageErrors).toEqual([])
    expect(tripwire!.warnings).toEqual([])
  }, 90_000)

  it.skipIf(MODE === 'record')('surfaces a non-retryable AUTH failure without retrying', async () => {
    await launch(() => ({
      patches: [{ at: 0, entry: { kind: 'throw', chunks: [], message: AUTH_PROVIDER_MESSAGE, code: 'AUTH' } }],
    }))
    onTestFailed(() => saveFailureShot(page, 'web-e2e-error-auth'))
    const { settled } = await sendPrompt()
    await settled
    expect(turnEndReasons(sessionEvents).at(-1)).toBe('error')
    // AUTH is outside llm-retry's retryable set: no retry record.
    expect(sessionEvents.filter(e => e.type === 'llm/retry').length).toBe(0)
    await expect.poll(() => page.locator('textarea').first().isEnabled(), { timeout: 10_000 }).toBe(true)
    expect(await page.locator('[data-streaming="true"]').count()).toBe(0)
    const errorStatus = page.getByRole('status').filter({ hasText: 'This turn failed' })
    await errorStatus.waitFor({ timeout: 10_000 })
    expect(await errorStatus.textContent()).toContain('API key is invalid')
    expect(await errorStatus.textContent()).toContain('AUTH')
    expect(await page.locator('body').textContent()).not.toContain('sk-preview-secret')
    await waitForIdleSessionDot(page)
    const snapshot = await captureStableAria(page, '[class*="centerCol"]', scaffold!.workspaceCwd)
    await compareOrRefreshGolden(ERROR_EXPECTED, snapshot, MODE)
    await page.getByRole('tab', { name: 'Trajectory' }).click()
    const requestMarker = page.locator('tr[data-request-only="true"]').last()
      .getByRole('button', { name: /Request #/ })
    await requestMarker.click()
    await page.getByText('API key is invalid', { exact: true }).waitFor({ timeout: 10_000 })
    expect(await page.locator('body').textContent()).not.toContain('sk-preview-secret')
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('restores a resource-blocked request as an unsent draft and copies safe diagnostics', async () => {
    const code = 'RESOURCE_SESSION_BUSY'
    const message = 'Private coordinator diagnostic'
    await launch(() => ({ patches: [{ at: 0, entry: { kind: 'throw', chunks: [], message, code } }] }))
    onTestFailed(() => saveFailureShot(page, 'web-e2e-resource-busy'))
    const { settled } = await sendPrompt()
    await settled
    await waitForIdleSessionDot(page)
    const restore = page.getByRole('button', { name: 'Restore message' })
    await restore.waitFor({ timeout: 10_000 })
    const guidance = 'A model call is still running in this session or a parent session.'
    expect(await page.getByRole('status').filter({ hasText: guidance }).count()).toBe(1)
    expect(await page.locator('body').textContent()).not.toContain(message)
    const snapshot = await captureStableAria(page, '[class*="centerCol"]', scaffold!.workspaceCwd)
    await compareOrRefreshGolden(RESOURCE_BUSY_EXPECTED, snapshot, MODE)

    const copy = page.getByRole('button', { name: 'Copy diagnostics' })
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin })
    await copy.click()
    const end = sessionEvents.find(event => event.type === 'turn/end')
    if (end === undefined) throw new Error('Missing turn/end after resource refusal')
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(JSON.stringify({
      code, time: new Date(end.time), turn: 1, step: 1,
    }))
    await page.setViewportSize({ width: 390, height: 844 })
    for (const control of [restore, copy, page.getByText(code, { exact: true })]) {
      await expect.poll(() => control.evaluate((element) => {
        const bounds = element.getBoundingClientRect()
        return bounds.width > 0 && bounds.left >= 0 && bounds.right <= innerWidth
      })).toBe(true)
    }
    await restore.click()
    await expect.poll(() => page.locator('textarea').first().inputValue()).toBe(PROMPT)
    expect(turnEndReasons(sessionEvents)).toEqual(['error'])
    expect(sessionEvents.filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(await restore.count()).toBe(0)
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.getByRole('tab', { name: 'Trajectory' }).click()
    await page.locator('tr[data-request-only="true"]').last().getByRole('button', { name: /Request #/ }).click()
    await page.getByText(guidance, { exact: false }).waitFor({ timeout: 10_000 })
    expect(await page.locator('body').textContent()).not.toContain(message)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('keeps a terminal request marker inside the trajectory table', async () => {
    await launch(() => ({
      patches: [{ at: 0, entry: { kind: 'throw', chunks: [], message: AUTH_PROVIDER_MESSAGE, code: 'AUTH' } }],
    }))
    const { settled } = await sendPrompt()
    await settled
    await page.getByRole('tab', { name: 'Trajectory' }).click()
    // The boundary marker row itself is a 0-height hairline except at the
    // table tail; the marker button is absolutely positioned and stays
    // visible, so wait on it directly.
    const tailRequest = page.locator('tr[data-request-only="true"]').last()
    const requestMarker = tailRequest.getByRole('button', { name: /Request #/ })
    await requestMarker.waitFor({ timeout: 10_000 })

    const markerWithinTable = await requestMarker.evaluate((element) => {
      const marker = element.getBoundingClientRect()
      const table = element.closest('table')?.getBoundingClientRect()
      if (table === undefined) throw new Error('request marker has no table')
      return marker.bottom <= table.bottom
    })

    expect(markerWithinTable).toBe(true)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('shows safe retry guidance for a persistence failure', async () => {
    await launch(() => ({
      patches: [{ at: 0, entry: { kind: 'throw', chunks: [], message: PERSISTENCE_FAILURE_MESSAGE, code: 'UNKNOWN' } }],
    }))
    const { settled } = await sendPrompt()
    await settled
    await expect.poll(() => page.locator('textarea').first().isEnabled(), { timeout: 10_000 }).toBe(true)
    const errorStatus = page.getByRole('status').filter({ hasText: 'This turn failed' })
    await errorStatus.waitFor({ timeout: 10_000 })
    expect(await errorStatus.textContent()).toContain('The session could not be saved.')
    expect(await errorStatus.textContent()).not.toContain('invalid JSON')
    expect(await errorStatus.textContent()).not.toContain('internal error')
    expect(await errorStatus.textContent()).not.toContain('UNKNOWN')
    await waitForIdleSessionDot(page)
    const snapshot = await captureStableAria(page, '[class*="centerCol"]', scaffold!.workspaceCwd)
    await compareOrRefreshGolden(PERSISTENCE_ERROR_EXPECTED, snapshot, MODE)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('wraps an active retry label inside a narrow conversation column', async () => {
    // A 60s backoff keeps the retry label live while the scenario measures it.
    await launch(() => ({ patches: [{ at: 0, entry: { kind: 'throw', chunks: [], message: 'upstream 503', code: 'SERVER' } }] }),
      { mode: 'normal', maxRetries: 1, retryableCodes: ['SERVER'],
        backoff: { initialDelayMs: 60_000, maxDelayMs: 60_000, jitterRatio: 0 } })
    onTestFailed(() => saveFailureShot(page, 'web-e2e-retry-wrap'))
    // The larger chat font widens the label so a 200px column must wrap it.
    await scaffold!.ctx.settings.update(settingsNamespace('ui-conversation'), { chatFontSize: 17 })
    const { settled } = await sendPrompt(90_000)
    const retry = page.locator('details[data-active="true"]')
    await retry.waitFor()
    const originalStyle = await retry.getAttribute('style')
    try {
      const geometry = await retry.evaluate((element) => {
        element.style.width = '200px'
        const summary = element.querySelector('summary')!
        const status = summary.querySelector('[role="status"]')!
        return { width: summary.getBoundingClientRect().width,
          scrollWidth: summary.scrollWidth, clientWidth: summary.clientWidth,
          height: status.getBoundingClientRect().height,
          lineHeight: Number.parseFloat(getComputedStyle(status).lineHeight) }
      })
      expect(geometry.width).toBeLessThanOrEqual(200)
      expect(geometry.scrollWidth).toBe(geometry.clientWidth)
      expect(geometry.height).toBeGreaterThan(geometry.lineHeight)
      expect(await retry.getByRole('status').textContent()).toContain('Retrying')
    } finally {
      await retry.evaluate((element, style) => {
        if (style === null) element.removeAttribute('style')
        else element.setAttribute('style', style)
      }, originalStyle)
      await page.getByRole('button', { name: 'Stop generating', exact: true }).click()
      await settled
    }
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('recovers a transient SERVER failure through llm-retry and completes', async () => {
    const derived = deriveReplayScript(parseSessionLog(await readFile(FIXTURE, 'utf8')))
    expect(derived).toHaveLength(1)
    await launch(() => ({
      patches: [
        { at: 0, entry: { kind: 'throw', chunks: [], message: 'upstream 503', code: 'SERVER' } },
        // Append the fixture's own success as the retry attempt — single-
        // sourced from the recording, never copied into a committed sidecar.
        { at: 1, entry: derived[0]! },
      ],
    }))
    onTestFailed(() => saveFailureShot(page, 'web-e2e-retry'))
    // llm-retry backs off ~500ms before the second attempt.
    const { settled } = await sendPrompt(60_000)
    await settled
    expect(turnEndReasons(sessionEvents).at(-1)).toBe('completed')
    // The durable retry record proves the second attempt (request/header logs
    // only on change, so attempt count is invisible there).
    expect(sessionEvents.filter(e => e.type === 'llm/retry').length).toBeGreaterThanOrEqual(1)
    await expect.poll(() => page.getByText('event sourcing', { exact: false }).count(), { timeout: 10_000 }).toBeGreaterThan(0)
    // Golden of the recovered end-state: the discarded partial stays absent,
    // while the settled retry row remains as durable recovery context.
    await waitForIdleSessionDot(page)
    const snapshot = await captureStableAria(page, '[class*="centerCol"]', scaffold!.workspaceCwd)
    await compareOrRefreshGolden(RETRY_EXPECTED, snapshot, MODE)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('keeps the fixture inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, [
      'session.jsonl', 'cancel.expected.md', 'loading.expected.md', 'running-draft.expected.md',
      'error-auth.expected.md', 'resource-busy.expected.md', 'persistence-error.expected.md', 'retry.expected.md',
    ])
  })
})
