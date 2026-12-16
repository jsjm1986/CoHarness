/** A live Web turn through the dedicated verification tool, with a denying project authority and no SSH credentials. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  captureStableAria, compareOrRefreshGolden, expandTurnProcesses, fixtureUserPrompts, launchWebScaffold,
  selectedSessionFixture, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage } from './support.ts'

const DIR = fileURLToPath(new URL('../../../snapshots/web/verify-on-host/', import.meta.url))
const PACKAGE = fileURLToPath(new URL('../../../packages/experimental/tool-verify-host/package.json', import.meta.url))
const MODE = webSnapshotMode()

it.skipIf(MODE === 'record')('reports an unauthorized verification host without a transfer, prompt for an SSH login or retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-verify-web-'))
  const resources: { scaffold?: WebScaffold; browser?: Browser } = {}
  onTestFinished(async () => {
    try { await resources.browser?.close() } finally {
      try { await resources.scaffold?.close() } finally { await rm(root, { force: true, recursive: true }) }
    }
  })
  const fixture = await selectedSessionFixture(join(DIR, 'session.v7.jsonl'))
  const [prompt] = fixtureUserPrompts(await readFile(fixture, 'utf8'))
  if (!prompt) throw new Error('Missing verification prompt')
  const overlay = join(root, 'verify.patch.yml')
  await writeFile(overlay, [
    '- insert:', '    - id: tool-verify-host', "      name: '@deepseek-ai/dsh-experimental-tool-verify-host'",
    '      config:', '        enabled: true', '',
  ].join('\n'))
  const scaffold = resources.scaffold = await launchWebScaffold({
    extraInstallAnchors: [PACKAGE], extraOverlayPath: overlay, replayFixture: fixture,
  })
  const events: SessionEvent[] = []
  scaffold.ctx.on('session/event', (_session, event) => { events.push(event) })
  expect(scaffold.ctx.get('workspaceChanges')).toBeDefined()
  expect(scaffold.ctx.tools.schemas().some(tool => tool.name === 'verify_on_host')).toBe(false)
  const resolveForTool = vi.fn(async () => { throw new Error('The selected verification machine is unavailable to this operator.') })
  await scaffold.ctx.plugin({ apply(ctx) {
    ctx.provide('verificationAuthorization', { resolveForTool, onInvalidated: () => ({ [Symbol.dispose]() {} }) })
  } })
  await expect.poll(() => scaffold.ctx.tools.schemas().some(tool => tool.name === 'verify_on_host')).toBe(true)
  const browser = resources.browser = await chromium.launch()
  const page = await newEnglishPage(browser), tripwire = watchConsole(page)
  await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
  await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  await connectFreshWorkspace(page, scaffold.workspaceCwd)
  const input = page.locator('textarea').first()
  await input.fill(prompt)
  const settled = scaffold.whenTurnSettled()
  await input.press('Enter')
  await settled
  expect(resolveForTool).toHaveBeenCalledExactlyOnceWith(8, expect.objectContaining({ action: 'verify' }), expect.any(AbortSignal))
  const header = events.find(event => event.type === 'request/header')
  if (header?.type !== 'request/header') throw new Error('No recorded model request')
  const tools = header.data.header.tools
  expect(tools?.some(schema => schema.name === 'verify_on_host')).toBe(true)
  expect(events.filter(event => event.type === 'tool/result').map(event => event.data.message)).toMatchObject([{
    isError: true, content: [{ type: 'text', text: 'Error: The selected verification machine is unavailable to this operator.' }],
  }])
  await page.getByText('Verification unavailable.', { exact: true }).waitFor({ timeout: 10_000 })
  await expandTurnProcesses(page)
  await compareOrRefreshGolden(join(DIR, 'tool-schemas.expected.json'), JSON.stringify({ initial: tools, changes: [] }, null, 2), MODE)
  await compareOrRefreshGolden(join(DIR, 'ui.expected.md'), await captureStableAria(page, '[data-conversation-region="chat"]', scaffold.workspaceCwd), MODE)
  expect(tripwire.pageErrors).toEqual([])
}, 90_000)
