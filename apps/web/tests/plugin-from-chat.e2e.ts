/** A separate Creator root cites finished work, without sending or consuming the original draft. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import type {} from '@deepseek-ai/dsh-session-reference/types'
import type {} from '@deepseek-ai/dsh-workspace'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ReplayEntry } from '@deepseek-ai/dsh-llm-replay'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { responsiveBrowser } from './responsive-browser.ts'
import { compareOrRefreshGolden, launchWebScaffold, seedSession, webSnapshotMode } from './scaffold.ts'
import { waitForOptionalSettled } from './support.ts'

const mode = webSnapshotMode()
const file = 'order-review/index.js'

it.skipIf(mode === 'record').each(['zh', 'en'])('starts Creator with a resolved chat reference (%s)', async (language) => {
  const zh = language === 'zh'
  const title = zh ? '每日订单核对' : 'Daily order reconciliation'
  const user = zh ? '按订单号合并重复订单，空号单独列出。' : 'Merge duplicate orders by ID. List missing IDs separately.'
  const result = zh ? '合并后为 16 项' : '16 remain'
  const assistant = zh ? '清单共 18 项，合并后为 16 项。原表保持不变。' : 'Checked 18 rows, 16 remain. The source is unchanged.'
  const original = zh ? '原对话草稿请保留' : 'Keep the original draft'
  const text = zh ? '订单去重插件草稿' : 'Order deduplication plugin draft'
  const dir = await mkdtemp(join(tmpdir(), 'dsh-plugin-draft-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  // The write can only replay if the source assistant's result reaches Creator's actual model request.
  const call = ToolCallId('call_draft')
  const args = JSON.stringify({ file_path: file, content: '// {{fromRequest:' + result + '}}\n'
    + 'export function apply(ctx) {\n  ctx.provide("orders", rows => ({ ids: [...new Set(rows.map(r => r.id).filter(Boolean))], missing: rows.filter(r => !r.id) }))\n}\n' })
  const script: ReplayEntry[] = [
    { kind: 'chunks', chunks: [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: call, name: 'write', argumentsDelta: args },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: call, name: 'write', arguments: args } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ] },
    { kind: 'chunks', chunks: [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text },
      { type: 'block-end', index: 0, block: { type: 'text', text } },
      { type: 'finish', reason: { kind: 'stop' } },
    ] },
  ]
  const replayOverride = join(dir, 'creator.json')
  await writeFile(replayOverride, JSON.stringify(script))
  const scaffold = await launchWebScaffold({ replayFixture: join(dir, 'override-only.jsonl'), replayOverride })
  onTestFinished(() => scaffold.close())
  const id = await seedSession(scaffold, createChatScrollFixture({
    markerPrefix: 'review', title, turns: 1, opening: { user, assistant },
  }).log, 'session-order-review', 'standard')
  if (zh) await (await scaffold.ctx.workspaceRegistry.create(scaffold.workspaceCwd)).attachSession(id)
  const browser = await responsiveBrowser.launch()
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: zh ? 'zh-CN' : 'en-US', colorScheme: zh ? 'dark' : 'light',
    viewport: { width: 1366, height: 850 } })
  const capture = async (name: string) => {
    const target = process.env.DSH_MOBILE_SCREENSHOTS
    if (target) await page.screenshot({ path: join(target, name + '-' + language + '.png'), animations: 'disabled' })
  }
  await page.goto(scaffold.authenticatedUrl)
  await waitForOptionalSettled(page)
  const row = page.locator('[role="treeitem"][data-row-key*="session-order-review"]').first()
  if (!zh && !await row.isVisible()) await page.getByText('Independent sessions', { exact: true }).first().click()
  await row.click()
  await page.getByText(assistant, { exact: true }).first().waitFor()
  const input = page.locator('textarea').first()
  await input.fill(original)
  await row.hover()
  await row.getByRole('button').first().click()
  const menu = page.getByRole('menuitem', { name: zh ? '从对话创建插件' : 'Create plugin from chat' })
  await menu.waitFor()
  await capture('menu')
  await menu.click()
  await expect.poll(() => input.inputValue()).toContain('@' + title)
  const prompt = await input.inputValue()
  await page.getByText(zh ? '创造模式' : 'Creator mode', { exact: true }).first().waitFor()
  const target = scaffold.ctx.agents.list().find(agent => agent.session.id !== id)
  expect(target?.session.header.agentPreset).toBe('cordis')
  expect(target?.session.header.parentSession).toBeUndefined()
  expect(target?.session.snapshotEvents().some(event => event.type === 'user/message')).toBe(false)
  await capture('draft')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => input.inputValue()).toBe(prompt)
  await capture('draft-mobile')
  await page.setViewportSize({ width: 1366, height: 850 })
  await input.press('Enter')
  await page.getByText(text, { exact: true }).first().waitFor()
  await capture('sent')
  const context = target?.session.snapshotEvents().find(event =>
    event.type === 'user/message' && event.data.source?.kind === 'session-reference')
  expect(context).toMatchObject({ data: { source: { references: [{ sessionId: id }] } } })
  expect(JSON.stringify(context)).toContain(assistant)
  expect(JSON.stringify(context)).not.toContain(original)
  expect(await readFile(join(scaffold.workspaceCwd, file), 'utf8')).toContain(result)
  await row.click()
  await expect.poll(() => input.inputValue()).toBe(original)
  await capture('source')
  await scaffold.ctx.settings.update(settingsNamespace('agent-presets'), { modeSelectionEnabled: false })
  const before = scaffold.ctx.agents.list().map(agent => agent.session.id)
  await row.hover()
  await row.getByRole('button').first().click()
  await menu.click()
  await page.getByText(zh ? '当前无法使用创造模式' : 'Creator mode unavailable', { exact: true }).waitFor()
  expect(scaffold.ctx.agents.list().map(agent => agent.session.id)).toEqual(before)
  expect(await input.inputValue()).toBe(original)
  await compareOrRefreshGolden(fileURLToPath(new URL('./expected/plugin-from-chat/' + language + '.expected.md', import.meta.url)),
    [user, assistant, prompt, file, text].join('\n'), mode)
})
