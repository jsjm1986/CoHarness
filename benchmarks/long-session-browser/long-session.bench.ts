/** Required browser budgets for opening, paging and continuing synthetic long history. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { chromium, type Page, type CDPSession, type Locator } from 'playwright'
import { expect, it } from 'vitest'
import { launchWebScaffold, seedSession, watchConsole, webSnapshotMode } from '../../apps/web/tests/scaffold.ts'
import { newEnglishPage } from '../../apps/web/tests/support.ts'
import { ciTimeBudget, PERFORMANCE_BUDGET_HEADROOM } from '../support/calibration.ts'
import { HISTORY_TURNS, SESSION_ID, FIRST, DONE, DELTAS, PACE_MS, syntheticHistory, syntheticReply, syntheticCodeReply } from './synthetic-history.ts'

const SAMPLES = 3
const TAIL = '[data-chat-flow-key^="9:turn-tail"]'
const REFERENCE = { open: 200, page: 260, trajectory: 160, first: 1100, streamTask: 1800, input: 500, streamWall: 1000 }
const EXPECTED_OPEN_CI_MS = 1000
const EXPECTED_PAGE_CI_MS = 1050
const EXPECTED_TRAJECTORY_CI_MS = 1100
const EXPECTED_FIRST_CI_MS = 3400
const EXPECTED_STREAM_TASK_CI_MS = 5500
const OPEN_BUDGET_MS = Math.ceil(EXPECTED_OPEN_CI_MS * PERFORMANCE_BUDGET_HEADROOM)
const PAGE_BUDGET_MS = Math.ceil(EXPECTED_PAGE_CI_MS * PERFORMANCE_BUDGET_HEADROOM)
const TRAJECTORY_BUDGET_MS = Math.ceil(EXPECTED_TRAJECTORY_CI_MS * PERFORMANCE_BUDGET_HEADROOM)
const FIRST_BUDGET_MS = Math.ceil(EXPECTED_FIRST_CI_MS * PERFORMANCE_BUDGET_HEADROOM)
const STREAM_TASK_BUDGET_MS = Math.ceil(EXPECTED_STREAM_TASK_CI_MS * PERFORMANCE_BUDGET_HEADROOM)

async function painted(page: Page): Promise<void> {
  // Two rAF callbacks include a rendering opportunity, not a GPU presentation timestamp.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
}

async function measure(page: Page, action: () => Promise<void>): Promise<number> {
  const start = performance.now()
  await action()
  await painted(page)
  return performance.now() - start
}

async function taskMs(cdp: CDPSession): Promise<number> {
  const result = await cdp.send('Performance.getMetrics')
  const metric = result.metrics.find(metric => metric.name === 'TaskDuration')
  if (metric === undefined) throw new Error('Chromium TaskDuration missing')
  return metric.value * 1000
}

function median(values: number[]): number {
  return values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!
}

function expectEndpointWithinBudget(value: number, budget: number): void {
  expect(value).toBeLessThanOrEqual(budget)
}

async function waitForStreamInput(observed: Promise<void>, timeoutMs: number): Promise<void> {
  const deadline = Promise.withResolvers<never>()
  const timer = setTimeout(() => deadline.reject(new Error('Timed out waiting for the in-stream composer input')), timeoutMs)
  try {
    await Promise.race([observed, deadline.promise])
  } finally {
    clearTimeout(timer)
  }
}

function expectInputOverlap(value: boolean): void {
  expect(value).toBe(true)
}

async function waitForReplyMarker(page: Page, marker: string, timeout = 30000) {
  return page.waitForFunction(({ marker, first, done }) => {
    const reply = Array.from(document.querySelectorAll('[data-chat-flow-kind="assistant-step"]')).at(-1)
    if (!reply) return false
    const text = document.createTreeWalker(reply, NodeFilter.SHOW_TEXT)
    let node: Node | null
    while ((node = text.nextNode())) {
      if (!node.textContent?.includes(marker) || !node.parentElement?.checkVisibility({ checkVisibilityCSS: true })) continue
      const composer = Array.from(document.querySelectorAll('textarea:not([disabled])')).at(-1)
      const transcript = reply.textContent ?? ''
      return { atMs: window.performance.now(), focused: document.activeElement === composer, first: transcript.includes(first), done: transcript.includes(done) }
    }
    return false
  }, { marker, first: FIRST, done: DONE }, { polling: 'raf', timeout })
}

interface InputEcho {
  value: string
  mirror: string | null
  focused: boolean
  selection: readonly [number, number]
  trustedKey: boolean | null
  eventDelayMs: number
  keyToInputMs: number | null
  inputToDomMs: number
  domToFrameMs: number
}

async function watchInputOverlap(composer: Locator, echo?: { value: string; key?: string }): Promise<void> {
  await composer.evaluate((element, markers) => {
    const field = element as HTMLTextAreaElement
    for (const attr of ['witness', 'overlap', 'timing', 'echo']) field.removeAttribute('data-benchmark-input-' + attr)
    let keyAt: number | null = null
    let keyStamp: number | null = null
    let trustedKey: boolean | null = null
    const keydown = (event: KeyboardEvent): void => {
      if (event.key !== markers.echo?.key) return
      keyAt = window.performance.now()
      keyStamp = event.timeStamp
      trustedKey = event.isTrusted
    }
    if (markers.echo?.key !== undefined) field.addEventListener('keydown', keydown)
    field.addEventListener('input', (event) => {
      const at = window.performance.now()
      field.removeEventListener('keydown', keydown)
      const transcript = Array.from(document.querySelectorAll('[data-chat-flow-kind="assistant-step"]')).at(-1)?.textContent ?? ''
      field.setAttribute('data-benchmark-input-overlap', String(event.isTrusted && transcript.includes(markers.first) && !transcript.includes(markers.done)))
      field.setAttribute('data-benchmark-input-witness', JSON.stringify({ trusted: event.isTrusted, first: transcript.includes(markers.first), done: transcript.includes(markers.done) }))
      field.setAttribute('data-benchmark-input-timing', JSON.stringify({ atMs: at, eventAtMs: event.timeStamp, focused: document.activeElement === field }))
      const expected = markers.echo?.value
      if (expected === undefined) return
      let observed = false
      const observer = new MutationObserver(observe)
      function observe(): void {
        if (observed || field.textContent !== expected) return
        observed = true
        observer.disconnect()
        const domAt = window.performance.now()
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const result: InputEcho = {
            value: field.value, mirror: field.textContent, focused: document.activeElement === field,
            selection: [field.selectionStart, field.selectionEnd], trustedKey,
            eventDelayMs: keyAt !== null && keyStamp !== null ? keyAt - keyStamp : at - event.timeStamp,
            keyToInputMs: keyAt === null ? null : at - keyAt,
            inputToDomMs: domAt - at, domToFrameMs: window.performance.now() - domAt,
          }
          field.setAttribute('data-benchmark-input-echo', JSON.stringify(result))
        }))
      }
      observer.observe(field, { childList: true, characterData: true, subtree: true })
      queueMicrotask(observe)
    }, { once: true })
  }, { first: FIRST, done: DONE, echo })
}

async function readInputEcho(composer: Locator, expected: string, trustedKey: boolean | null): Promise<InputEcho> {
  const attribute = 'data-benchmark-input-echo'
  await expect.poll(() => composer.getAttribute(attribute), { timeout: 10_000 }).not.toBeNull()
  const observation = JSON.parse((await composer.getAttribute(attribute))!) as InputEcho
  expect(observation).toMatchObject({
    value: expected, mirror: expected, focused: true, selection: [expected.length, expected.length], trustedKey,
  })
  return observation
}

it('releases the final reply delta after the input probe and times out a missing probe', async () => {
  const observed = Promise.withResolvers<void>()
  const ready = waitForStreamInput(observed.promise, 30_000)
  observed.resolve()
  await expect(ready).resolves.toBeUndefined()
  const missing = Promise.withResolvers<void>()
  await expect(waitForStreamInput(missing.promise, 0)).rejects.toThrow('in-stream composer input')
})

it('accepts recorded hosted open samples and rejects slower endpoints', () => {
  for (const value of [681.276514, 541.051233]) {
    expect(() => expectEndpointWithinBudget(value, ciTimeBudget(REFERENCE.open))).toThrow()
    expectEndpointWithinBudget(value, OPEN_BUDGET_MS)
  }
  const repeatedMedian = median([875.306861, 1083.683529, 814.700998])
  expect(repeatedMedian).toBe(875.306861)
  expect(() => expectEndpointWithinBudget(repeatedMedian, ciTimeBudget(REFERENCE.open))).toThrow()
  expect(() => expectEndpointWithinBudget(repeatedMedian, 875)).toThrow()
  expectEndpointWithinBudget(repeatedMedian, OPEN_BUDGET_MS)
  expect(OPEN_BUDGET_MS).toBe(1250)
  expect(() => expectEndpointWithinBudget(OPEN_BUDGET_MS + 1, OPEN_BUDGET_MS)).toThrow()
  expect(() => expectEndpointWithinBudget(2000, OPEN_BUDGET_MS)).toThrow()
})

it('accepts recorded hosted paging and Trajectory medians and rejects slower endpoints', () => {
  const endpoints = [
    { samples: [843.941625, 672.834329, 684.461818], reference: REFERENCE.page, budget: PAGE_BUDGET_MS, expectedBudget: 1313 },
    { samples: [605.788061, 367.754027, 485.931656], reference: REFERENCE.trajectory, budget: TRAJECTORY_BUDGET_MS, expectedBudget: 1375 },
    { samples: [630.843184, 418.578099, 635.550009], reference: REFERENCE.trajectory, budget: TRAJECTORY_BUDGET_MS, expectedBudget: 1375 },
    { samples: [658.402183, 664.735862, 596.868403], reference: REFERENCE.trajectory, budget: TRAJECTORY_BUDGET_MS, expectedBudget: 1375 },
  ]
  for (const { samples, reference, budget, expectedBudget } of endpoints) {
    const value = median(samples)
    expect(() => expectEndpointWithinBudget(value, ciTimeBudget(reference))).toThrow()
    expectEndpointWithinBudget(value, budget)
    expect(budget).toBe(expectedBudget)
    expect(() => expectEndpointWithinBudget(budget + 1, budget)).toThrow()
  }
})

it('waits for visible marker text in the latest Assistant step', async () => {
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    await page.setContent(`<div data-chat-flow-kind="assistant-step">${FIRST}</div><div data-chat-flow-kind="assistant-step"><span style="visibility:hidden">${FIRST}</span></div>`)
    await expect(waitForReplyMarker(page, FIRST, 100)).rejects.toThrow('Timeout')
    await page.locator('span').evaluate(element => { element.style.visibility = 'visible' })
    const observation = await waitForReplyMarker(page, FIRST)
    expect(await observation.jsonValue()).toMatchObject({ first: true, done: false })
    await observation.dispose()
    await expect(waitForReplyMarker(page, DONE, 100)).rejects.toThrow('Timeout')
  } finally {
    await browser.close()
  }
})

it.each([
  { workload: 'plain-text continuation', turns: HISTORY_TURNS, fence: undefined },
  { workload: '16 KiB code fence', turns: 24, fence: syntheticCodeReply() },
])('opens, pages, navigates and streams a $workload', async ({ workload, turns, fence }) => {
  const deltaCount = fence?.deltas.length ?? DELTAS
  if (webSnapshotMode() !== 'replay') throw new Error('browser benchmarks require keyless replay mode')
  const samples: { startup: number; returnToChat: number; open: number; page: number; trajectory: number; first: number; streamTask: number; streamWall: number; input: number; inputOverlapped: boolean; heapMb: number; nodes: number }[] = []
  for (let sample = 0; sample < SAMPLES; sample++) {
    const failures: unknown[] = []
    const root = await mkdtemp(join(tmpdir(), 'dsh-browser-benchmark-'))
    try {
      const replayOverride = join(root, 'reply.json')
      await writeFile(replayOverride, JSON.stringify([{ kind: 'chunks', chunks: syntheticReply(fence?.deltas) }]))
      const scaffold = await launchWebScaffold({ replayFixture: join(root, 'override-only.jsonl'), replayOverride, paceMs: PACE_MS, replayContextWindow: 10000000 })
      const inputObserved = Promise.withResolvers<undefined>()
      let completionHoldMs = 0
      let releasedFinalDelta = false
      let finishReason: string | undefined
      // Keep the fixture stream open until Chromium has delivered the trusted input probe.
      const stopProbe = scaffold.ctx.on('llm/stream', async function* (_options, next) {
        let textDeltas = 0
        for await (const chunk of next()) {
          if (chunk.type === 'text-delta') textDeltas++
          if (chunk.type === 'text-delta' && textDeltas === deltaCount) {
            const heldAt = performance.now()
            await waitForStreamInput(inputObserved.promise, 30_000)
            releasedFinalDelta = true
            completionHoldMs = performance.now() - heldAt
          }
          if (chunk.type === 'finish') finishReason = chunk.reason.kind
          yield chunk
        }
      }, { global: true, prepend: true })
      try {
        const history = syntheticHistory(turns)
        await seedSession(scaffold, history, SESSION_ID)
        console.log(JSON.stringify({ benchmark: 'long-session-browser/fixture', bytes: Buffer.byteLength(history) }))
        const browser = await chromium.launch({ headless: true })
        try {
          const page = await newEnglishPage(browser)
          const consoleWatch = watchConsole(page)
          page.setDefaultTimeout(30000)
          const startup = await measure(page, async () => {
            await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
            await page.waitForSelector('[class*="frame"]')
            await page.getByRole('treeitem').first().waitFor()
          })
          expect(new URL(page.url()).origin).toBe(scaffold.baseUrl)
          console.log(JSON.stringify({ benchmark: 'long-session-browser/server', url: scaffold.baseUrl, browser: browser.version(), sample }))
          await page.waitForSelector('[class*="frame"]')
          await page.getByRole('treeitem').first().click()
          const result = page.getByRole('treeitem').nth(1)
          await result.waitFor()
          const open = await measure(page, async () => {
            await result.click()
            await page.locator(TAIL).last().waitFor()
            await page.locator('textarea:enabled').last().waitFor()
          })
          const pages: number[] = []
          const initialTurns = await page.locator(TAIL).count()
          expect(initialTurns).toBeGreaterThan(0)
          expect(initialTurns).toBeLessThan(turns)
          let count = initialTurns
          while (count < turns) {
            // The final page lands while the tail count still reads mid-append:
            // hasMore then unmounts the control before the DOM finishes growing,
            // so settle for either the control or the complete history first.
            await page.waitForFunction(
              ({ selector, total }) => document.querySelectorAll(selector).length >= total
                || Array.from(document.querySelectorAll('button')).some(button => button.textContent?.trim() === 'Load earlier'),
              { selector: TAIL, total: turns },
            )
            count = await page.locator(TAIL).count()
            if (count >= turns) break
            pages.push(await measure(page, async () => {
              await page.getByRole('button', { name: 'Load earlier', exact: true }).click({ force: true })
              await page.waitForFunction(({ selector, previous }) => document.querySelectorAll(selector).length > previous, { selector: TAIL, previous: count })
            }))
            count = await page.locator(TAIL).count()
          }
          const trajectory = await measure(page, async () => {
            await page.getByRole('tab', { name: 'Trajectory', exact: true }).click()
            await page.getByRole('searchbox', { name: 'Search trajectory', exact: true }).waitFor()
            await page.getByRole('row').last().waitFor()
          })
          const returnToChat = await measure(page, async () => {
            await page.getByRole('tab', { name: 'Chat', exact: true }).click()
            await page.waitForFunction(({ selector, expected }) => document.querySelectorAll(selector).length === expected, { selector: TAIL, expected: turns })
          })
          const composer = page.locator('textarea:enabled').last()
          await composer.fill('Continue the synthetic review and summarize the validation. '.repeat(30))
          const cdp = await page.context().newCDPSession(page)
          await cdp.send('Performance.enable')
          const beforeTask = await taskMs(cdp)
          const settled = scaffold.whenTurnSettled(60000).then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error }),
          )
          const draft = 'next synthetic question'
          await watchInputOverlap(composer, { value: draft })
          const started = performance.now()
          await page.keyboard.press('Enter')
          const firstMarker = await waitForReplyMarker(page, FIRST)
          const first = performance.now() - started
          // Keep focus across submission; mouse actionability must not delay the input probe.
          // insertText delivers the probe in one trusted input event: per-keypress
          // driver roundtrips measure CDP wire latency under stream load, not the
          // composer's echo latency this budget guards.
          if (fence !== undefined) await (await waitForReplyMarker(page, fence.inputMarker)).dispose()
          const input = await measure(page, async () => {
            await page.keyboard.insertText(draft)
            await expect.poll(() => composer.textContent()).toBe(draft)
          })
          const inputOverlapped = await composer.getAttribute('data-benchmark-input-overlap') === 'true'
          const firstObservation = await firstMarker.jsonValue()
          await firstMarker.dispose()
          console.log(JSON.stringify({ benchmark: 'long-session-browser/input', sample, first, input, firstObservation, witness: await composer.getAttribute('data-benchmark-input-witness'), inputTiming: await composer.getAttribute('data-benchmark-input-timing') }))
          expectInputOverlap(inputOverlapped)
          const primaryEcho = await readInputEcho(composer, draft, null)
          let replacementEcho: InputEcho | undefined
          if (fence !== undefined) {
            await page.keyboard.press('Shift+ArrowLeft')
            await page.keyboard.press('Shift+ArrowLeft')
            await (await waitForReplyMarker(page, fence.selectionMarker)).dispose()
            expect(await composer.evaluate((element) => {
              const field = element as HTMLTextAreaElement
              return [field.value, document.activeElement === field, field.selectionStart, field.selectionEnd]
            })).toEqual([draft, true, draft.length - 2, draft.length])
            const replacement = draft.slice(0, -2) + 'x'
            await watchInputOverlap(composer, { value: replacement, key: 'x' })
            await page.keyboard.press('x')
            replacementEcho = await readInputEcho(composer, replacement, true)
            expectInputOverlap(await composer.getAttribute('data-benchmark-input-overlap') === 'true')
          }
          inputObserved.resolve(undefined)
          console.log(JSON.stringify({ benchmark: 'long-session-browser/input-render', workload, sample, primaryEcho, replacementEcho }))
          await (await waitForReplyMarker(page, DONE)).dispose()
          const settlement = await settled
          if (!settlement.ok) throw settlement.error
          expect(releasedFinalDelta).toBe(true)
          expect(finishReason).toBe('stop')
          await page.waitForFunction(({ selector, expected }) => document.querySelectorAll(selector).length === expected, { selector: TAIL, expected: turns + 1 })
          await painted(page)
          const streamWall = performance.now() - started - completionHoldMs
          const streamTask = await taskMs(cdp) - beforeTask
          if (fence !== undefined) {
            const code = page.locator('[data-chat-flow-kind="assistant-step"]').last().locator('[data-code-block-content] pre')
            expect(await code.textContent()).toBe(fence.code)
          }
          await cdp.send('HeapProfiler.collectGarbage')
          const metrics = (await cdp.send('Performance.getMetrics')).metrics
          const heap = metrics.find(metric => metric.name === 'JSHeapUsedSize')
          if (heap === undefined) throw new Error('Chromium heap metric missing')
          samples.push({ startup, returnToChat, open, page: Math.max(...pages), trajectory, first, streamTask, streamWall, input, inputOverlapped, heapMb: heap.value / 1048576, nodes: await page.locator('*').count() })
          console.log(JSON.stringify({ benchmark: 'long-session-browser/sample', sample, initialTurns, pages, completionHoldMs, ...samples.at(-1) }))
          await watchInputOverlap(composer)
          await composer.click()
          await page.keyboard.type('!')
          const lateInputOverlapped = await composer.getAttribute('data-benchmark-input-overlap') === 'true'
          expect(await composer.getAttribute('data-benchmark-input-witness')).toBe(JSON.stringify({ trusted: true, first: true, done: true }))
          expect(() => expectInputOverlap(lateInputOverlapped)).toThrow()
          expect(consoleWatch.pageErrors).toEqual([])
          expect(consoleWatch.warnings).toEqual([])
        } catch (error) { failures.push(error) } finally {
          await browser.close().catch((error: unknown) => failures.push(error))
        }
      } catch (error) { failures.push(error) } finally {
        inputObserved.resolve(undefined)
        stopProbe()
        await scaffold.close().catch((error: unknown) => failures.push(error))
      }
    } catch (error) { failures.push(error) } finally {
      await rm(root, { recursive: true, force: true }).catch((error: unknown) => failures.push(error))
    }
    if (failures.length > 0) throw new AggregateError(failures, 'browser benchmark failed')
  }
  const aggregate = Object.fromEntries(Object.keys(REFERENCE).map(key => [key, median(samples.map(sample => sample[key as keyof typeof REFERENCE]))]))
  const budgets: Record<string, number> = {
    ...Object.fromEntries(Object.entries(REFERENCE).map(([key, value]) => [key, ciTimeBudget(value) + (key === 'streamWall' ? (deltaCount + 4) * PACE_MS : 0)])),
    open: OPEN_BUDGET_MS, page: PAGE_BUDGET_MS, trajectory: TRAJECTORY_BUDGET_MS, first: FIRST_BUDGET_MS, streamTask: STREAM_TASK_BUDGET_MS,
  }
  console.log(JSON.stringify({ benchmark: 'long-session-browser/diagnostic', startup: median(samples.map(sample => sample.startup)), returnToChat: median(samples.map(sample => sample.returnToChat)) }))
  console.log(JSON.stringify({ benchmark: 'long-session-browser/median', workload, turns, deltas: deltaCount, paceMs: PACE_MS, samples, aggregate, referenceMs: REFERENCE, expectedOpenCiMs: EXPECTED_OPEN_CI_MS, expectedPageCiMs: EXPECTED_PAGE_CI_MS, expectedTrajectoryCiMs: EXPECTED_TRAJECTORY_CI_MS, expectedFirstCiMs: EXPECTED_FIRST_CI_MS, expectedStreamTaskCiMs: EXPECTED_STREAM_TASK_CI_MS, budgets }))
  for (const [key, value] of Object.entries(aggregate)) expectEndpointWithinBudget(value, budgets[key]!)
})
