// Real Web composition and transport, with recorded LLM streams for keyless
// concurrency/approval coverage and measured pane layouts. Workspaces and Sessions are created through
// their production actions; the workbench receives no fixture-only UI state.
import { nativeTabKey, responsiveBrowser, responsiveBrowserName } from './responsive-browser.ts'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page, Locator, Request } from 'playwright'

import { afterEach, describe, expect, it, onTestFailed, onTestFinished } from 'vitest'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { deriveReplayScript, parseSessionLog } from '@deepseek-ai/dsh-llm-replay'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-userdoc'
import { pdfResourceFixture } from '../../../packages/client/ui-workbench/tests/pdf-resource-fixture.ts'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden,
  fixtureUserPrompts, launchWebScaffold, seedSession, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { openDefaultWorkbench, saveFailureShot } from './support.ts'
import { auditWorkflowState, newWorkflowPage, workflowMatrixEnabled } from './workflow-responsive-state.ts'
import { auditResponsiveControl } from './responsive-controls.ts'

const APPROVAL = fileURLToPath(new URL('./snapshots/approval-composer/session.jsonl', import.meta.url))
const REPLY = fileURLToPath(new URL('./snapshots/live-interactions/session.jsonl', import.meta.url))
const SEED = fileURLToPath(new URL('./snapshots/seeded-history/seed.jsonl', import.meta.url))
const PROVIDERS = fileURLToPath(new URL('./snapshots/plan-narrow-viewport/session.jsonl', import.meta.url))
const SNAPSHOTS = fileURLToPath(new URL('./snapshots/workbench', import.meta.url))
const SELECTION_EXPECTED_DIR = fileURLToPath(new URL('./expected/workbench', import.meta.url))
const TRACK_EXPECTED_DIR = join(SELECTION_EXPECTED_DIR, 'track-fill')
const POINTER_EXPECTED_DIR = join(SELECTION_EXPECTED_DIR, 'tab-pointer')
const MODE = webSnapshotMode()
const TRACK_SCENARIOS = [
  { name: 'preview-equal', count: 2, width: 1567, mode: 'preview', unequal: false },
  { name: 'preview-unequal', count: 2, width: 1567, mode: 'preview', unequal: true },
  { name: 'phone-unequal', count: 2, width: 1567, mode: 'phone', unequal: true },
  { name: 'horizontal-three', count: 3, width: 1920, mode: 'horizontal', unequal: false },
  { name: 'horizontal-four-unequal', count: 4, width: 2160, mode: 'horizontal', unequal: true },
  { name: 'collapsed-neighbor-unequal', count: 2, width: 1567, mode: 'collapsed', unequal: true },
] as const

/** Submit through one explicit pane's existing composer. */
async function prompt(pane: Locator, text: string): Promise<void> {
  const input = pane.locator('textarea').first()
  await input.fill(text)
  await input.press('Enter')
}

/** Keep capacity outside the name and action hit areas, including long saved names. */
async function expectWorkbenchToolbarAllocation(toolbar: Locator): Promise<void> {
  const metrics = await toolbar.evaluate((node) => {
    const name = node.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')
    const capacity = node.querySelector<HTMLElement>('[role="img"]')
    if (name === null || capacity === null) throw new Error('Workbench name or capacity is missing')
    const count = capacity.getBoundingClientRect()
    const trigger = name.getBoundingClientRect()
    const group = capacity.parentElement?.getBoundingClientRect()
    if (group === undefined) throw new Error('Workbench name group is missing')
    const peers = [...node.querySelectorAll<HTMLButtonElement>('button')]
      .filter(button => button !== name && button.getAttribute('role') !== 'tab')
      .map(button => button.getBoundingClientRect())
    return {
      gap: count.left - trigger.right,
      capacityOverflow: count.right - group.right,
      countVisible: count.width > 0 && capacity.clientWidth >= capacity.scrollWidth,
      overlapsAction: peers.some(box => box.width > 0 && box.height > 0 &&
        box.left < count.right && box.right > count.left && box.top < count.bottom && box.bottom > count.top),
    }
  })
  expect(metrics.gap).toBeGreaterThanOrEqual(0)
  expect(metrics.capacityOverflow).toBeLessThanOrEqual(1)
  expect(metrics.countVisible).toBe(true)
  expect(metrics.overlapsAction).toBe(false)
}

/** Observe one private page's tab input without changing focus or event delivery. */
async function traceWorkbenchTabs(page: Page, scenario: string) {
  const trace = await page.evaluateHandle((name) => {
    const root = document.querySelector<HTMLElement>('[data-workbench]')
    if (root === null) throw new Error('Workbench trace has no mounted root')
    const describeElement = (target: EventTarget | null | undefined) => target instanceof Element ? {
      tag: target.tagName, role: target.getAttribute('role'), label: target.getAttribute('aria-label'),
      text: target.textContent?.slice(0, 120), pane: target.closest('[data-session-pane]')?.getAttribute('data-session-pane'),
    } : null
    const snapshot = () => {
      const toolbar = root.querySelector('[data-workbench-toolbar]')
      const tabs = [...(toolbar?.querySelectorAll('[role="tab"]') ?? [])]
      const strip = tabs[0]?.parentElement
      const bounds = strip?.getBoundingClientRect()
      return {
        focus: describeElement(document.activeElement),
        dialogs: [...document.querySelectorAll('[role="dialog"]')].map(dialog => dialog.getAttribute('aria-label')),
        panes: [...root.querySelectorAll('[data-session-pane]')].map(pane => ({
          id: pane.getAttribute('data-session-pane'), active: pane.hasAttribute('data-active'),
        })),
        tabs: tabs.map(tab => ({ selected: tab.getAttribute('aria-selected'), text: tab.textContent })),
        strip: strip === undefined || strip === null || bounds === undefined ? null : {
          left: bounds.left, right: bounds.right, width: bounds.width,
          clientWidth: strip.clientWidth, scrollWidth: strip.scrollWidth, scrollLeft: strip.scrollLeft,
        },
      }
    }
    const rows: Record<string, unknown>[] = []
    let dropped = 0
    const record = (kind: string, event?: Event, changes?: Record<string, unknown>[]): void => {
      if (rows.length >= 256) { dropped += 1; return }
      rows.push({
        sequence: rows.length, time: performance.now(), kind, trusted: event?.isTrusted,
        target: describeElement(event?.target), phase: event?.eventPhase,
        relatedTarget: event instanceof FocusEvent ? describeElement(event.relatedTarget) : undefined,
        pointer: event instanceof MouseEvent ? {
          x: event.clientX, y: event.clientY, hit: describeElement(document.elementFromPoint(event.clientX, event.clientY)),
        } : undefined,
        state: snapshot(), changes,
      })
    }
    const capture = (event: Event): void => {
      if (event.target instanceof Element && event.target.closest('[data-workbench], [role="dialog"]') !== null) {
        record(`capture:${event.type}`, event)
      }
    }
    const bubble = (event: Event): void => {
      if (event.target instanceof Element && event.target.closest('[data-workbench], [role="dialog"]') !== null) {
        record(`bubble:${event.type}`, event)
      }
    }
    const events = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'focusin', 'focusout', 'scroll']
    for (const event of events) document.addEventListener(event, capture, true)
    document.addEventListener('click', bubble)
    document.addEventListener('focusin', bubble)
    let previous = JSON.stringify(snapshot())
    const observer = new MutationObserver((mutations) => {
      // A saturated trace stops observing: each further callback would still
      // stringify the whole pane snapshot per delivery, which pins the page's
      // main thread during a layout burst and starves the harness-side
      // evaluate that stop() depends on.
      if (rows.length >= 256) { dropped += mutations.length; observer.disconnect(); return }
      const next = JSON.stringify(snapshot())
      const changes: Record<string, unknown>[] = []
      for (const mutation of mutations) {
        if (mutation.type === 'attributes' && mutation.target instanceof Element) {
          changes.push({ type: 'attribute', target: describeElement(mutation.target),
            name: mutation.attributeName, before: mutation.oldValue,
            after: mutation.attributeName === null ? null : mutation.target.getAttribute(mutation.attributeName) })
        } else if (mutation.type === 'childList') {
          const paneIds = (nodes: NodeList) => [...nodes].flatMap(node => node instanceof Element
            ? [node, ...node.querySelectorAll('[data-session-pane]')]
              .filter(element => element.hasAttribute('data-session-pane')).map(element => element.getAttribute('data-session-pane'))
            : [])
          const added = paneIds(mutation.addedNodes)
          const removed = paneIds(mutation.removedNodes)
          if (added.length > 0 || removed.length > 0) changes.push({ type: 'panes', added, removed })
        }
      }
      if (changes.length > 32) dropped += changes.length - 32
      if (next !== previous || changes.length > 0) { previous = next; record('mutation', undefined, changes.slice(0, 32)) }
    })
    observer.observe(root, {
      subtree: true, childList: true, attributes: true, attributeOldValue: true,
      attributeFilter: ['aria-selected', 'data-active', 'data-session-pane', 'data-tabbed'],
    })
    record('trace-start')
    return {
      mark: (stage: string) => { record(stage) },
      stop: () => {
        observer.disconnect()
        for (const event of events) document.removeEventListener(event, capture, true)
        document.removeEventListener('click', bubble)
        document.removeEventListener('focusin', bubble)
        record('trace-stop')
        return { scenario: name, rows, dropped }
      },
    }
  }, scenario)
  // A page evaluate has no built-in deadline: when the renderer's main thread
  // stops answering, the suite would otherwise sit silent until the job-level
  // timeout kills it with no failing-test report.
  const TRACE_EVALUATE_BUDGET_MS = 15_000
  const evaluated = async <T>(pending: Promise<T>, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Workbench tab trace ${label} exceeded ${String(TRACE_EVALUATE_BUDGET_MS)} ms — the page main thread did not answer`))
      }, TRACE_EVALUATE_BUDGET_MS)
    })
    try {
      return await Promise.race([pending, deadline])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      // The losing evaluate may still reject after the race decided.
      pending.catch(() => {})
    }
  }
  return {
    mark: async (stage: string): Promise<void> => {
      await evaluated(trace.evaluate((owned, value) => { owned.mark(value) }, stage), 'mark')
    },
    stop: async (): Promise<void> => {
      try {
        const result = await evaluated(trace.evaluate(owned => owned.stop()), 'stop')
        console.info('[workbench-tab-trace]', JSON.stringify(result))
        expect(result.dropped, 'Workbench pointer trace exceeded its owned event bound').toBe(0)
      } finally {
        // Best-effort release: a wedged page makes this the same dead channel,
        // and the browser teardown collects the handle either way.
        await evaluated(trace.dispose(), 'dispose').catch(() => {})
      }
    },
  }
}

describe('web: Cordis Workspace workbench', () => {
  let scaffold: WebScaffold | undefined
  let browser: Browser | undefined
  let page: Page
  let releaseStartupHistory: (() => void) | undefined
  afterEach(async () => {
    releaseStartupHistory?.()
    releaseStartupHistory = undefined
    const failures: unknown[] = []
    await browser?.close().catch((error: unknown) => failures.push(error))
    await scaffold?.close().catch((error: unknown) => failures.push(error))
    browser = undefined
    scaffold = undefined
    if (failures.length > 0) throw new AggregateError(failures, 'Workbench fixture teardown failed')
  })

  it.skipIf(MODE === 'record')('renames a named workbench without changing its pane or cancelling draft edits', async () => {
    scaffold = await launchWebScaffold({ workbench: true, openInApp: false, replayFixture: PROVIDERS, replayProvidersOnly: true })
    const runtime = scaffold
    const path = join(runtime.workspaceCwd, 'rename-owner')
    await mkdir(path)
    const workspace = await runtime.ctx.workspaceRegistry.create(path)
    const session = await seedSession(runtime, await readFile(SEED, 'utf8'), 'workbench-rename-owner', undefined, path)
    await workspace.attachSession(session)
    await runtime.ctx.agents.resume({ resumeSessionId: session, setup: ctx => runtime.ctx.agentPresets.mount(ctx).then(() => undefined) })
    browser = await responsiveBrowser.launch()
    page = await newWorkflowPage(browser)
    const tripwire = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'workbench-rename'))
    await page.goto(runtime.authenticatedUrl, { waitUntil: 'load' })
    const toolbar = page.locator('[data-workbench-toolbar]')
    const caption = toolbar.getByRole('button', { name: 'Select workbench', exact: true })
    const activate = async (control: Locator): Promise<void> => {
      if (workflowMatrixEnabled) await control.tap()
      else await control.click()
    }
    await activate(caption)
    await activate(page.getByRole('menuitem', { name: 'New workbench', exact: true }))
    const create = page.getByRole('dialog', { name: 'New workbench', exact: true })
    await create.getByRole('textbox', { name: 'Workbench name', exact: true }).fill('Rename baseline')
    await activate(create.getByRole('button', { name: 'Confirm', exact: true }))
    await create.waitFor({ state: 'hidden' })
    await activate(toolbar.getByRole('button', { name: 'Add conversation', exact: true }))
    const picker = page.getByRole('dialog', { name: 'Add conversation', exact: true })
    await activate(picker.getByRole('button').filter({ hasText: 'rename-owner' }).first())
    await picker.waitFor({ state: 'hidden' })
    const pane = page.locator('[data-session-pane]')
    await expect.poll(() => pane.count()).toBe(1)
    const paneId = await pane.getAttribute('data-session-pane')
    const draft = pane.locator('textarea:enabled').first()
    await draft.fill('Keep this pane draft while renaming the workbench.')
    const rename = page.getByRole('dialog', { name: 'Rename workbench', exact: true })
    const name = rename.getByRole('textbox', { name: 'Workbench name', exact: true })
    const confirm = rename.getByRole('button', { name: 'Confirm', exact: true })
    const openRename = async (): Promise<void> => {
      await activate(caption)
      await activate(page.getByRole('menuitem', { name: 'Rename workbench', exact: true }))
      await rename.waitFor()
    }
    await openRename()
    expect(await name.inputValue()).toBe('Rename baseline')
    await auditWorkflowState(page, 'workbench-rename', 'populated', rename, [name, confirm])
    await name.fill('   ')
    expect(await confirm.isDisabled()).toBe(true)
    await auditWorkflowState(page, 'workbench-rename', 'empty-disabled-confirm', rename, [name])
    const longName = 'Release investigation — retain the original pane and its unfinished draft across narrow screens and rotation'
    await name.fill(longName)
    await auditWorkflowState(page, 'workbench-rename', 'long-draft', rename, [name, confirm])
    await activate(rename.getByRole('button', { name: 'Cancel', exact: true }))
    await rename.waitFor({ state: 'hidden' })
    expect((await caption.innerText()).trim()).toBe('Rename baseline')
    expect(await draft.inputValue()).toBe('Keep this pane draft while renaming the workbench.')
    await openRename()
    expect(await name.inputValue()).toBe('Rename baseline')
    await name.fill(longName)
    await activate(confirm)
    await rename.waitFor({ state: 'hidden' })
    await expect.poll(async () => (await caption.innerText()).trim()).toBe(longName)
    expect(await pane.getAttribute('data-session-pane')).toBe(paneId)
    expect(await draft.inputValue()).toBe('Keep this pane draft while renaming the workbench.')
    await expectWorkbenchToolbarAllocation(toolbar)
    await auditWorkflowState(page, 'workbench-rename', 'saved-long-title', toolbar, [caption], undefined,
      () => expectWorkbenchToolbarAllocation(toolbar))
    await activate(caption)
    await page.getByRole('menuitem', { name: `${longName} · 1/4`, exact: true }).waitFor()
    await auditWorkflowState(page, 'workbench-rename', 'saved-menu-title', page.getByRole('menu'))
    await page.keyboard.press('Escape')
    await page.reload({ waitUntil: 'load' })
    await expect.poll(async () => (await caption.innerText()).trim()).toBe(longName)
    await expect.poll(() => pane.getAttribute('data-session-pane')).toBe(paneId)
    await openRename()
    expect(await name.inputValue()).toBe(longName)
    await auditWorkflowState(page, 'workbench-rename', 'restored-name', rename, [name, confirm])
    await page.keyboard.press('Escape')
    await rename.waitFor({ state: 'hidden' })
    expect((await caption.innerText()).trim()).toBe(longName)
    expect(tripwire.pageErrors).toEqual([])
  }, workflowMatrixEnabled ? 240_000 : 90_000)

  it.skipIf(MODE === 'record').each(TRACK_SCENARIOS)(
    'fills the visible workbench row without changing saved ratios: $name', async (scenario) => {
      scaffold = await launchWebScaffold({
        workbench: true, remoteAuthority: 'app.localhost', openInApp: false,
        replayFixture: PROVIDERS, replayProvidersOnly: true,
      })
      const runtime = scaffold
      const seed = await readFile(SEED, 'utf8')
      const names = Array.from({ length: scenario.count }, (_, index) => `track-pane-${String(index + 1)}`)
      for (const name of names) {
        const path = join(runtime.workspaceCwd, name)
        await mkdir(path)
        await mkdir(join(path, 'workspace'))
        await writeFile(join(path, 'preview.pdf'), pdfResourceFixture('vector'))
        const workspace = await runtime.ctx.workspaceRegistry.create(path)
        const session = await seedSession(runtime, seed, name, undefined, path)
        await workspace.attachSession(session)
        await runtime.ctx.agents.resume({
          resumeSessionId: session,
          setup: agentCtx => runtime.ctx.agentPresets.mount(agentCtx).then(() => undefined),
        })
      }
      browser = await responsiveBrowser.launch()
      page = await browser.newPage({
        viewport: { width: scenario.width, height: 1000 }, locale: 'en-US', reducedMotion: 'reduce',
      })
      const tripwire = watchConsole(page)
      onTestFailed(() => saveFailureShot(page, `workbench-track-${scenario.name}`))
      await page.goto(runtime.authenticatedUrl, { waitUntil: 'load' })
      await page.locator('[class*="titleRow"] [data-workbench-toolbar]').waitFor({ timeout: 30_000 })
      const toolbar = page.locator('[data-workbench-toolbar]')
      await toolbar.getByRole('button', { name: 'Select workbench', exact: true }).click()
      await page.getByRole('menuitem', { name: /My workbench/u }).click()
      for (const name of names) {
        await toolbar.getByRole('button', { name: 'Add conversation', exact: true }).click()
        const picker = page.getByRole('dialog', { name: 'Add conversation', exact: true })
        await picker.locator('button').filter({ hasText: name }).first().click()
        await picker.waitFor({ state: 'hidden' })
      }
      const root = page.locator('[data-workbench]')
      const panes = root.locator('[data-session-pane]')
      await expect.poll(() => panes.count()).toBe(scenario.count)
      await expect.poll(() => root.getAttribute('data-tabbed')).toBeNull()
      await expect.poll(() => root.locator('[data-workbench-row]').count()).toBe(1)
      await toolbar.getByRole('button', { name: 'Layout', exact: true }).click()
      await page.getByRole('menuitem', {
        name: scenario.unequal ? 'Wide first pane' : 'Equal widths', exact: true,
      }).click()
      const ids = await panes.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-session-pane')!))
      const draftFor = (index: number): string => `Track draft ${String(index + 1)} survives the layout change`
      for (const [index, id] of ids.entries()) {
        const input = root.locator(`[data-session-pane="${id}"] textarea`).first()
        await expect.poll(() => input.isEditable(), { timeout: 30_000 }).toBe(true)
        await input.fill(draftFor(index))
      }
      await panes.first().locator('textarea').first().click()
      await expect.poll(() => panes.first().getAttribute('data-active')).toBe('true')
      const savedRatios = await panes.locator('[role="separator"]').evaluateAll(
        nodes => nodes.map(node => node.getAttribute('aria-valuenow')),
      )
      expect(savedRatios).toHaveLength(scenario.count - 1)
      expect(savedRatios[0]).toBe(String(Math.round(100 * (scenario.unequal ? 2 : 1)
        / (scenario.count + (scenario.unequal ? 1 : 0)))))
      const edgeChecks: { stage: string; row: number; edge: string; delta: number }[] = []
      const observeRows = async (stage: string) => {
        const geometry = await root.evaluate((node) => {
          const box = (element: Element) => {
            const bounds = element.getBoundingClientRect()
            return { left: bounds.left, right: bounds.right, top: bounds.top, width: bounds.width, height: bounds.height }
          }
          const toolbarNode = node.querySelector<HTMLElement>('[data-workbench-toolbar]')
          const tabs = [...(toolbarNode?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])]
          const strip = tabs[0]?.parentElement
          return {
            viewportWidth: window.innerWidth,
            viewportClass: node.closest('[data-viewport]')?.getAttribute('data-viewport'),
            root: box(node), tabbed: node.hasAttribute('data-tabbed'),
            toolbar: toolbarNode === null ? null : {
              box: box(toolbarNode),
              children: [...toolbarNode.children].map(child => ({ box: box(child), text: child.textContent })),
              strip: strip === undefined || strip === null ? null : {
                box: box(strip), clientWidth: strip.clientWidth, scrollWidth: strip.scrollWidth, scrollLeft: strip.scrollLeft,
              },
              tabs: tabs.map((tab) => {
                const bounds = box(tab)
                const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)
                return {
                  box: bounds, selected: tab.getAttribute('aria-selected'),
                  centerHit: hit === null ? null : { tag: hit.tagName, text: hit.textContent,
                    tabIndex: tabs.findIndex(candidate => candidate === hit.closest('[role="tab"]')) },
                }
              }),
            },
            rows: [...node.querySelectorAll<HTMLElement>('[data-workbench-row]')].map(row => ({
              box: box(row), inlineTracks: row.style.gridTemplateColumns,
              computedTracks: getComputedStyle(row).gridTemplateColumns,
              panes: [...row.querySelectorAll<HTMLElement>(':scope > [data-session-pane]')].map(pane => ({
                id: pane.getAttribute('data-session-pane'), collapsed: pane.hasAttribute('data-collapsed'), box: box(pane),
              })),
            })),
          }
        })
        console.info('[workbench-track-geometry]', JSON.stringify({ scenario: scenario.name, stage, savedRatios, geometry }))
        for (const [index, row] of geometry.rows.entries()) {
          expect(row.panes.length).toBeGreaterThan(0)
          edgeChecks.push(
            { stage, row: index, edge: 'left', delta: Math.abs(row.panes[0]!.box.left - row.box.left) },
            { stage, row: index, edge: 'right', delta: Math.abs(row.panes.at(-1)!.box.right - row.box.right) },
          )
          for (const [column, pane] of row.panes.entries()) {
            if (pane.collapsed) edgeChecks.push({
              stage, row: index, edge: 'collapsed width', delta: Math.abs(pane.box.width - 46),
            })
            const previous = row.panes[column - 1]
            if (previous !== undefined) edgeChecks.push({
              stage, row: index, edge: 'adjacent panes', delta: Math.abs(pane.box.left - previous.box.right),
            })
          }
        }
        return geometry
      }
      const desktopBefore = await observeRows('desktop-before')
      let preview: Locator | undefined
      if (scenario.mode === 'preview') {
        await toolbar.getByRole('button', { name: 'Workspace files', exact: true }).click()
        const files = page.getByRole('dialog', { name: 'Workspace files', exact: true })
        const previewFile = files.getByRole('list').getByRole('button', { name: 'preview.pdf', exact: true })
        await previewFile.focus()
        await previewFile.press('Enter')
        await files.waitFor({ state: 'hidden' })
        preview = page.getByRole('region', { name: 'preview.pdf', exact: true })
        const canvas = preview.locator('canvas').first()
        await canvas.waitFor({ state: 'visible' })
        await expect.poll(() => canvas.evaluate((element: HTMLCanvasElement) => element.width)).toBeGreaterThan(0)
      } else if (scenario.mode === 'phone') {
        await page.setViewportSize({ width: 390, height: 844 })
      } else if (scenario.mode === 'horizontal') {
        await page.setViewportSize({ width: 1280, height: 1000 })
      } else {
        await panes.last().locator('[data-workbench-pane-header]').hover()
        await panes.last().getByRole('button', { name: 'Collapse pane', exact: true }).click()
        await expect.poll(() => panes.last().getAttribute('data-collapsed')).toBe('true')
      }
      const tabbed = scenario.mode === 'preview' || scenario.mode === 'phone'
      if (tabbed) {
        await expect.poll(() => root.getAttribute('data-tabbed')).toBe('true')
        await expect.poll(() => panes.count()).toBe(1)
        await expect.poll(() => toolbar.getByRole('tab').count()).toBe(scenario.count)
        expect(await root.evaluate(node => node.getBoundingClientRect().width)).toBeLessThan(728)
        expect(await panes.first().getAttribute('data-session-pane')).toBe(ids[0])
        await expect.poll(() => panes.first().locator('textarea').first().inputValue()).toBe(draftFor(0))
      } else {
        await expect.poll(() => root.getAttribute('data-tabbed')).toBeNull()
        await expect.poll(() => root.locator('[data-workbench-row]').count()).toBe(1)
        expect(await panes.count()).toBe(scenario.count)
      }
      const target = await observeRows('transition')
      if (scenario.mode === 'horizontal') {
        expect(target.rows.map(row => row.panes.length)).toEqual([scenario.count])
        expect(await root.locator('[data-workbench-grid]').evaluate(node => node.scrollWidth > node.clientWidth)).toBe(scenario.count === 4)
      }
      const failures: unknown[] = []
      let transitionAria: string | undefined
      try {
        for (const check of edgeChecks) {
          expect(check.delta, `${scenario.name}: ${check.stage} row ${String(check.row)} ${check.edge}`)
            .toBeLessThanOrEqual(1)
        }
        transitionAria = await captureStableAria(page, '[data-workbench-toolbar]', runtime.workspaceCwd)
      } catch (error) {
        failures.push(error)
      } finally {
        try {
          if (preview !== undefined) {
            await preview.getByRole('button', { name: 'Close preview', exact: true }).click()
            await preview.waitFor({ state: 'hidden' })
          } else if (scenario.mode === 'collapsed') {
            await panes.last().getByRole('button', { name: /^Expand pane .+/ }).click()
            await expect.poll(() => panes.last().getAttribute('data-collapsed')).toBeNull()
          } else {
            await page.setViewportSize({ width: scenario.width, height: 1000 })
          }
          await expect.poll(() => panes.count()).toBe(scenario.count)
          await expect.poll(() => root.getAttribute('data-tabbed')).toBeNull()
          await expect.poll(() => root.locator('[data-workbench-row]').count()).toBe(1)
          const restorationCheckStart = edgeChecks.length
          const desktopAfter = await observeRows('desktop-restored')
          for (const check of edgeChecks.slice(restorationCheckStart)) {
            expect(check.delta, `${scenario.name}: ${check.stage} row ${String(check.row)} ${check.edge}`)
              .toBeLessThanOrEqual(1)
          }
          expect(await panes.locator('[role="separator"]').evaluateAll(
            nodes => nodes.map(node => node.getAttribute('aria-valuenow')),
          )).toEqual(savedRatios)
          for (const [index, pane] of desktopAfter.rows[0]!.panes.entries()) {
            const original = desktopBefore.rows[0]!.panes[index]!
            expect(pane.id).toBe(original.id)
            expect(Math.abs(pane.box.left - original.box.left)).toBeLessThanOrEqual(1)
            expect(Math.abs(pane.box.width - original.box.width)).toBeLessThanOrEqual(1)
            expect(await root.locator(`[data-session-pane="${pane.id}"] textarea`).first().inputValue()).toBe(draftFor(index))
          }
          expect(tripwire.pageErrors).toEqual([])
          expect(tripwire.warnings).toEqual([])
          console.info('[workbench-track-restoration]', JSON.stringify({
            scenario: scenario.name, verifiedDrafts: scenario.count, savedRatios, restored: true,
          }))
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'Workbench geometry and restoration failed')
      if (transitionAria === undefined) throw new Error('Workbench geometry did not produce an ARIA snapshot')
      if (MODE === 'refresh') await mkdir(TRACK_EXPECTED_DIR, { recursive: true })
      await compareOrRefreshGolden(join(TRACK_EXPECTED_DIR, `${scenario.name}.expected.md`), transitionAria, MODE)
    },
  )

  it.skipIf(MODE === 'record')('keeps the workbench track fixture inventory exact', async () => {
    await assertFixtureInventory(TRACK_EXPECTED_DIR, TRACK_SCENARIOS.map(scenario => `${scenario.name}.expected.md`))
  })

  it.skipIf(MODE === 'record').each(['preview-width', 'phone-width'] as const)(
    'switches workbench tabs through ordinary pointer input: %s', async (scenario) => {
      scaffold = await launchWebScaffold({
        workbench: true, remoteAuthority: 'app.localhost', openInApp: false,
        replayFixture: PROVIDERS, replayProvidersOnly: true,
      })
      const runtime = scaffold
      const seed = await readFile(SEED, 'utf8')
      const names = ['pointer-pane-1', 'pointer-pane-2']
      for (const name of names) {
        const path = join(runtime.workspaceCwd, name)
        await mkdir(path)
        await mkdir(join(path, 'workspace'))
        await writeFile(join(path, 'preview.pdf'), pdfResourceFixture('vector'))
        const workspace = await runtime.ctx.workspaceRegistry.create(path)
        const session = await seedSession(runtime, seed, name, undefined, path)
        await workspace.attachSession(session)
        await runtime.ctx.agents.resume({
          resumeSessionId: session,
          setup: agentCtx => runtime.ctx.agentPresets.mount(agentCtx).then(() => undefined),
        })
      }
      browser = await responsiveBrowser.launch()
      page = await browser.newPage({ viewport: { width: 1567, height: 1000 }, locale: 'en-US', reducedMotion: 'reduce' })
      const tripwire = watchConsole(page)
      onTestFailed(() => saveFailureShot(page, `workbench-pointer-${scenario}`))
      await page.goto(runtime.authenticatedUrl, { waitUntil: 'load' })
      await page.locator('[class*="titleRow"] [data-workbench-toolbar]').waitFor({ timeout: 30_000 })
      const toolbar = page.locator('[data-workbench-toolbar]')
      await toolbar.getByRole('button', { name: 'Select workbench', exact: true }).click()
      await page.getByRole('menuitem', { name: /My workbench/u }).click()
      for (const name of names) {
        await toolbar.getByRole('button', { name: 'Add conversation', exact: true }).click()
        const picker = page.getByRole('dialog', { name: 'Add conversation', exact: true })
        await picker.locator('button').filter({ hasText: name }).first().click()
        await picker.waitFor({ state: 'hidden' })
      }
      const root = page.locator('[data-workbench]')
      const panes = root.locator('[data-session-pane]')
      await expect.poll(() => panes.count()).toBe(2)
      await toolbar.getByRole('button', { name: 'Layout', exact: true }).click()
      await page.getByRole('menuitem', { name: 'Wide first pane', exact: true }).click()
      const ids = await panes.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-session-pane')!))
      const drafts = ['Pointer draft P survives the layout change', 'Pointer draft Q survives the layout change']
      for (const [index, id] of ids.entries()) {
        const input = root.locator(`[data-session-pane="${id}"] textarea`).first()
        await expect.poll(() => input.isEditable(), { timeout: 30_000 }).toBe(true)
        await input.fill(drafts[index]!)
      }
      if (scenario === 'preview-width') {
        const roster = page.getByRole('region', { name: 'Workbench', exact: true })
        await roster.getByRole('listitem').last().getByRole('button').first().click()
        await toolbar.getByRole('button', { name: 'Workspace files', exact: true }).click()
        const files = page.getByRole('dialog', { name: 'Workspace files', exact: true })
        await files.getByRole('button', { name: 'preview.pdf', exact: true }).click()
        await files.waitFor({ state: 'hidden' })
        const canvas = page.getByRole('region', { name: 'preview.pdf', exact: true }).locator('canvas').first()
        await canvas.waitFor()
        await expect.poll(() => canvas.evaluate((element: HTMLCanvasElement) => element.width)).toBeGreaterThan(0)
        await roster.getByRole('listitem').first().getByRole('button').first().click()
        await expect.poll(() => panes.count()).toBe(2)
        await expect.poll(() => root.getAttribute('data-tabbed')).toBeNull()
      }
      await panes.first().locator('textarea').first().click()
      await expect.poll(() => panes.first().getAttribute('data-active')).toBe('true')
      const desktopBefore = await panes.evaluateAll(nodes => nodes.map(node => ({
        id: node.getAttribute('data-session-pane'), left: node.getBoundingClientRect().left, width: node.getBoundingClientRect().width,
      })))
      const savedRatios = await panes.locator('[role="separator"]').evaluateAll(
        nodes => nodes.map(node => node.getAttribute('aria-valuenow')),
      )
      expect(savedRatios).toEqual(['67'])
      const trace = await traceWorkbenchTabs(page, scenario)
      const failures: unknown[] = []
      let preview: Locator | undefined
      let interactionAria: string | undefined
      try {
        await trace.mark('before-transition')
        if (scenario === 'preview-width') {
          await toolbar.getByRole('button', { name: 'Workspace files', exact: true }).click()
          const files = page.getByRole('dialog', { name: 'Workspace files', exact: true })
          await files.getByRole('button', { name: 'preview.pdf', exact: true }).click()
          await files.waitFor({ state: 'hidden' })
          await trace.mark('file-picker-closed')
          preview = page.getByRole('region', { name: 'preview.pdf', exact: true })
          const canvas = preview.locator('canvas').first()
          await canvas.waitFor({ state: 'visible' })
          await expect.poll(() => canvas.evaluate((element: HTMLCanvasElement) => element.width)).toBeGreaterThan(0)
        } else {
          await page.setViewportSize({ width: 390, height: 844 })
        }
        await expect.poll(() => root.getAttribute('data-tabbed')).toBe('true')
        await expect.poll(() => panes.count()).toBe(1)
        await expect.poll(() => toolbar.getByRole('tab').count()).toBe(2)
        const width = await root.evaluate(node => node.getBoundingClientRect().width)
        expect(width).toBeLessThan(728)
        if (scenario === 'preview-width') expect(width).toBeGreaterThan(500)
        else expect(width).toBe(390)
        await trace.mark('before-Q-pointer')
        await toolbar.getByRole('tab').last().click()
        await trace.mark('after-Q-pointer')
        await expect.poll(() => panes.first().getAttribute('data-session-pane')).toBe(ids[1])
        await expect.poll(() => panes.first().locator('textarea').first().inputValue()).toBe(drafts[1])
        expect(await toolbar.getByRole('tab').last().getAttribute('aria-selected')).toBe('true')
        await expectWorkbenchToolbarAllocation(toolbar)
        if (scenario === 'phone-width') {
          const header = panes.first().locator('[data-workbench-pane-header]')
          expect(await header.locator('strong').isVisible()).toBe(false)
          const more = header.getByRole('button', { name: 'More pane actions', exact: true })
          const close = header.getByRole('button', { name: 'Close pane', exact: true })
          const headerBox = await header.boundingBox()
          const moreBox = await more.boundingBox()
          const closeBox = await close.boundingBox()
          if (headerBox === null || moreBox === null || closeBox === null) throw new Error('Pane controls are not visible')
          expect(headerBox.height).toBeLessThanOrEqual(56)
          expect(Math.abs(moreBox.y - closeBox.y)).toBeLessThanOrEqual(1)
          expect(Math.min(moreBox.width, moreBox.height, closeBox.width, closeBox.height)).toBeGreaterThanOrEqual(44)
          const shots = process.env.DSH_FEATURE_LAYOUT_SCREENSHOTS
          if (shots !== undefined) {
            await mkdir(shots, { recursive: true })
            await page.screenshot({ path: join(shots, 'workbench-phone-width.png') })
          }
          await more.click()
          const menu = page.getByRole('menu')
          expect(await menu.locator('strong').innerText()).not.toBe('')
          await menu.getByRole('menuitem', { name: 'Collapse pane', exact: true }).waitFor()
          if (shots !== undefined) await page.screenshot({ path: join(shots, 'workbench-phone-menu.png') })
          await menu.getByRole('menuitem', { name: 'Maximize pane', exact: true }).click()
          await header.getByRole('button', { name: 'More pane actions', exact: true }).click()
          await page.getByRole('menuitem', { name: 'Restore layout', exact: true }).click()
          expect(await panes.first().getAttribute('data-session-pane')).toBe(ids[1])
          expect(await panes.first().locator('textarea').first().inputValue()).toBe(drafts[1])
        }
        if (scenario === 'preview-width') {
          const foreground = page.locator('[data-sidebar-right-session]:not([data-sidebar-right-panel]):not([hidden])')
          await expect.poll(() => foreground.getAttribute('data-sidebar-right-session')).toBe(ids[1])
        }
        await trace.mark('Q-pane-ready')
        await toolbar.getByRole('button', { name: 'Add conversation', exact: true }).click()
        const picker = page.getByRole('dialog', { name: 'Add conversation', exact: true })
        await picker.waitFor({ state: 'visible' })
        await page.keyboard.press('Escape')
        await picker.waitFor({ state: 'hidden' })
        await toolbar.getByRole('button', { name: 'Layout', exact: true }).click()
        await page.getByRole('menuitem', { name: 'Wide first pane', exact: true }).waitFor({ state: 'visible' })
        await page.keyboard.press('Escape')
        await page.getByRole('menu').waitFor({ state: 'hidden' })
        await toolbar.getByRole('button', { name: 'Workspace files', exact: true }).click()
        const files = page.getByRole('dialog', { name: 'Workspace files', exact: true })
        await files.waitFor({ state: 'visible' })
        await page.keyboard.press('Escape')
        await files.waitFor({ state: 'hidden' })
        await toolbar.getByRole('button', { name: 'Select workbench', exact: true }).click()
        await page.getByRole('menuitem', { name: 'My workbench · 2/4', exact: true }).waitFor({ state: 'visible' })
        await page.keyboard.press('Escape')
        await page.getByRole('menu').waitFor({ state: 'hidden' })
        expect(await panes.first().getAttribute('data-session-pane')).toBe(ids[1])
        expect(await panes.first().locator('textarea').first().inputValue()).toBe(drafts[1])
        interactionAria = await captureStableAria(page, '[data-workbench-toolbar]', runtime.workspaceCwd)
        await trace.mark('before-P-pointer')
        await toolbar.getByRole('tab').first().click()
        await trace.mark('after-P-pointer')
        await expect.poll(() => panes.first().getAttribute('data-session-pane')).toBe(ids[0])
        await expect.poll(() => panes.first().locator('textarea').first().inputValue()).toBe(drafts[0])
      } catch (error) {
        failures.push(error)
        try {
          await trace.mark('interaction-failed')
          await saveFailureShot(page, `workbench-pointer-before-restoration-${scenario}`)
        } catch (traceError) {
          failures.push(traceError)
        }
      } finally {
        try {
          await trace.mark('before-restoration')
          if (await page.locator('[role="dialog"], [role="menu"]').count() > 0) await page.keyboard.press('Escape')
          if (preview !== undefined && await preview.isVisible()) {
            await preview.getByRole('button', { name: 'Close preview', exact: true }).click()
            await preview.waitFor({ state: 'hidden' })
          }
          await page.setViewportSize({ width: 1567, height: 1000 })
          await expect.poll(() => panes.count()).toBe(2)
          await expect.poll(() => root.getAttribute('data-tabbed')).toBeNull()
          const desktopAfter = await panes.evaluateAll(nodes => nodes.map(node => ({
            id: node.getAttribute('data-session-pane'), left: node.getBoundingClientRect().left, width: node.getBoundingClientRect().width,
          })))
          expect(await panes.locator('[role="separator"]').evaluateAll(
            nodes => nodes.map(node => node.getAttribute('aria-valuenow')),
          )).toEqual(savedRatios)
          for (const [index, pane] of desktopAfter.entries()) {
            const original = desktopBefore[index]!
            expect(pane.id).toBe(original.id)
            expect(Math.abs(pane.left - original.left)).toBeLessThanOrEqual(1)
            expect(Math.abs(pane.width - original.width)).toBeLessThanOrEqual(1)
            expect(await root.locator(`[data-session-pane="${pane.id}"] textarea`).first().inputValue()).toBe(drafts[index])
          }
          expect(tripwire.pageErrors).toEqual([])
          expect(tripwire.warnings).toEqual([])
          await trace.mark('desktop-restored')
          console.info('[workbench-pointer-restoration]', JSON.stringify({ scenario, restored: true, verifiedDrafts: 2, savedRatios }))
        } catch (error) {
          failures.push(error)
        }
        try { await trace.stop() }
        catch (error) { failures.push(error) }
      }
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'Workbench pointer interaction and restoration failed')
      if (interactionAria === undefined) throw new Error('Workbench pointer interaction did not produce an ARIA snapshot')
      if (MODE === 'refresh') await mkdir(POINTER_EXPECTED_DIR, { recursive: true })
      await compareOrRefreshGolden(join(POINTER_EXPECTED_DIR, `${scenario}.expected.md`), interactionAria, MODE)
    },
  )

  it.skipIf(MODE === 'record')('keeps the workbench pointer fixture inventory exact', async () => {
    await assertFixtureInventory(POINTER_EXPECTED_DIR, ['preview-width.expected.md', 'phone-width.expected.md'])
  })

  it.skipIf(MODE === 'record')('restores the selected named workbench after reloading identical pane layouts', async () => {
    scaffold = await launchWebScaffold({
      workbench: true, openInApp: false, replayFixture: PROVIDERS, replayProvidersOnly: true,
    })
    const runtime = scaffold
    const seed = await readFile(SEED, 'utf8')
    const names = ['selection-alpha', 'selection-beta']
    for (const name of names) {
      const path = join(scaffold.workspaceCwd, name)
      await mkdir(path)
      await mkdir(join(path, 'workspace'))
      const workspace = await scaffold.ctx.workspaceRegistry.create(path)
      const session = await seedSession(scaffold, seed, name, undefined, path)
      await workspace.attachSession(session)
      await scaffold.ctx.agents.resume({
        resumeSessionId: session,
        setup: agentCtx => runtime.ctx.agentPresets.mount(agentCtx).then(() => undefined),
      })
    }
    browser = await responsiveBrowser.launch()
    page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' })
    const tripwire = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'workbench-selection-reload'))
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    const toolbar = page.locator('[data-workbench-toolbar]')
    await page.locator('[class*="titleRow"] [data-workbench-toolbar]').waitFor({ timeout: 30_000 })
    const caption = toolbar.getByRole('button', { name: 'Select workbench', exact: true })
    await caption.click()
    await page.getByRole('menuitem', { name: 'New workbench', exact: true }).click()
    const create = page.getByRole('dialog', { name: 'New workbench', exact: true })
    await create.getByRole('textbox', { name: 'Workbench name', exact: true }).fill('Selection A')
    await create.getByRole('button', { name: 'Confirm', exact: true }).click()
    await create.waitFor({ state: 'hidden' })
    for (const name of names) {
      await toolbar.getByRole('button', { name: 'Add conversation', exact: true }).click()
      const picker = page.getByRole('dialog', { name: 'Add conversation', exact: true })
      await picker.locator('button').filter({ hasText: name }).first().click()
      await picker.waitFor({ state: 'hidden' })
    }
    const panes = page.locator('[data-session-pane]')
    await expect.poll(() => panes.count()).toBe(2)
    await panes.first().locator('textarea').first().click()
    await expect.poll(() => panes.first().getAttribute('data-active')).toBe('true')
    const layout = await panes.evaluateAll(nodes => nodes.map(node => ({
      id: node.getAttribute('data-session-pane'), active: node.getAttribute('data-active'),
    })))
    const ratios = await page.locator('[data-session-pane] [role="separator"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-valuenow')))
    expect(ratios).toEqual(['50'])
    await caption.click()
    await page.getByRole('menuitem', { name: 'Duplicate workbench', exact: true }).click()
    const duplicate = page.getByRole('dialog', { name: 'Duplicate workbench', exact: true })
    await duplicate.getByRole('textbox', { name: 'Workbench name', exact: true }).fill('Selection B')
    await duplicate.getByRole('button', { name: 'Confirm', exact: true }).click()
    await duplicate.waitFor({ state: 'hidden' })
    expect((await caption.innerText()).trim()).toBe('Selection B')
    expect(await panes.evaluateAll(nodes => nodes.map(node => ({
      id: node.getAttribute('data-session-pane'), active: node.getAttribute('data-active'),
    })))).toEqual(layout)
    expect(await page.locator('[data-session-pane] [role="separator"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-valuenow')))).toEqual(ratios)
    await caption.click()
    await page.getByRole('menuitem', { name: 'Selection A · 2/4', exact: true }).click()
    await page.getByRole('menu').waitFor({ state: 'hidden' })
    expect((await caption.innerText()).trim()).toBe('Selection A')
    await page.reload({ waitUntil: 'load' })
    await expect.poll(() => panes.count(), { timeout: 30_000 }).toBe(2)
    await expect.poll(() => panes.evaluateAll(nodes => nodes.filter((node) => {
      const input = node.querySelector('textarea')
      return input !== null && !input.disabled && !input.readOnly
    }).length), { timeout: 30_000 }).toBe(2)
    expect((await caption.innerText()).trim()).toBe('Selection A')
    expect(await panes.evaluateAll(nodes => nodes.map(node => ({
      id: node.getAttribute('data-session-pane'), active: node.getAttribute('data-active'),
    })))).toEqual(layout)
    expect(await page.locator('[data-session-pane] [role="separator"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-valuenow')))).toEqual(ratios)
    expect(tripwire.pageErrors).toEqual([])
    if (MODE === 'refresh') await mkdir(SELECTION_EXPECTED_DIR, { recursive: true })
    await compareOrRefreshGolden(join(SELECTION_EXPECTED_DIR, 'selection-restored.expected.md'), await captureStableAria(page, '[data-workbench-toolbar]', scaffold.workspaceCwd), MODE)
  })

  it.skipIf(MODE === 'record')('keeps the originating conversation selected when its document preview narrows the workbench', async () => {
    scaffold = await launchWebScaffold({
      workbench: true, remoteAuthority: 'app.localhost', openInApp: false,
      replayFixture: PROVIDERS, replayProvidersOnly: true,
    })
    const runtime = scaffold
    const reply = 'DONE\n\n[Open Markdown](report.md)\n\n[Open PDF](preview.pdf)'
    const seed = (await readFile(SEED, 'utf8')).replace('"text":"DONE"', `"text":${JSON.stringify(reply)}`)
    const names = ['preview-origin-alpha', 'preview-origin-beta'] as const
    for (const name of names) {
      const path = join(runtime.workspaceCwd, name)
      await mkdir(path)
      await mkdir(join(path, 'workspace'))
      await writeFile(join(path, 'report.md'), `# ${name}\n\nDocument owned by ${name}.\n`)
      if (name === names[1]) await writeFile(join(path, 'preview.pdf'), pdfResourceFixture('vector'))
      const workspace = await runtime.ctx.workspaceRegistry.create(path)
      const session = await seedSession(runtime, seed, name, undefined, path)
      await workspace.attachSession(session)
      await runtime.ctx.agents.resume({
        resumeSessionId: session,
        setup: agentCtx => runtime.ctx.agentPresets.mount(agentCtx).then(() => undefined),
      })
    }
    browser = await responsiveBrowser.launch()
    page = await browser.newPage({ viewport: { width: 1567, height: 1000 }, locale: 'en-US', reducedMotion: 'reduce' })
    const tripwire = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'workbench-preview-origin'))
    await page.goto(runtime.authenticatedUrl, { waitUntil: 'load' })
    const toolbar = page.locator('[data-workbench-toolbar]')
    await toolbar.waitFor({ timeout: 30_000 })
    await toolbar.getByRole('button', { name: 'Select workbench', exact: true }).click()
    await page.getByRole('menuitem', { name: /My workbench/u }).click()
    for (const name of names) {
      await toolbar.getByRole('button', { name: 'Add conversation', exact: true }).click()
      const picker = page.getByRole('dialog', { name: 'Add conversation', exact: true })
      await picker.locator('button').filter({ hasText: name }).first().click()
      await picker.waitFor({ state: 'hidden' })
    }
    const root = page.locator('[data-workbench]')
    const panes = root.locator('[data-session-pane]')
    await expect.poll(() => panes.count()).toBe(2)
    const identities = await panes.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-session-pane')))
    const drafts = ['Alpha unsent draft', 'Beta unsent draft']
    await panes.first().locator('textarea').first().fill(drafts[0]!)
    await panes.last().locator('textarea').first().fill(drafts[1]!)
    const output: string[] = []
    for (const activation of ['without-focus-event', 'pointer', 'keyboard'] as const) {
      for (const format of ['Markdown', 'PDF'] as const) {
        await panes.first().locator('textarea').first().click()
        await expect.poll(() => panes.first().getAttribute('data-active')).toBe('true')
        const link = panes.last().getByRole('button', { name: `Open ${format}`, exact: true })
        if (activation === 'without-focus-event') await link.dispatchEvent('click')
        else if (activation === 'keyboard') { await link.focus(); await link.press('Enter') }
        else await link.click()
        await expect.poll(() => root.getAttribute('data-tabbed')).toBe('true')
        await expect.poll(() => panes.count()).toBe(1)
        await expect.poll(() => panes.getAttribute('data-session-pane')).toBe(identities[1])
        await expect.poll(() => panes.locator('textarea').first().inputValue()).toBe(drafts[1])
        const preview = page.getByRole('region', { name: format === 'Markdown' ? 'report.md' : 'preview.pdf', exact: true })
        if (format === 'Markdown') {
          await preview.getByRole('heading', { name: names[1], exact: true }).waitFor()
        } else {
          const canvas = preview.locator('canvas').first()
          await canvas.waitFor()
          await expect.poll(() => canvas.evaluate((element: HTMLCanvasElement) => element.width)).toBeGreaterThan(0)
        }
        output.push(`${activation} / ${format}\n${await captureStableAria(page, '[data-workbench-toolbar]', runtime.workspaceCwd)}`)
        await preview.getByRole('button', { name: 'Close preview', exact: true }).click()
        await preview.waitFor({ state: 'hidden' })
        await expect.poll(() => root.getAttribute('data-tabbed')).toBeNull()
        await expect.poll(() => panes.count()).toBe(2)
        expect(await panes.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-session-pane')))).toEqual(identities)
        expect(await panes.first().locator('textarea').first().inputValue()).toBe(drafts[0])
        expect(await panes.last().locator('textarea').first().inputValue()).toBe(drafts[1])
      }
    }
    expect(tripwire.pageErrors).toEqual([])
    if (MODE === 'refresh') await mkdir(SELECTION_EXPECTED_DIR, { recursive: true })
    await compareOrRefreshGolden(join(SELECTION_EXPECTED_DIR, 'preview-origin.expected.md'), output.join('\n\n'), MODE)

    for (const [index, name] of names.entries()) {
      await page.getByRole('region', { name: 'Workbench', exact: true }).getByRole('listitem').nth(index).getByRole('button').first().click()
      await expect.poll(() => page.locator(`[data-session-pane="${identities[index]}"]`).getAttribute('data-active')).toBe('true')
      await page.locator(`[data-session-pane="${identities[index]}"]`).getByRole('button', { name: 'Open Markdown', exact: true }).click()
      await page.getByRole('region', { name: 'report.md', exact: true }).getByRole('heading', { name, exact: true }).waitFor()
    }
    const workspaceGate = Promise.withResolvers<undefined>()
    const workspaceFinished = Promise.withResolvers<undefined>()
    const workspaceRoute = /\/api\/workspace\.list(?:\?.*)?$/
    let workspaceIntercepted = false
    const bodyReads = [0, 0]
    const countPreview = (request: Request): void => {
      if (new URL(request.url()).pathname !== '/api/workspaceFiles.read') return
      const index = names.findIndex(name => request.postData()?.includes(name))
      if (index !== -1) bodyReads[index] = (bodyReads[index] ?? 0) + 1
    }
    page.on('request', countPreview)
    await page.route(workspaceRoute, async (route) => {
      workspaceIntercepted = true
      try {
        const response = await route.fetch()
        await workspaceGate.promise
        await route.fulfill({ response })
      } finally { workspaceFinished.resolve(undefined) }
    })
    try {
      // Single-session selection and the named workbench are independent saved preferences.
      await page.evaluate((id) => {
        localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: id }))
      }, names[0])
      await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === '/api/session.list').then(response => response.finished()),
        page.waitForRequest(workspaceRoute),
        page.reload({ waitUntil: 'load' }),
      ])
      await toolbar.waitFor()
      const roster = page.getByRole('region', { name: 'Workbench', exact: true })
      await expect.poll(() => roster.getByRole('listitem').nth(1).getByRole('button').first().getAttribute('aria-current')).toBe('true')
      const foreground = page.locator('[data-sidebar-right-session]:not([data-sidebar-right-panel]):not([hidden])')
      expect({ foreground: await foreground.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-sidebar-right-session'))), firstPaneBodyReads: bodyReads[0] })
        .toEqual({ foreground: [], firstPaneBodyReads: 0 })
      const startup = [`Workspace baseline pending\nVisible document sidebars: ${await foreground.count()}\nFirst-pane body reads: ${bodyReads[0]}`]
      workspaceGate.resolve(undefined)
      await workspaceFinished.promise
      const preview = page.getByRole('region', { name: 'report.md', exact: true })
      await preview.getByRole('heading', { name: names[1], exact: true }).waitFor()
      expect(await foreground.getAttribute('data-sidebar-right-session')).toBe(identities[1])
      expect(await panes.locator('textarea').first().inputValue()).toBe(drafts[1])
      expect(bodyReads[0]).toBe(0)
      expect(bodyReads[1]).toBeGreaterThan(0)
      startup.push(`Restored document\n${await captureStableAria(page, '[data-workspace-markdown]', runtime.workspaceCwd)}`)
      expect(tripwire.pageErrors).toEqual([])
      await compareOrRefreshGolden(join(SELECTION_EXPECTED_DIR, 'preview-startup.expected.md'), startup.join('\n\n'), MODE)
    } finally {
      workspaceGate.resolve(undefined)
      if (workspaceIntercepted) await workspaceFinished.promise
      await page.unroute(workspaceRoute)
      page.off('request', countPreview)
    }

    const roster = page.getByRole('region', { name: 'Workbench', exact: true })
    const foreground = page.locator('[data-sidebar-right-session]:not([data-sidebar-right-panel]):not([hidden])')
    const preview = page.getByRole('region', { name: 'report.md', exact: true })
    await panes.getByRole('button', { name: 'Open Markdown', exact: true }).click()
    const selection: string[] = []
    for (const index of [0, 1] as const) {
      await roster.getByRole('listitem').nth(index).getByRole('button').first().click()
      await expect.poll(() => panes.getAttribute('data-session-pane')).toBe(identities[index])
      await expect.poll(() => foreground.getAttribute('data-sidebar-right-session')).toBe(identities[index])
      await preview.getByRole('heading', { name: names[index], exact: true }).waitFor()
      expect(await panes.locator('textarea').first().inputValue()).toBe(drafts[index])
      selection.push(`Selected pane ${String(index + 1)}\n${await captureStableAria(page, '[data-workspace-markdown]', runtime.workspaceCwd)}`)
    }
    const caption = toolbar.getByRole('button', { name: 'Select workbench', exact: true })
    await caption.click()
    await page.getByRole('menuitem', { name: 'Duplicate workbench', exact: true }).click()
    const duplicate = page.getByRole('dialog', { name: 'Duplicate workbench', exact: true })
    await duplicate.getByRole('textbox', { name: 'Workbench name', exact: true }).fill('Preview copy')
    await duplicate.getByRole('button', { name: 'Confirm', exact: true }).click()
    await duplicate.waitFor({ state: 'hidden' })
    await expect.poll(() => panes.getAttribute('data-session-pane')).toBe(identities[1])
    await preview.getByRole('heading', { name: names[1], exact: true }).waitFor()
    selection.push(`Duplicated workbench\n${await captureStableAria(page, '[data-workspace-markdown]', runtime.workspaceCwd)}`)
    await roster.getByRole('listitem').first().getByRole('button').first().click()
    await preview.getByRole('heading', { name: names[0], exact: true }).waitFor()
    await caption.click()
    await page.getByRole('menuitem', { name: 'My workbench · 2/4', exact: true }).click()
    await page.getByRole('menu').waitFor({ state: 'hidden' })
    await expect.poll(() => panes.getAttribute('data-session-pane')).toBe(identities[1])
    await expect.poll(() => foreground.getAttribute('data-sidebar-right-session')).toBe(identities[1])
    await preview.getByRole('heading', { name: names[1], exact: true }).waitFor()
    expect(await panes.locator('textarea').first().inputValue()).toBe(drafts[1])
    selection.push(`Restored original workbench\n${await captureStableAria(page, '[data-workspace-markdown]', runtime.workspaceCwd)}`)
    await compareOrRefreshGolden(join(SELECTION_EXPECTED_DIR, 'preview-selection.expected.md'), selection.join('\n\n'), MODE)
    expect(tripwire.pageErrors).toEqual([])
  })

  it.skipIf(MODE === 'record')('selects a stored document into its restored workbench pane across view changes', async () => {
    scaffold = await launchWebScaffold({
      workbench: true, openInApp: false, replayFixture: PROVIDERS, replayProvidersOnly: true,
    })
    const runtime = scaffold
    const seed = await readFile(SEED, 'utf8')
    const names = ['picker-alpha', 'picker-beta']
    for (const name of names) {
      const path = join(runtime.workspaceCwd, name)
      await mkdir(path)
      await mkdir(join(path, 'workspace'))
      const workspace = await runtime.ctx.workspaceRegistry.create(path)
      const session = await seedSession(runtime, seed, name, undefined, path)
      await workspace.attachSession(session)
      await runtime.ctx.agents.resume({
        resumeSessionId: session,
        setup: agentCtx => runtime.ctx.agentPresets.mount(agentCtx).then(() => undefined),
      })
    }
    const content = 'Workbench library selection fixture'.padEnd(47, '.') + '\n'
    const bytes = new TextEncoder().encode(content)
    expect(bytes).toHaveLength(48)
    const target = await runtime.ctx.userDocs.resolveTarget({ name: 'workbench-library.txt' })
    const stored = await runtime.ctx.userDocs.save(target, new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bytes); controller.close() },
    }))
    expect(stored.bytes).toBe(48)
    // The inline preview displays mtime, so its private fixture uses a fixed file date.
    const modifiedAt = new Date(Date.UTC(2026, 7, 17, 12))
    await utimes(stored.path, modifiedAt, modifiedAt)
    browser = await responsiveBrowser.launch()
    page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, locale: 'en-US', timezoneId: 'UTC' })
    const tripwire = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'workbench-document-picker'))
    await page.goto(runtime.authenticatedUrl, { waitUntil: 'load' })
    await page.locator('[class*="titleRow"] [data-workbench-toolbar]').waitFor({ timeout: 30_000 })
    const toolbar = page.locator('[data-workbench-toolbar]')
    const caption = toolbar.getByRole('button', { name: 'Select workbench', exact: true })
    await caption.click()
    await page.getByRole('menuitem', { name: 'New workbench', exact: true }).click()
    const create = page.getByRole('dialog', { name: 'New workbench', exact: true })
    await create.getByRole('textbox', { name: 'Workbench name', exact: true }).fill('Picker A')
    await create.getByRole('button', { name: 'Confirm', exact: true }).click()
    await create.waitFor({ state: 'hidden' })
    for (const name of names) {
      await toolbar.getByRole('button', { name: 'Add conversation', exact: true }).click()
      const picker = page.getByRole('dialog', { name: 'Add conversation', exact: true })
      await picker.locator('button').filter({ hasText: name }).first().click()
      await picker.waitFor({ state: 'hidden' })
    }
    await page.reload({ waitUntil: 'load' })
    const panes = page.locator('[data-session-pane]')
    await expect.poll(() => panes.count(), { timeout: 30_000 }).toBe(2)
    await expect.poll(() => panes.evaluateAll(nodes => nodes.filter((node) => {
      const input = node.querySelector('textarea')
      return input !== null && !input.disabled && !input.readOnly
    }).length), { timeout: 30_000 }).toBe(2)
    const [pKey, qKey] = await panes.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-session-pane')!))
    const p = page.locator(`[data-session-pane="${pKey}"]`)
    const q = page.locator(`[data-session-pane="${qKey}"]`)
    expect((await caption.innerText()).trim()).toBe('Picker A')
    expect(await page.getByRole('button', { name: 'Documents', exact: true }).count()).toBe(0)
    await q.locator('textarea').click()
    await p.getByRole('button', { name: 'Choose from Documents', exact: true }).click()
    const manager = page.getByRole('dialog', { name: 'Document Manager', exact: true })
    await manager.waitFor({ state: 'visible', timeout: 10_000 })
    await manager.getByText(stored.name, { exact: true }).waitFor()
    const output = [await manager.getByRole('heading', { name: 'Document Manager', exact: true }).ariaSnapshot()]
    await manager.getByRole('button', { name: `Preview ${stored.name}`, exact: true }).click()
    const preview = manager.getByRole('complementary', { name: `Preview: ${stored.name}`, exact: true })
    await expect.poll(() => preview.locator('pre').textContent()).toBe(content)
    output.push(await captureStableAria(page, 'aside:has([data-document-preview])', runtime.workspaceCwd))
    await preview.getByRole('button', { name: 'Close preview', exact: true }).focus()
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'hidden' })
    await manager.getByRole('button', { name: `Add ${stored.name} to conversation`, exact: true }).click()
    await manager.waitFor({ state: 'hidden' })
    const remove = p.getByRole('button', { name: `Remove document ${stored.name}`, exact: true })
    await remove.waitFor()
    await p.locator('[data-document-status="ready"]').waitFor()
    expect(await q.getByRole('button', { name: `Remove document ${stored.name}`, exact: true }).count()).toBe(0)
    output.push(await captureStableAria(
      page, `[data-session-pane="${pKey}"] [data-document-status="ready"]`, runtime.workspaceCwd,
    ))
    await q.locator('textarea').click()
    expect(await q.getByRole('button', { name: `Remove document ${stored.name}`, exact: true }).count()).toBe(0)
    await p.locator('textarea').click()
    await remove.click()
    await remove.waitFor({ state: 'hidden' })
    await expect.poll(() => p.getByRole('button', { name: 'Send message', exact: true }).isDisabled()).toBe(true)
    expect(new TextDecoder().decode((await runtime.ctx.userDocs.read(stored.docId)).data)).toBe(content)

    await caption.click()
    await page.getByRole('menuitem', { name: 'Exit workbench', exact: true }).click()
    await expect.poll(() => panes.count()).toBe(0)
    await page.getByRole('button', { name: 'Documents', exact: true }).click()
    await manager.getByText(stored.name, { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await manager.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: 'Choose from Documents', exact: true }).click()
    await manager.getByText(stored.name, { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await manager.waitFor({ state: 'hidden' })
    await caption.click()
    await page.getByRole('menuitem', { name: 'Picker A · 2/4', exact: true }).click()
    await page.getByRole('menu').waitFor({ state: 'hidden' })
    await expect.poll(() => p.locator('textarea').isEditable()).toBe(true)
    await p.getByRole('button', { name: 'Choose from Documents', exact: true }).click()
    await manager.getByText(stored.name, { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await manager.waitFor({ state: 'hidden' })
    expect(tripwire.pageErrors).toEqual([])
    if (MODE === 'refresh') await mkdir(SELECTION_EXPECTED_DIR, { recursive: true })
    await compareOrRefreshGolden(join(SELECTION_EXPECTED_DIR, 'document-picker.expected.md'), output.join('\n\n'), MODE)
  })

  it.skipIf(MODE === 'record')('shares the focused Session tools without clipping or changing action ownership', async () => {
    try {
      scaffold = await launchWebScaffold({ workbench: true, openInApp: false })
      const runtime = scaffold
      const seed = await readFile(SEED, 'utf8')
      const hostIds = []
      for (const name of ['header-one', 'header-two', 'header-three', 'header-four']) {
        const path = join(runtime.workspaceCwd, name)
        await mkdir(join(path, 'workspace'), { recursive: true })
        const workspace = await runtime.ctx.workspaceRegistry.create(path)
        const id = await seedSession(runtime, seed, name, undefined, path)
        await workspace.attachSession(id)
        await runtime.ctx.agents.resume({ resumeSessionId: id, setup: ctx => runtime.ctx.agentPresets.mount(ctx).then(() => undefined) })
        hostIds.push(id)
      }
      browser = await responsiveBrowser.launch()
      page = await browser.newPage({ viewport: { width: 2160, height: 900 }, locale: 'en-US' })
      const tripwire = watchConsole(page)
      onTestFailed(() => saveFailureShot(page, 'workbench-header-tools'))
      await page.goto(runtime.authenticatedUrl, { waitUntil: 'load' })
      const toolbar = page.locator('[data-workbench-toolbar]')
      await toolbar.waitFor({ timeout: 30_000 })
      await toolbar.getByRole('button', { name: 'Select workbench' }).click()
      await page.getByRole('menuitem', { name: /My workbench/ }).click()
      await page.locator('[data-workbench-empty-content]').waitFor()
      for (const name of ['header-one', 'header-two', 'header-three', 'header-four']) {
        await toolbar.getByRole('button', { name: 'Add conversation', exact: true }).click()
        const picker = page.getByRole('dialog', { name: 'Add conversation', exact: true })
        await picker.locator('button').filter({ hasText: name }).first().click()
        await picker.waitFor({ state: 'hidden' })
      }
      const panes = page.locator('[data-session-pane]')
      const tools = page.locator('[data-workbench-tools-host]')
      const header = tools.locator('[data-workbench-session-tools]:not([hidden])')
      const opener = tools.getByRole('button', { name: 'Open right sidebar', exact: true })
      await opener.waitFor()
      const expectedDir = fileURLToPath(new URL('./expected/workbench/header-tools/', import.meta.url))
      if (MODE === 'refresh') await mkdir(expectedDir, { recursive: true })
      const codingView = async (enabled: boolean): Promise<void> => {
        await page.getByRole('button', { name: 'Settings', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
        const toggle = dialog.getByRole('switch', { name: 'Show coding view', exact: true })
        await expect.poll(() => toggle.isEnabled()).toBe(true)
        if ((await toggle.getAttribute('aria-checked') === 'true') !== enabled) await toggle.click()
        await expect.poll(() => toggle.getAttribute('aria-checked')).toBe(String(enabled))
        await page.keyboard.press('Escape')
        await dialog.waitFor({ state: 'hidden' })
      }
      await codingView(true)
      await expect.poll(() => tools.getByRole('tab').count()).toBe(2)
      await compareOrRefreshGolden(join(expectedDir, 'coding-view.expected.md'),
        await captureStableAria(page, '[data-workbench-tools-host]', runtime.workspaceCwd), MODE)
      await page.setViewportSize({ width: 872, height: 230 })
      await expect.poll(() => toolbar.evaluate(node => node.getBoundingClientRect().height)).toBeLessThanOrEqual(52)
      await expectWorkbenchToolbarAllocation(toolbar)
      const shortControls = [
        toolbar.getByRole('button', { name: 'Select workbench', exact: true }),
        tools.getByRole('tab', { name: 'Chat', exact: true }),
        tools.getByRole('tab', { name: 'Trajectory', exact: true }),
        toolbar.getByRole('button', { name: 'Layout', exact: true }),
        toolbar.getByRole('button', { name: 'Add conversation', exact: true }),
        opener,
      ]
      const rows = []
      for (const control of shortControls) {
        await auditResponsiveControl(page, control, 'Short workbench toolbar action')
        const box = (await control.boundingBox())!
        rows.push(box.y + box.height / 2)
      }
      expect(Math.max(...rows) - Math.min(...rows), 'Short workbench toolbar actions share one row').toBeLessThanOrEqual(1)
      expect(await header.getByText('Current', { exact: true }).isVisible()).toBe(false)
      expect(await header.locator('[data-workbench-duplicate-title]').isVisible()).toBe(false)
      console.info('[workbench-short-toolbar]', JSON.stringify({ height: (await toolbar.boundingBox())!.height, centers: rows }))
      const shortDirectory = process.env.DSH_FEATURE_LAYOUT_SCREENSHOTS
      if (shortDirectory !== undefined) {
        await mkdir(shortDirectory, { recursive: true })
        await page.screenshot({ path: join(shortDirectory, 'workbench-short-toolbar.png'), animations: 'disabled' })
        await writeFile(join(shortDirectory, 'workbench-short-toolbar.aria.md'), await toolbar.ariaSnapshot() + '\n')
      }
      if (responsiveBrowserName === 'chromium') {
        const cdp = await page.context().newCDPSession(page)
        try {
          await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
          await expect.poll(() => page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true)
          await expect.poll(() => toolbar.evaluate(node => node.getBoundingClientRect().height)).toBeLessThanOrEqual(52)
          await expectWorkbenchToolbarAllocation(toolbar)
          const touchRows = []
          for (const control of shortControls) {
            await auditResponsiveControl(page, control, 'Short touch workbench toolbar action')
            const box = (await control.boundingBox())!
            expect(box.width).toBeGreaterThanOrEqual(44)
            expect(box.height).toBeGreaterThanOrEqual(44)
            touchRows.push(box.y + box.height / 2)
          }
          expect(Math.max(...touchRows) - Math.min(...touchRows)).toBeLessThanOrEqual(1)
          if (shortDirectory !== undefined) {
            await page.screenshot({ path: join(shortDirectory, 'workbench-short-toolbar-coarse.png'), animations: 'disabled' })
          }
        } finally {
          await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false })
          await cdp.detach()
        }
      }
      await page.setViewportSize({ width: 2160, height: 900 })
      await codingView(false)
      await expect.poll(() => header.count()).toBe(1)
      expect(await panes.locator('[data-slot="conversation.session.header"] > header').count()).toBe(0)
      expect(await panes.locator('[data-workbench-pane-header]').evaluateAll(nodes => nodes.every(node => node.getBoundingClientRect().height <= 36))).toBe(true)
      const originalToolHeight = await toolbar.evaluate(node => node.getBoundingClientRect().height)
      expect(originalToolHeight).toBeLessThanOrEqual(44)
      const selector = toolbar.getByRole('button', { name: 'Select workbench', exact: true })
      const firstTab = toolbar.getByRole('tab').first()
      await page.setViewportSize({ width: 390, height: 900 })
      await firstTab.click()
      await expect.poll(() => firstTab.getAttribute('aria-selected')).toBe('true')
      if (shortDirectory) await page.screenshot({ path: join(shortDirectory, 'phone-workbench.png'), animations: 'disabled' })
      await selector.click()
      await page.getByRole('menuitem', { name: 'Exit workbench', exact: true }).click()
      await expect.poll(() => panes.count()).toBe(0)
      const status = page.getByRole('button', { name: 'Session status', exact: true })
      await status.waitFor()
      expect(await selector.isVisible()).toBe(false)
      expect(await toolbar.count()).toBe(0)
      expect(await page.getByRole('button', { name: 'Chat status and actions' }).count()).toBe(0)
      await compareOrRefreshGolden(join(expectedDir, 'phone-tools.expected.md'), await status.ariaSnapshot(), MODE)
      if (shortDirectory) await page.screenshot({ path: join(shortDirectory, 'phone-chat.png'), animations: 'disabled' })
      await status.click()
      const phonePanel = page.locator('[data-session-panel="overlay"]')
      await phonePanel.waitFor()
      if (shortDirectory) await page.screenshot({ path: join(shortDirectory, 'phone-chat-tools.png'), animations: 'disabled' })
      await page.keyboard.press('Escape')
      await phonePanel.waitFor({ state: 'hidden' })
      expect(await status.evaluate(el => document.activeElement === el)).toBe(true)
      await page.setViewportSize({ width: 2160, height: 900 })
      await selector.click()
      await page.getByRole('menuitem', { name: /My workbench/u }).click()
      await expect.poll(() => panes.count()).toBe(4)
      await page.setViewportSize({ width: 390, height: 900 })
      await expect.poll(() => panes.count()).toBe(1)
      await toolbar.getByRole('tab').last().click()
      await page.setViewportSize({ width: 2160, height: 900 })
      await expect.poll(() => panes.count()).toBe(4)
      const agent = runtime.ctx.agents.get(hostIds[3]!)
      if (agent === undefined) throw new Error('The header fixture Session has no live Agent')
      await runtime.ctx.tools.execute({
        signal: new AbortController().signal,
        calls: [{
          type: 'tool-call', id: ToolCallId('workbench-header-job'), name: 'bash',
          arguments: JSON.stringify({ command: 'sleep 300', description: 'Verify workbench job controls', run_in_background: true }),
        }],
        agent,
      })
      const otherAgent = runtime.ctx.agents.get(hostIds[0]!)
      if (otherAgent === undefined) throw new Error('The first fixture Session has no live Agent')
      await runtime.ctx.tools.execute({
        signal: new AbortController().signal,
        calls: [{
          type: 'tool-call', id: ToolCallId('workbench-other-job'), name: 'bash',
          arguments: JSON.stringify({ command: 'sleep 301', description: 'Verify separate Session ownership', run_in_background: true }),
        }],
        agent: otherAgent,
      })
      const trigger = tools.getByRole('button', { name: '1 background job running', exact: true })
      await trigger.waitFor({ timeout: 15_000 })
      expect(await header.isVisible()).toBe(true)
      await compareOrRefreshGolden(join(expectedDir, 'job-tools.expected.md'),
        await captureStableAria(page, '[data-workbench-tools-host]', runtime.workspaceCwd), MODE)
      await trigger.focus()
      await page.keyboard.press('Enter')
      const menu = page.getByRole('list', { name: 'Background jobs', exact: true })
      await menu.waitFor()
      expect(await menu.getByRole('button', { name: 'Stop task sleep 300', exact: true }).count()).toBe(1)
      expect(await menu.getByRole('button', { name: 'Stop task sleep 301', exact: true }).count()).toBe(0)
      await panes.first().locator('[data-workbench-pane-header]').click()
      await menu.waitFor({ state: 'hidden' })
      await trigger.click()
      await menu.waitFor()
      expect(await menu.getByRole('button', { name: 'Stop task sleep 301', exact: true }).count()).toBe(1)
      expect(await menu.getByRole('button', { name: 'Stop task sleep 300', exact: true }).count()).toBe(0)
      await panes.last().getByRole('button', { name: 'Collapse pane', exact: true }).focus()
      await menu.waitFor({ state: 'hidden' })
      await trigger.click()
      await menu.waitFor()
      await panes.last().getByRole('button', { name: 'Collapse pane', exact: true }).focus()
      await page.keyboard.press('Space')
      await menu.waitFor({ state: 'hidden' })
      await panes.last().getByRole('button', { name: /^Expand pane .+/ }).click()
      await panes.last().locator('[data-workbench-pane-header]').click()
      await trigger.click()
      await menu.waitFor()
      for (const width of [1566, 1024]) {
        await page.setViewportSize({ width, height: 900 })
        await expect.poll(() => menu.evaluate((node) => {
          const rect = node.getBoundingClientRect()
          const hit = document.elementFromPoint(rect.right - 8, rect.top + rect.height / 2)
          return rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight && hit !== null && node.contains(hit)
        })).toBe(true)
      }
      await menu.getByRole('button', { name: 'Stop task sleep 300', exact: true }).click()
      await menu.getByRole('button', { name: 'Click again to confirm', exact: true }).click()
      await tools.getByRole('button', { name: '1 background job', exact: true }).waitFor({ timeout: 20_000 })
      await menu.getByRole('button', { name: 'Clear', exact: true }).click()
      await page.setViewportSize({ width: 390, height: 900 })
      await expect.poll(() => page.locator('[data-workbench-tools-host]').count()).toBe(0)
      await expect.poll(() => panes.count()).toBe(1)
      expect(await panes.locator('[data-slot="conversation.session.header"] > header').count()).toBe(1)
      await page.setViewportSize({ width: 2160, height: 900 })
      await expect.poll(() => toolbar.evaluate(node => node.getBoundingClientRect().height)).toBe(originalToolHeight)
      await expect.poll(() => header.count()).toBe(1)
      expect(tripwire.pageErrors).toEqual([])
    } catch (error) {
      if (page !== undefined) {
        await saveFailureShot(page, 'workbench-header-tools')
        console.info('[workbench-header-state]', (await page.locator('body').ariaSnapshot()).slice(0, 12000))
      }
      throw error
    }
  }, 180_000)

  it.skipIf(MODE === 'record')('isolates four panes, concurrent streams, approval, draft recovery, and background completion', async () => {
    // Keep each stream active until the browser observes its pane or closes it.
    const scratch = await mkdtemp(join(tmpdir(), 'dsh-workbench-replay-'))
    onTestFinished(() => rm(scratch, { recursive: true, force: true }))
    async function heldReply(name: string, fixture: string) {
      const recorded = await readFile(fixture, 'utf8')
      const [first] = deriveReplayScript(parseSessionLog(recorded))
      if (first?.kind !== 'chunks' || first.chunks.length < 2) throw new Error(`Missing streaming reply for ${name}`)
      const releaseFile = join(scratch, `${name}.release`)
      const override = join(scratch, `${name}.json`)
      const entry = { ...first, hold: { after: 1, releaseFile } }
      await writeFile(override, JSON.stringify({ patches: [{ at: 0, entry }] }))
      return { override, prompt: fixtureUserPrompts(recorded)[0]!, release: () => writeFile(releaseFile, '') }
    }
    const alpha = await heldReply('alpha', APPROVAL)
    const beta = await heldReply('beta', REPLY)
    const gamma = await heldReply('gamma', REPLY)
    scaffold = await launchWebScaffold({
      workbench: true,
      openInApp: false,
      replayFixture: APPROVAL,
      replayOverride: alpha.override,
      replayChildFixtures: [REPLY, REPLY],
      replayChildOverrideFiles: [beta.override, gamma.override],
      paceMs: 15,
    })
    const runtime = scaffold
    const events = new Map<string, SessionEvent[]>()
    const assistantFrames = new Map<string, number>()
    scaffold.ctx.on('session/event', (session: Session, event: SessionEvent) => {
      const log = events.get(session.id) ?? []
      log.push(event)
      events.set(session.id, log)
    })
    scaffold.ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (frame.type !== 'chunk') return
      assistantFrames.set(agent.session.id, (assistantFrames.get(agent.session.id) ?? 0) + 1)
    })
    // Seed one content-bearing Session per Workspace through the production
    // persistence and Workspace registry paths; the chooser's history list
    // hides blank Sessions, and attachSession validates the header cwd against
    // the workspace path. The browser exercises chooser selection and pane
    // binding; no Session internals are injected.
    const seed = await readFile(SEED, 'utf8')
    const workspaceIds: string[] = []
    const hostIds: string[] = []
    for (const name of ['alpha', 'beta', 'gamma', 'delta-with-a-long-workspace-name']) {
      const path = join(scaffold.workspaceCwd, name)
      await mkdir(path)
      await mkdir(join(path, 'workspace'))
      const workspace = await scaffold.ctx.workspaceRegistry.create(path)
      const session = await seedSession(scaffold, seed, `workbench-${name}`, undefined, path)
      hostIds.push(session)
      await workspace.attachSession(session)
      await scaffold.ctx.agents.resume({
        resumeSessionId: session,
        setup: agentCtx => runtime.ctx.agentPresets.mount(agentCtx).then(() => undefined),
      })
      workspaceIds.push(workspace.id)
    }
    browser = await responsiveBrowser.launch()
    page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, locale: 'en-US' })
    const sockets: string[] = []
    page.on('websocket', (socket) => { sockets.push(socket.url()) })
    const tripwire = watchConsole(page)
    onTestFailed(() => saveFailureShot(page, 'workbench'))
    const requestedHistory = Promise.withResolvers<undefined>()
    const releasedHistory = Promise.withResolvers<undefined>()
    releaseStartupHistory = () => { releasedHistory.resolve(undefined) }
    let held = false
    await page.route(/\/api\/session\.history(?:\?.*)?$/, async (route) => {
      if (!held) {
        held = true
        requestedHistory.resolve(undefined)
        await releasedHistory.promise
      }
      await route.continue()
    })
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await requestedHistory.promise
    const toolbar = page.locator('[data-workbench-toolbar]')
    await toolbar.waitFor({ timeout: 30_000 })
    // History completion moves the same root controls from Hero to title row;
    // an already-open menu must survive without a second opening gesture.
    await toolbar.getByRole('button', { name: 'Select workbench' }).click()
    await page.getByRole('menuitem', { name: /My workbench/ }).waitFor()
    releasedHistory.resolve(undefined)
    await page.locator('[class*="titleRow"] [data-workbench-toolbar]').waitFor()
    expect(await toolbar.getByRole('button', { name: 'Select workbench' }).getAttribute('aria-expanded')).toBe('true')
    await page.getByRole('menuitem', { name: /My workbench/ }).click()
    await page.locator('[data-workbench-empty-content]').waitFor({ timeout: 30_000 })
    for (const workspaceId of workspaceIds) {
      await toolbar.getByRole('button', { name: 'Add conversation', exact: true }).click()
      const picker = page.getByRole('dialog', { name: 'Add conversation', exact: true })
      const name = ['alpha', 'beta', 'gamma', 'delta-with-a-long-workspace-name'][workspaceIds.indexOf(workspaceId)]!
      await picker.locator('button').filter({ hasText: name }).first().click()
      await picker.waitFor({ state: 'hidden' })
    }
    const panes = page.locator('[data-session-pane]')
    expect(await panes.count()).toBe(4)
    const firstHeader = panes.first().locator('[data-workbench-pane-header]')
    const lastHeader = panes.last().locator('[data-workbench-pane-header]')
    const firstActions = firstHeader.locator('[class*="paneActions"]')
    const lastActions = lastHeader.locator('[class*="paneActions"]')
    await toolbar.hover()
    await expect.poll(() => firstActions.evaluate(node => getComputedStyle(node).opacity)).toBe('0')
    await expect.poll(() => lastActions.evaluate(node => getComputedStyle(node).opacity)).toBe('1')
    const titleBounds = await firstHeader.locator('strong').boundingBox()
    await firstHeader.hover()
    await expect.poll(() => firstActions.evaluate(node => getComputedStyle(node).opacity)).toBe('1')
    expect(await firstHeader.locator('strong').boundingBox()).toEqual(titleBounds)
    await toolbar.getByRole('button', { name: 'Add conversation', exact: true }).focus()
    await toolbar.hover()
    await expect.poll(() => firstActions.evaluate(node => getComputedStyle(node).opacity)).toBe('0')
    await page.keyboard.press(nativeTabKey())
    await expect.poll(() => firstHeader.evaluate(node => node.contains(document.activeElement))).toBe(true)
    await expect.poll(() => firstActions.evaluate(node => getComputedStyle(node).opacity)).toBe('1')
    await firstHeader.getByRole('button', { name: 'More pane actions', exact: true }).click()
    await page.getByRole('menu').hover()
    expect(await firstActions.evaluate(node => getComputedStyle(node).opacity)).toBe('1')
    await page.keyboard.press('Escape')
    for (const [width, visiblePanes] of [[1566, 4], [1024, 4], [600, 1], [375, 1], [1920, 4]] as const) {
      await page.setViewportSize({ width, height: 900 })
      await expect.poll(() => panes.count()).toBe(visiblePanes)
      expect(await page.locator('[data-workbench-row]').count()).toBe(1)
      await expect.poll(() => page.locator('[data-workbench-row]').evaluateAll(rows => rows.every((row) => {
        const bounds = row.getBoundingClientRect()
        const first = row.firstElementChild!.getBoundingClientRect()
        const last = row.lastElementChild!.getBoundingClientRect()
        return Math.abs(first.left - bounds.left) < 1 && Math.abs(last.right - bounds.right) < 1
          && Math.abs(bounds.height - row.parentElement!.clientHeight) < 1
      }))).toBe(true)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      if (width === 1024) {
        const roster = page.getByRole('list', { name: 'Panes', exact: true }).locator('[class*="sidebarPaneFocus"]')
        await roster.first().click()
        await expect.poll(() => page.locator('[data-workbench-grid]').evaluate(node => node.scrollLeft)).toBe(0)
        await roster.last().click()
        await expect.poll(() => page.locator('[data-workbench-grid]').evaluate((node) => {
          const pane = node.querySelector('[data-session-pane][data-active]')!
          return pane.getBoundingClientRect().right <= node.getBoundingClientRect().right + 1
        })).toBe(true)
      }
    }
    const ids = await panes.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-session-pane')!))
    const [a, b, c, d] = ids.map(id => page.locator(`[data-session-pane="${id}"]`)) as [Locator, Locator, Locator, Locator]
    await d.locator('textarea').first().fill('Delta draft survives pane changes')
    await a.locator('[aria-label^="Access mode"]').click()
    await page.getByRole('menuitem', { name: 'Read only', exact: true }).click()
    try {
      await prompt(a, alpha.prompt)
      await expect.poll(() => (assistantFrames.get(hostIds[0]!) ?? 0) > 0, { timeout: 30_000 }).toBe(true)
      await prompt(b, beta.prompt)
      await expect.poll(() => (assistantFrames.get(hostIds[1]!) ?? 0) > 0, { timeout: 30_000 }).toBe(true)
      await a.locator('[data-state="ongoing"]').first().waitFor({ timeout: 30_000 })
      await b.locator('[data-state="ongoing"]').first().waitFor({ timeout: 30_000 })
    } finally {
      await Promise.all([alpha.release(), beta.release()])
    }
    const approval = a.locator('[data-approval-key]')
    try {
      await approval.waitFor({ timeout: 60_000 })
    } catch (error) {
      const ongoing = await a.locator('[data-state="ongoing"]').count()
      const paneCount = await panes.count()
      const frameFacts = Object.fromEntries(hostIds.map(id => [id, assistantFrames.get(id) ?? 0]))
      const eventFacts = Object.fromEntries(hostIds.map(id => [id, (events.get(id) ?? []).map(row => row.type).slice(-8)]))
      console.error(`[workbench evidence] ongoing=${ongoing} panes=${paneCount} frames=${JSON.stringify(frameFacts)} tailEvents=${JSON.stringify(eventFacts)}`)
      throw error
    }
    try {
      await prompt(c, gamma.prompt)
      await expect.poll(() => (assistantFrames.get(hostIds[2]!) ?? 0) > 0, { timeout: 30_000 }).toBe(true)
      await c.getByRole('button', { name: 'Close pane', exact: true }).click()
      await c.waitFor({ state: 'detached', timeout: 30_000 })
    } finally {
      await gamma.release()
    }
    await expect.poll(() => events.get(hostIds[2]!)?.some(event => event.type === 'turn/end'), { timeout: 60_000 }).toBe(true)
    expect(await panes.count()).toBe(3)
    expect(await approval.count()).toBe(1)
    expect(await d.locator('textarea').first().inputValue()).toBe('Delta draft survives pane changes')
    await approval.getByRole('button', { name: 'Allow once', exact: true }).click()
    await expect.poll(() => events.get(hostIds[0]!)?.some(event => event.type === 'turn/end'), { timeout: 60_000 }).toBe(true)
    expect(await approval.count()).toBe(0)
    expect(sockets.length).toBe(2)
    await compareOrRefreshGolden(join(SNAPSHOTS, 'toolbar.expected.md'), await captureStableAria(page, '[data-workbench-toolbar]', scaffold.workspaceCwd), MODE)
    await page.setViewportSize({ width: 600, height: 900 })
    await expect.poll(() => panes.count()).toBe(1)
    expect(await toolbar.getByRole('tab').count()).toBe(3)
    await toolbar.getByRole('tab').last().click()
    expect(await panes.locator('textarea').first().inputValue()).toBe('Delta draft survives pane changes')
    await compareOrRefreshGolden(join(SNAPSHOTS, 'tabs.expected.md'), await captureStableAria(page, '[data-workbench-toolbar]', scaffold.workspaceCwd), MODE)
    await page.reload({ waitUntil: 'load' })
    await page.locator('[data-session-pane]').waitFor({ timeout: 30_000 })
    await expect.poll(() => page.locator('[data-session-pane] textarea').first().inputValue()).toBe('Delta draft survives pane changes')
    const activePane = await panes.getAttribute('data-session-pane')
    await toolbar.getByRole('button', { name: 'Select workbench' }).click()
    await page.getByRole('menuitem', { name: 'Exit workbench', exact: true }).click()
    expect(await page.locator('[data-session-pane]').count()).toBe(0)
    expect(await page.locator('textarea').first().inputValue()).toBe('Delta draft survives pane changes')
    await openDefaultWorkbench(page)
    expect(await toolbar.getByRole('tab').count()).toBe(3)
    expect(await panes.getAttribute('data-session-pane')).toBe(activePane)
    await expect.poll(() => panes.locator('textarea').first().inputValue()).toBe('Delta draft survives pane changes')
    expect(tripwire.pageErrors).toEqual([])
  }, 240_000)
})
