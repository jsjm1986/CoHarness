/** Conversation recovery and clocks when a history page starts inside a running turn. */
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { responsiveBrowser } from './responsive-browser.ts'
import {
  acknowledgeReloadConnectionLoss, captureStableAria, compareOrRefreshGolden, launchWebScaffold,
  watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const MODE = webSnapshotMode()
const REPLAY = fileURLToPath(new URL('./snapshots/live-interactions/session.jsonl', import.meta.url))
const EXPECTED = fileURLToPath(new URL('./snapshots/conversation-elapsed/ui.expected.md', import.meta.url))
const MAIN = SessionId('elapsed-main')
const OTHER = SessionId('elapsed-other')
const CREATED = 1_784_974_100_000
const PAGE_OVERFLOW = 55

function message(index: number) {
  return createUserMessage({ content: [{ type: 'text', text: `Note ${index}` }], source: { kind: 'user' } })
}

// seedSession compresses envelope times. Write through the same persistence
// service with two measured runs separated by a long idle interval.
async function seed(scaffold: WebScaffold, id: SessionId, longTurn: boolean): Promise<void> {
  await scaffold.ctx.sessionPersistence.createStored({
    version: SESSION_FORMAT_VERSION, id, createdAt: CREATED, cwd: scaffold.workspaceCwd,
    isSeeded: false, delegationDepth: 0,
  })
  const events: SessionEvent[] = []
  const seq = () => SessionSeq(events.length)
  for (const turn of id === MAIN ? [1, 2] : [1]) {
    const start = CREATED + (turn - 1) * 600_000
    const end = start + (turn === 1 ? 12_000 : 17_000)
    events.push({ type: 'turn/start', seq: seq(), time: start, data: { turn } })
    for (let index = 0; index < (longTurn && turn === 2 ? PAGE_OVERFLOW : 1); index++) {
      events.push({ type: 'user/message', seq: seq(), time: start + 2 + index, data: message(index), surfaceOp: 'append' })
    }
    events.push({ type: 'step/start', seq: seq(), time: start + 3_000, data: { turn, step: 1 } })
    events.push({
      type: 'assistant/message', seq: seq(), time: end - 2, surfaceOp: 'append',
      data: { turn, step: 1, stream: [], message: createAssistantMessage({
        content: [{ type: 'text', text: `Finished ${turn}` }], source: { provider: 'fixture', model: 'fixture' },
      }) },
    })
    events.push({ type: 'step/end', seq: seq(), time: end - 1, data: { turn, step: 1 } })
    events.push({ type: 'turn/end', seq: seq(), time: end, data: { turn, reason: { kind: 'completed' } } })
  }
  await scaffold.ctx.sessionPersistence.append(id, events)
}

async function observeTail(page: Page, open: () => Promise<unknown>) {
  const [response] = await Promise.all([
    page.waitForResponse((response) => {
      if (new URL(response.url()).pathname !== '/api/session.history') return false
      const request = response.request().postDataJSON() as { payload: { sessionId: string } }
      return request.payload.sessionId === MAIN
    }),
    open(),
  ])
  const body = await response.json() as { result: { value: {
    hasMore: boolean
    records: { event?: { type: string } }[]
    projections: { serverNow?: number; values: { turnBoundary: { turn: number; startedAt: number; totalMs: number } } }
  } } }
  const { hasMore, records, projections } = body.result.value
  expect(hasMore).toBe(true)
  expect(records.some(record => record.event?.type === 'user/message')).toBe(true)
  expect(records.some(record => record.event?.type === 'turn/start')).toBe(false)
  return projections
}

function select(page: Page, id: SessionId) {
  return page.locator(`[role="treeitem"][data-row-key*="${id}"]`).click()
}

function seconds(text: string): number {
  const duration = /^(?:(\d+)m )?(\d+)s$/.exec(text)
  if (!duration) throw new Error(`Unexpected duration ${text}`)
  return Number(duration[1] ?? 0) * 60 + Number(duration[2])
}

async function checkRunning(page: Page, start: number) {
  const reading = page.locator('[data-running-elapsed]')
  await reading.waitFor()
  const elapsed = seconds((await reading.innerText()).replace(/^Elapsed /, ''))
  expect(elapsed).toBeGreaterThanOrEqual(2)
  expect(elapsed * 1000).toBeLessThanOrEqual(Date.now() - start)
  await reading.hover()
  const clock = new Date(start).toISOString().slice(11, 19)
  await page.getByText(new RegExp(`Started at .*${clock} · Elapsed`)).waitFor()
}

async function openWorld(longTurn: boolean) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-elapsed-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const readyFile = join(dir, 'ready')
  const replayOverride = join(dir, 'hang.json')
  await writeFile(replayOverride, JSON.stringify([{ kind: 'hang', readyFile }]))
  const scaffold = await launchWebScaffold({ replayFixture: REPLAY, replayOverride })
  onTestFinished(() => scaffold.close())
  await seed(scaffold, MAIN, longTurn)
  await seed(scaffold, OTHER, false)
  const browser = await responsiveBrowser.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser, 1000, 'UTC')
  const log = watchConsole(page)
  await page.goto(scaffold.authenticatedUrl)
  await page.getByRole('treeitem').first().click()
  return { scaffold, page, readyFile, browser, log }
}

it.skipIf(MODE === 'record')('keeps elapsed time across a paged tail, session switches, reload and a late viewer', async () => {
  const { scaffold, page, readyFile, browser, log } = await openWorld(true)
  const initial = await observeTail(page, () => select(page, MAIN))
  expect(initial.values.turnBoundary).toMatchObject({
    turn: 2, startedAt: CREATED + 600_000, endedAt: CREATED + 617_000, totalMs: 29_000,
  })
  const tail = page.locator('[data-turn-tail="2"]')
  await tail.getByRole('button', { name: /^Ran for 17s/ }).waitFor()
  const stats = page.getByRole('button', { name: /^2 turns · 2 steps/ })
  await stats.click()
  const details = '[data-session-stats-details]'
  const total = page.locator(details).getByText('Total run time', { exact: true }).locator('+ dd')
  expect(await total.textContent()).toBe('29s')
  const snapshot = await captureStableAria(page, details, scaffold.workspaceCwd)
  const completed = await tail.getByRole('button', { name: /^Ran for/ }).ariaSnapshot()
  await page.keyboard.press('Escape')

  const settled = scaffold.whenTurnSettled(90_000)
  void settled.catch(() => {})
  const input = page.locator('textarea').first()
  await input.fill('Wait for review')
  await input.press('Enter')
  await expect.poll(() => existsSync(readyFile)).toBe(true)
  const agent = scaffold.ctx.agents.get(MAIN)
  if (agent === undefined) throw new Error('Missing running session')
  const start = agent.session.snapshotEvents().findLast(event => event.type === 'turn/start')!.time
  for (let index = 0; index < PAGE_OVERFLOW; index++) {
    agent.session.append('user/message', message(index), { surfaceOp: 'append' })
  }
  const reading = page.locator('[data-running-elapsed]')
  await expect.poll(() => reading.textContent()).toMatch(/^Elapsed (?![01]s$)/)
  await select(page, OTHER)
  await page.getByText('Finished 1', { exact: true }).waitFor()
  await select(page, MAIN)
  await checkRunning(page, start)

  const warningStart = log.warnings.length
  const fresh = await observeTail(page, () => page.reload())
  acknowledgeReloadConnectionLoss(log, warningStart)
  expect(fresh.values.turnBoundary).toMatchObject({ turn: 3, startedAt: start, totalMs: 29_000 })
  expect(fresh.serverNow).toBeGreaterThanOrEqual(start + 2_000)
  await checkRunning(page, start)
  await stats.click()
  const runningTotal = seconds(await total.innerText())
  expect(runningTotal).toBeGreaterThanOrEqual(31)
  expect(runningTotal * 1000).toBeLessThanOrEqual(29_000 + Date.now() - start)
  await page.keyboard.press('Escape')

  const viewer = await newEnglishPage(browser, 1000, 'UTC')
  const viewerLog = watchConsole(viewer)
  await viewer.clock.setFixedTime(new Date(Date.now() + 300_000))
  await viewer.goto(scaffold.authenticatedUrl)
  await viewer.getByRole('treeitem').first().click()
  const joined = await observeTail(viewer, () => select(viewer, MAIN))
  expect(joined.values.turnBoundary).toEqual(fresh.values.turnBoundary)
  await checkRunning(viewer, start)
  expect(viewerLog).toEqual({ pageErrors: [], warnings: [] })
  await viewer.close()
  await page.getByRole('button', { name: 'Stop generating', exact: true }).click()
  await settled
  await reading.waitFor({ state: 'detached' })
  const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')!.time
  await page.getByRole('button', { name: /^3 turns · 3 steps/ }).click()
  const finalTotal = await total.innerText()
  expect(seconds(finalTotal)).toBe(29 + Math.floor((end - start) / 1000))
  await page.keyboard.press('Escape')

  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const preference = page.getByText('Performance & usage', { exact: true }).locator('../..')
  await preference.getByRole('button', { name: 'Detailed' }).click()
  await page.getByRole('menuitem', { name: 'Compact', exact: true }).click()
  await preference.getByRole('button', { name: 'Compact' }).waitFor()
  await page.keyboard.press('Escape')
  const compact = page.getByRole('button', { name: 'Session statistics', exact: true })
  await compact.click()
  expect(await total.innerText()).toBe(finalTotal)
  expect(log).toEqual({ pageErrors: [], warnings: [] })
  await compareOrRefreshGolden(EXPECTED, [completed, snapshot, await compact.ariaSnapshot()].join('\n'), MODE)
})

it.skipIf(MODE === 'record')('restores a running turn across a byte cut, warm return and reader-directed paging', async () => {
  const { scaffold, page, readyFile, log } = await openWorld(false)
  const prompt = 'Inspect the build output and summarize errors.'
  await select(page, MAIN)
  await page.getByText('Finished 2', { exact: true }).waitFor()
  const settled = scaffold.whenTurnSettled(90_000)
  void settled.catch(() => {})
  const input = page.locator('textarea').first()
  await input.fill(prompt)
  await input.press('Enter')
  await expect.poll(() => existsSync(readyFile)).toBe(true)
  const agent = scaffold.ctx.agents.get(MAIN)
  if (agent === undefined) throw new Error('Missing running session')
  // Each tool output fits independently but two consecutive groups exceed
  // the Web history target. The last three predecessors cannot reach the prompt.
  const session = agent.session
  const turn = 3
  for (let step = 1; step <= 6; step++) {
    if (step > 1) {
      session.append('step/end', { turn, step: step - 1 })
      session.append('step/start', { turn, step })
    }
    const callId = ToolCallId(`build-${String(step)}`)
    const args = JSON.stringify({ command: 'echo test', description: `Build phase ${String(step)}` })
    session.append('assistant/message', { turn, step, stream: [], message: createAssistantMessage({
      content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: args }],
      source: { provider: 'fixture', model: 'fixture' },
    }) }, { surfaceOp: 'append' })
    const call = session.append('tool/call', { turn, step, callId, name: 'bash', arguments: args })
    session.append('tool/result', { turn, step, message: createToolResultMessage({
      callId, content: [{ type: 'text', text: 'line of output\n'.repeat(6_000) }], isError: false,
    }) }, { sourceEventSeqs: [call.seq], surfaceOp: 'append' })
  }
  const last = page.getByText('Build phase 6', { exact: true })
  await last.waitFor()
  const requests: number[] = []
  let rejectNextPage = false
  const release = Promise.withResolvers<undefined>()
  await page.route(/\/api\/session\.history(?:\?.*)?$/u, async (route) => {
    const { payload } = route.request().postDataJSON() as { payload: { sessionId: string; beforeSeq?: number } }
    if (payload.sessionId === MAIN && payload.beforeSeq !== undefined) {
      requests.push(payload.beforeSeq)
      if (rejectNextPage) {
        rejectNextPage = false
        await route.fulfill({ status: 503, body: 'Temporarily unavailable' })
        return
      }
      await release.promise
    }
    await route.continue()
  })
  const preview = page.locator('[data-history-context]')
  const clock = page.locator('[data-running-elapsed]')
  const load = page.getByRole('button', { name: 'Load this turn', exact: true })
  const warningStart = log.warnings.length
  try {
    await page.reload()
    acknowledgeReloadConnectionLoss(log, warningStart)
    await preview.getByText(prompt, { exact: true }).waitFor()
    await preview.getByText('Finished 2', { exact: true }).waitFor()
    await last.waitFor()
    await clock.waitFor()
    await expect.poll(() => requests.length).toBe(1)
  } finally {
    release.resolve(undefined)
  }
  await load.waitFor()
  expect(requests).toHaveLength(1)
  expect(new Set(requests).size).toBe(requests.length)
  const autoCount = requests.length
  const snapshot = await captureStableAria(page, '[data-history-context]', scaffold.workspaceCwd)
  await select(page, OTHER)
  await page.getByText('Finished 1', { exact: true }).waitFor()
  await select(page, MAIN)
  await load.waitFor()
  await last.waitFor()
  expect(await preview.getByText(prompt).count()).toBe(1)
  expect(requests).toHaveLength(autoCount)
  await page.setViewportSize({ width: 760, height: 900 })
  await page.getByRole('button', { name: 'Stop generating', exact: true }).click()
  await settled
  await clock.waitFor({ state: 'detached' })
  await preview.getByText(prompt, { exact: true }).waitFor()
  await preview.getByText('Finished 2', { exact: true }).waitFor()
  const completed = await captureStableAria(page, '[data-history-context]', scaffold.workspaceCwd)
  const control = await load.ariaSnapshot()
  rejectNextPage = true
  await load.click()
  const retry = page.getByRole('button', { name: 'Retry', exact: true })
  await retry.waitFor()
  expect(await last.isVisible()).toBe(true)
  expect(await preview.getByText(prompt).isVisible()).toBe(true)
  const failedControl = await retry.ariaSnapshot()
  await retry.click()
  await preview.waitFor({ state: 'detached' })
  await page.getByText('Build phase 1', { exact: true }).waitFor()
  expect(requests.length).toBeGreaterThan(autoCount + 1)
  expect(requests[autoCount + 1]).toBe(requests[autoCount])
  const flow = page.locator('[data-chat-flow]').first()
  for (const text of [prompt, 'Finished 2', 'Build phase 6']) {
    const row = flow.getByText(text, { exact: true })
    await row.waitFor()
    expect(await row.count()).toBe(1)
  }
  expect(await clock.isVisible()).toBe(false)
  expect(await preview.count()).toBe(0)
  expect(log).toEqual({ pageErrors: [], warnings: [] })
  const expected = fileURLToPath(new URL('./snapshots/conversation-elapsed/reentry.expected.md', import.meta.url))
  await compareOrRefreshGolden(expected, [snapshot, completed, control, failedControl].join('\n'), MODE)
})
