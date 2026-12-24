/** Keyless browser acceptance of the automatic-compaction slider and the compaction one selection causes. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-compaction-threshold'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ReplayEntry } from '@deepseek-ai/dsh-llm-replay'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { responsiveBrowser } from './responsive-browser.ts'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden, expandTurnProcesses, launchWebScaffold, watchConsole, webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/compaction-position', import.meta.url))
const MODE = webSnapshotMode()
const CONTEXT_WINDOW = 262_000
/** About 45,000 estimated tokens: one fills the conversation tail a compaction keeps, so the turns before it are summarized. */
const LONG_REPLY = Array.from({ length: 195 }, (_, line) =>
  `Finding ${line + 1}: ${'the deployment record names its owner and rollback step. '.repeat(16)}`).join('\n\n')

function reply(text: string, inputTokens: number, outputTokens: number): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens, outputTokens } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

describe.skipIf(MODE === 'record')('web e2e: automatic compaction position', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let scratch: string
  let tripwire: ReturnType<typeof watchConsole>
  let logged: SessionEvent[]

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'dsh-compaction-position-'))
    logged = []
  })

  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail') await saveFailureShot(page, 'web-e2e-compaction-position')
    try { await browser?.close() } finally {
      try { await scaffold?.close() } finally { await rm(scratch, { recursive: true, force: true }) }
    }
  })

  async function open(entries: ReplayEntry[]): Promise<void> {
    const replayOverride = join(scratch, 'replay.override.json')
    await writeFile(replayOverride, JSON.stringify(entries))
    scaffold = await launchWebScaffold({
      replayFixture: join(scratch, 'override-only.jsonl'), replayOverride, replayContextWindow: CONTEXT_WINDOW,
    })
    scaffold.ctx.on('session/event', (_session, event) => { logged.push(event) })
    browser = await responsiveBrowser.launch()
    page = await newEnglishPage(browser)
    page.setDefaultTimeout(10_000)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }

  async function send(prompt: string): Promise<void> {
    await page.locator('textarea:enabled').last().fill(prompt)
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
  }

  async function ask(prompt: string): Promise<void> {
    const settled = scaffold.whenTurnSettled()
    await send(prompt)
    await settled
  }

  const control = () => page.getByRole('region', { name: 'Compact at', exact: true })
  const slider = () => page.getByRole('slider', { name: 'Compact at', exact: true })

  async function openPanel(): Promise<void> {
    await page.getByRole('button', { name: /% of context used|context used/i }).filter({ visible: true }).last().click()
    await control().waitFor()
  }

  /** Drag the slider to one share of the window and release it. */
  async function drag(percent: number): Promise<void> {
    // The panel re-anchors one frame after its height changes; hovering waits until the slider rests.
    await slider().hover()
    const box = (await slider().boundingBox())!
    const { min, max, value } = await slider().evaluate((input: HTMLInputElement) => (
      { min: Number(input.min), max: Number(input.max), value: input.valueAsNumber }))
    // The browser keeps the thumb inside the track, so its centre travels the width minus one thumb.
    const thumb = 16
    const x = (at: number): number => box.x + thumb / 2 + (at - min) / (max - min) * (box.width - thumb)
    const y = box.y + box.height / 2
    await page.mouse.move(x(value), y)
    await page.mouse.down()
    await page.mouse.move(x(percent), y, { steps: 8 })
    await page.mouse.up()
  }

  const selections = () => logged.filter(event => event.type === 'compaction/threshold').map(event => event.data)

  /** The smallest share and the size after a compaction include the system prompt, whose length varies by checkout path. */
  async function capture(name: string): Promise<void> {
    const aria = await captureStableAria(page, '[role="dialog"] section', scaffold.workspaceCwd)
    const min = await slider().getAttribute('min')
    await compareOrRefreshGolden(join(SNAPSHOT_DIR, `${name}.expected.md`),
      aria.replace(`text: ${min}%`, 'text: "{{min}}%"').replace(/(→ )~?[\d.]+K/, '$1{{after}}'), MODE)
  }

  it('saves a later position on release and compacts early only after confirmation', async () => {
    const releaseFile = join(scratch, 'summary-released')
    await open([
      { kind: 'chunks', chunks: reply(LONG_REPLY, 12_000, 45_000) },
      { kind: 'chunks', chunks: reply(LONG_REPLY, 57_000, 45_000) },
      { kind: 'chunks', chunks: reply(LONG_REPLY, 102_000, 45_000) },
      { kind: 'chunks', chunks: reply('COMPACTED_SUMMARY of the deployment findings.', 150_000, 200), hold: { after: 1, releaseFile } },
      { kind: 'chunks', chunks: reply('OWNERS_REPLY done.', 60_000, 100) },
    ])
    await ask('List every deployment finding.')
    await ask('List the staging findings.')
    await ask('List the production findings.')
    await openPanel()
    await capture('automatic')
    expect(selections()).toEqual([])

    const automatic = await slider().inputValue()
    await drag(80)
    await expect.poll(selections).toMatchObject([{ percent: 80, applies: 'now' }])
    await control().getByRole('button', { name: 'Make my default', exact: true }).click()
    await control().getByText('New chats use this too', { exact: true }).waitFor()
    await capture('selected')

    await drag(50)
    const confirm = control().getByRole('alertdialog')
    await confirm.waitFor()
    await capture('confirming')
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).click()
    await confirm.waitFor({ state: 'detached' })
    expect(await slider().inputValue()).toBe('80')
    expect(selections()).toHaveLength(1)

    await drag(50)
    await confirm.getByRole('button', { name: 'Confirm', exact: true }).click()
    await expect.poll(() => selections().at(-1)).toMatchObject({ percent: 50, applies: 'now' })
    expect(logged.some(event => event.type === 'compaction/start')).toBe(false)
    await page.keyboard.press('Escape')

    const settled = scaffold.whenTurnSettled()
    await send('Continue with the owners.')
    await page.getByText('Compacting context', { exact: false }).first().waitFor()
    await writeFile(releaseFile, '')
    await settled
    await page.getByText('OWNERS_REPLY done.', { exact: true }).waitFor()
    await expandTurnProcesses(page)
    await page.getByRole('button', { name: /Context compacted/ }).waitFor()
    expect(await page.getByText('Compacting context', { exact: false }).count()).toBe(0)

    await openPanel()
    await control().getByRole('button', { name: 'Use automatic', exact: true }).click()
    await expect.poll(() => selections().at(-1)).toMatchObject({ percent: null, applies: 'now' })
    await expect.poll(() => slider().inputValue()).toBe(automatic)
    expect(tripwire.pageErrors).toEqual([])
    await assertFixtureInventory(SNAPSHOT_DIR, [
      'automatic.expected.md', 'confirming.expected.md', 'selected.expected.md',
    ])
  }, 120_000)
})
