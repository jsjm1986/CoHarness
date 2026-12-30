/** The user asks in chat. The two root Agents use the dedicated conversation tool. */
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Page } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import { RpcId } from '@deepseek-ai/dsh-host-apiproxy/api'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ReplayEntry } from '@deepseek-ai/dsh-llm-replay'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { compareOrRefreshGolden, launchWebScaffold, seedSession, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { expandOwningTurnProcess, newEnglishPage, waitForOptionalSettled } from './support.ts'

const mode = webSnapshotMode()

async function capture(page: Page, name: string) {
  const dir = process.env.DSH_MOBILE_SCREENSHOTS
  if (dir) await page.screenshot({ path: join(dir, 'thread-' + name + '.png'), animations: 'disabled' })
}
const expected = fileURLToPath(new URL('./expected/thread-messaging/', import.meta.url))

function response(text: string, releaseFile?: string): ReplayEntry {
  return {
    kind: 'chunks',
    chunks: [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text },
      { type: 'block-end', index: 0, block: { type: 'text', text } },
      { type: 'usage', usage: { inputTokens: 120, outputTokens: 10 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
    ...(releaseFile === undefined ? {} : { hold: { after: 1, releaseFile } }),
  }
}

function toolCall(call: string, threadId: string, message: string, releaseFile?: string): ReplayEntry {
  const address = threadId === 'reply:' || threadId === 'reply:ask:' ? '{{fromRequest:' + threadId + '[0-9a-f]{16}}}' : threadId
  return callTool(call, 'send_thread_message', { threadId: address, message }, releaseFile)
}

function changeCall(call: string, threadId: string, message: string): ReplayEntry {
  return callTool(call, 'send_thread_message', { threadId, message, intent: 'change' })
}

function callTool(call: string, name: string, input: object, releaseFile?: string): ReplayEntry {
  const id = ToolCallId(call), args = JSON.stringify(input)
  return { kind: 'chunks', ...(releaseFile ? { hold: { after: 1, releaseFile } } : {}), chunks: [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } },
    { type: 'usage', usage: { inputTokens: 200, outputTokens: 20 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ] }
}

type Opening = { title: string; user: string; assistant: string }

async function pair(script: (release: string) => { outgoing: ReplayEntry[]; incoming: ReplayEntry[] | null; another?: ReplayEntry[] },
  openings?: [Opening, Opening]) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-thread-agents-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const sender = join(dir, 'sender.json')
  const release = join(dir, 'release')
  const { outgoing, incoming, another } = script(release)
  await writeFile(sender, JSON.stringify(outgoing))
  const fixtures: string[] = []
  const scripts: string[] = []
  // A seeded recipient without a model turn must not claim a child replay slot.
  if (incoming !== null) {
    const receiver = join(dir, 'receiver.json')
    const shell = join(dir, 'receiver.jsonl')
    await writeFile(receiver, JSON.stringify(incoming))
    await writeFile(shell, '{"type":"session","version":0,"id":"recorded-receiver","createdAt":1784998084443}\n')
    fixtures.push(shell)
    scripts.push(receiver)
  }
  if (another) {
    const extra = join(dir, 'reviewer.jsonl')
    const override = join(dir, 'reviewer.json')
    await writeFile(extra, '{"type":"session","version":0,"id":"recorded-reviewer","createdAt":1784998084444}\n')
    await writeFile(override, JSON.stringify(another))
    fixtures.push(extra)
    scripts.push(override)
  }
  const scaffold = await launchWebScaffold({ replayFixture: join(dir, 'override-only.jsonl'), replayOverride: sender,
    replayChildFixtures: fixtures, replayChildOverrideFiles: scripts })
  onTestFinished(() => scaffold.close())
  const { ctx } = scaffold
  const seed = async (id: string, title: string, opening?: Opening) => await seedSession(scaffold,
    createChatScrollFixture({ markerPrefix: id, title: opening?.title ?? title, turns: 1, ...(opening && { opening }) }).log, id)
  const source = await seed('sender', 'Release planning', openings?.[0])
  const destination = await seed('recipient', 'Build verification', openings?.[1])
  if (another) await seed('reviewer', 'Reviewer')
  return { scaffold, ctx, source, destination, release }
}

async function checkDecisionLayout(page: Page, name: string) {
  const panel = page.locator('[data-question-key] section').first()
  const desktop = page.viewportSize()!
  const verify = async (label: string) => {
    await expect.poll(() => panel.evaluate((card) => {
      const area = card.getBoundingClientRect()
      const heading = card.querySelector('h2')!
      const title = heading.getBoundingClientRect()
      const text = document.createRange()
      text.selectNodeContents(heading)
      const body = card.querySelector('[data-question-scroll] > :first-child')!.getBoundingClientRect()
      const close = card.querySelector('header button')!.getBoundingClientRect()
      return area.left >= 0 && area.right <= window.innerWidth && card.scrollWidth <= card.clientWidth
        && body.left - area.left >= 16 && Math.abs(body.left - title.left) < 1
        && Math.abs((area.right - body.right) - (title.left - area.left)) < 1
        && [...text.getClientRects()].every(line => line.top >= close.bottom || line.right <= close.left)
        && body.top >= title.bottom && body.bottom <= area.bottom
    })).toBe(true)
    const dir = process.env.DSH_MOBILE_SCREENSHOTS
    if (dir) await panel.screenshot({
      path: join(dir, 'thread-' + label + '.png'), animations: 'disabled',
    })
  }
  if (process.env.DSH_MOBILE_SCREENSHOTS) {
    await page.locator('[data-conversation-scroll]').first().evaluate((node) => { node.scrollTop = node.scrollHeight })
  }
  await page.mouse.move(8, 8)
  await verify(name)
  if (name === 'approval-zh') await capture(page, 'approval-page')
  await page.setViewportSize({ width: 390, height: 844 })
  try { await verify(name + '-mobile') } finally { await page.setViewportSize(desktop) }
}

async function switchToChinese(page: Page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'English' }).click()
  await page.getByRole('menuitem', { name: '中文' }).click()
  await page.getByRole('dialog', { name: '设置' }).getByRole('button', { name: '关闭' }).click()
  await page.getByRole('dialog', { name: '设置' }).waitFor({ state: 'hidden' })
}

async function openSource(scaffold: WebScaffold, source: string) {
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser, 840)
  page.setDefaultTimeout(12_000)
  const errors = watchConsole(page)
  const calls: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.includes('threadMessages')) calls.push(path)
  })
  const choose = (id: string) => page.locator('[role="treeitem"][data-row-key*="' + id + '"]').click()
  await page.goto(scaffold.authenticatedUrl)
  await waitForOptionalSettled(page)
  await page.getByText('Independent sessions', { exact: true }).click()
  await choose(source)
  await page.getByText(/CHAT_SCROLL_sender_ASSISTANT/).first().waitFor()
  const input = page.locator('textarea').first()
  const submit = async (prompt: string) => {
    await input.fill(prompt)
    await input.press('Enter')
  }
  return { page, choose, input, submit, calls, errors }
}

it.skipIf(mode === 'record')('keeps three exchanges on the original chats after both are renamed and prevents unrelated relay', async () => {
  const task = 'Report build status'
  const question = 'Which branch should I check?'
  const branch = 'Check the release branch'
  const result = 'Build passed on release'
  const followup = 'Verify the integration tests on that branch too'
  const conclusion = 'All 36 integration tests passed on release'
  const { scaffold, ctx, source, destination, release } = await pair(file => ({
    outgoing: [
      changeCall('contact', 'Build verification', task), response('Requested verification'),
      toolCall('clarify', 'Build verification', branch, file + '2'), response('Branch specified'),
      toolCall('followup', 'reply:ask:', followup, file + '4'), response('Checking integration tests'),
      toolCall('relay', 'chat:Unrelated', 'Do not forward', file + '6'), response('Release build and 36 tests passed'),
    ],
    incoming: [
      toolCall('ask', 'reply:', question, file + '1'), response('Asked about branch'),
      toolCall('build', 'reply:', result, file + '3'), response('Reported build'),
      toolCall('tests', 'reply:', conclusion, file + '5'), response('Reported tests'),
    ],
  }))
  // The saved chat has a title checkpoint, but neither an active Agent nor an open browser tab.
  const log = await ctx.sessionPersistence.load(destination)
  ctx.sessionProjectionCache.coldSnapshot(log.meta, log.inheritedEventCount, log.events)
  const { page, choose, input, submit, calls, errors } = await openSource(scaffold, source)
  expect(ctx.sessions.get(destination)).toBeUndefined()
  const directory = vi.spyOn(ctx.sessionReferenceResolver, 'listCandidates')
  const fullList = vi.spyOn(ctx.apiProxy.sessions, 'list')
  onTestFinished(() => { directory.mockRestore(); fullList.mockRestore() })
  const receipt: string[] = []
  const tools: string[] = []
  ctx.on('session/event', (session, event) => {
    if (session.id !== destination && session.id !== source) return
    if (event.type === 'user/message' && event.data.source.kind === 'user') {
      const body = event.data.content.at(-1)
      if (body?.type === 'text') receipt.push(session.id + ' ' + body.text)
    }
    if (event.type === 'tool/result') {
      const body = event.data.message.content[0]
      tools.push(event.data.message.toolCallId + ' ' + (event.data.message.isError && body?.type === 'text' ? body.text : 'accepted'))
    }
    if (event.type === 'turn/end') receipt.push(session.id + ' settled')
  })
  const prompt = 'Ask the Build verification chat to run the release build and integration tests.'
  await submit(prompt)
  const delivered = ['contact', 'ask', 'clarify', 'build', 'followup', 'tests']
  // Each response arrives after the other Agent has already finished its turn.
  for (const [index, call] of delivered.entries()) {
    await expect.poll(() => tools[index], { timeout: 12_000 }).toBe(call + ' accepted')
    await expect.poll(() => receipt.filter(text => text.endsWith(' settled'))).toHaveLength(index + 1)
    if (call === 'contact') {
      // Reassign the original title before the first answer. Neither side may look up its peer again.
      for (const [sessionId, title] of [[destination, 'Release checks'], [source, 'Build verification']] as const) {
        const { result } = await ctx.apiProxy.sessions.rename({ rpcId: RpcId('rename-' + sessionId), payload: { sessionId, title } })
        expect(result).toMatchObject({ ok: true, value: { title } })
      }
    }
    await writeFile(release + String(index + 1), '')
  }
  await expect.poll(() => tools[6]).toContain('Forwarded messages')
  await page.getByText('Release build and 36 tests passed', { exact: true }).last().waitFor()
  await expect.poll(() => receipt.filter(text => text.endsWith(' settled'))).toHaveLength(7)
  expect(receipt.filter(text => !text.endsWith(' settled'))).toEqual([
    'sender ' + prompt, 'recipient ' + task, 'sender ' + question, 'recipient ' + branch,
    'sender ' + result, 'recipient ' + followup, 'sender ' + conclusion,
  ])
  expect(directory).toHaveBeenCalledTimes(1)
  expect(fullList).not.toHaveBeenCalled()
  const messages = async (type: 'NEW_TASK' | 'MESSAGE') => {
    const entries = page.locator('[data-thread-message="' + type + '"]')
    await expect.poll(() => entries.count()).toBe(3)
    const snapshots = await Promise.all((await entries.all()).map(row => row.locator('..').ariaSnapshot()))
    expect(await page.locator('[data-chat-flow]').first().innerText()).not.toContain('Payload:')
    return snapshots
  }
  const answers = await messages('MESSAGE')
  await input.press('ArrowUp')
  await expect.poll(() => input.inputValue()).toBe(prompt)
  const recalled = await input.inputValue()
  await input.press('ArrowDown')
  await expect.poll(() => input.inputValue()).toBe('')
  await choose(destination)
  const requests = await messages('NEW_TASK')
  expect(calls).toEqual([])
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const preferences = page.getByRole('dialog', { name: 'Settings' })
  await preferences.getByRole('button', { name: 'Cross-chat messaging', exact: true }).click()
  const card = preferences.getByRole('group', { name: 'Cross-chat messaging', exact: true })
  const [guide] = await Promise.all([
    page.waitForEvent('popup'),
    card.getByRole('link', { name: 'User guide' }).click(),
  ])
  try {
    for (const [file, title] of [['cross-chat.html', 'Cross-chat messaging'], ['cross-chat.zh.html', '跨对话通信']] as const) {
      const chinese = file.endsWith('.zh.html')
      if (chinese) {
        await guide.setViewportSize({ width: 390, height: 844 })
        await guide.getByRole('link', { name: '中文' }).click()
      }
      await guide.getByRole('heading', { name: title, level: 1 }).waitFor()
      await guide.waitForLoadState('load')
      expect(guide.url()).toBe(new URL('/assets/help/' + file, page.url()).href)
      expect(await guide.locator('main').innerText()).not.toContain('**')
      const images = await guide.getByRole('img').evaluateAll(nodes =>
        nodes.map(node => node instanceof HTMLImageElement && node.naturalWidth > 0 ? node.currentSrc : ''))
      expect(images).toContain(new URL(chinese ? 'cross-chat-settings-mobile.zh.png' : 'cross-chat-settings.png', guide.url()).href)
      for (const image of images) {
        expect(image).toMatch(/\/assets\/help\/cross-chat-[\w-]+(?:\.zh)?\.png$/u)
        expect(image.endsWith('.zh.png')).toBe(chinese)
      }
    }
  } finally {
    await guide.close()
  }
  const workspace = card.getByRole('switch', { name: 'My chats in other workspaces' })
  await workspace.click()
  await expect.poll(() => workspace.getAttribute('aria-checked')).toBe('true')
  expect(await card.getByRole('switch', { name: 'My chats in other spaces' }).count()).toBe(0)
  const rounds = preferences.getByRole('spinbutton', { name: 'Automatic rounds' })
  await rounds.fill('2')
  await preferences.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => rounds.inputValue()).toBe('2')
  const extend = preferences.getByRole('switch', { name: 'Ask for approval at the limit' })
  await extend.click()
  await expect.poll(() => extend.getAttribute('aria-checked')).toBe('false')
  const toggle = preferences.getByRole('switch', { name: 'Enable cross-chat messaging' })
  await toggle.click()
  await expect.poll(() => toggle.getAttribute('aria-checked')).toBe('false')
  expect(calls).toHaveLength(5)
  await compareOrRefreshGolden(join(expected, 'collaboration.expected.md'),
    [recalled, ...requests.flatMap((request, index) => [request, answers[index]]), await card.ariaSnapshot()].join('\n'), mode)
  expect(errors.pageErrors).toEqual([])
})

it.skipIf(mode === 'record')('shows both chats collaborating while a delivered exchange is live', async () => {
  const partner = '发布检查 · 发货状态与退款进度 · 配送时效与售后验收清单 · 订单前端联调'
  const request = '请核对安卓手机的连接和任务交接结果。'
  const answer = '手机连接正常，第二个任务在第一个任务释放手机后接手。'
  const { scaffold, ctx, source, destination, release } = await pair(file => ({
    outgoing: [
      toolCall('start', '手机验收', request), response('已请手机验收对话核对结果。'),
      response('验收通过，两个任务没有同时操作手机。', file + '-finish'),
    ],
    incoming: [toolCall('report', 'reply:', answer, file), response('已回报验收结果。')],
  }), [
    { title: partner, user: '本次发布要检查哪些内容？', assistant: '先检查设备连接，再确认两个项目能按顺序使用同一部手机。' },
    { title: '手机验收', user: '只读检查手机，不要点击屏幕。', assistant: '我会读取连接状态和任务时间，保留手机当前界面。' },
  ])
  const log = await ctx.sessionPersistence.load(destination)
  ctx.sessionProjectionCache.coldSnapshot(log.meta, log.inheritedEventCount, log.events)
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const open = async (id: string, colorScheme: 'dark' | 'light') => {
    const page = await browser.newPage({ viewport: { width: 1200, height: 760 }, locale: id === source ? 'zh-CN' : 'en-US', colorScheme })
    page.setDefaultTimeout(7500)
    const errors = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl)
    await waitForOptionalSettled(page)
    await page.getByText(id === source ? '独立会话' : 'Independent sessions', { exact: true }).click()
    await page.locator('[role="treeitem"][data-row-key*="' + id + '"]').click()
    await page.mouse.move(600, 300)
    await page.getByText(id === source ? '本次发布要检查哪些内容？' : '只读检查手机，不要点击屏幕。', { exact: true }).first().waitFor()
    return { page, errors, badges: page.locator('[data-thread-activity="row"]'), header: page.locator('[data-thread-activity="header"]') }
  }
  const a = await open(source, 'dark')
  const b = await open(destination, 'light')
  const input = a.page.locator('textarea').first()
  await input.fill('联系「手机验收」确认两个项目有没有同时操作手机。')
  await input.press('Enter')
  try {
    await b.header.waitFor()
    expect(await b.page.getByText(request, { exact: true }).count()).toBe(0)
    await a.page.getByText('已请手机验收对话核对结果。', { exact: true }).last().waitFor()
    for (const pane of [a, b]) await expect.poll(() => pane.badges.count()).toBe(2)
    await expect.poll(() => a.header.innerText()).toBe('只读咨询中')
    const sourceLabel = '与「手机验收」只读咨询 · 第 1/3 轮'
    const label = 'Read-only Q&A with ' + partner + ' · Round 1/3'
    await expect.poll(() => a.header.getAttribute('aria-label')).toBe(sourceLabel)
    await expect.poll(() => b.header.getAttribute('aria-label')).toBe(label)
    const peerFits = (badge: typeof b.header) => badge.locator('bdi').evaluate(el =>
      el.clientWidth > 0 && el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)
    expect(await b.header.innerText()).toBe('Read-only')
    const sent = a.page.locator('[data-tool="send_thread_message"]').last()
    await expandOwningTurnProcess(a.page, sent)
    expect(await sent.innerText()).toContain('跨对话发送')
    await capture(a.page, 'sender')
    await sent.click()
    await a.page.getByText('已送达 · 第 1/3 轮 · 本轮后剩余 2 轮', { exact: true }).waitFor()
    await capture(a.page, 'receipt-zh')
    await sent.click()
    await capture(b.page, 'recipient')
    await a.page.locator('[role="treeitem"][data-row-key*="recipient"]').hover()
    const hover = a.page.locator('[data-thread-activity="hover"]')
    await hover.waitFor()
    expect(await hover.innerText()).toContain('发布检查')
    await capture(a.page, 'hover')
    await a.page.mouse.move(600, 300)
    await compareOrRefreshGolden(join(expected, 'activity.expected.md'),
      [await a.badges.allTextContents(), await a.header.innerText(), await a.header.getAttribute('aria-label'),
        await b.header.innerText(), await b.header.getAttribute('aria-label')].flat().join('\n'), mode)
    const bar = a.page.locator('header').filter({ has: a.header }).first()
    const title = bar.getByRole('button', { name: partner, exact: true })
    const text = title.locator('span')
    const height = await bar.evaluate(el => el.clientHeight)
    await a.page.emulateMedia({ reducedMotion: 'reduce' })
    await a.page.setViewportSize({ width: 768, height: 760 })
    await title.hover()
    await expect.poll(() => text.evaluate(el =>
      el.scrollWidth > el.clientWidth && el.scrollLeft + el.clientWidth >= el.scrollWidth - 1)).toBe(true)
    expect(await bar.evaluate(el => el.clientHeight)).toBe(height)
    await a.page.mouse.move(8, 400)
    await expect.poll(() => text.evaluate(el => el.scrollLeft)).toBe(0)
    await a.page.setViewportSize({ width: 1200, height: 760 })
    await b.page.reload()
    await waitForOptionalSettled(b.page)
    await b.header.waitFor()
    await b.page.setViewportSize({ width: 1680, height: 760 })
    await expect.poll(() => b.header.innerText()).toBe('Read-only')
    const details = b.page.getByRole('button', { name: label })
    const tooltip = b.page.getByRole('tooltip').filter({ hasText: label })
    await b.header.hover()
    await tooltip.waitFor()
    await capture(b.page, 'wide-details')
    await b.page.mouse.move(8, 400)
    await tooltip.waitFor({ state: 'hidden' })
    await b.page.setViewportSize({ width: 810, height: 760 })
    await expect.poll(() => b.header.innerText()).toBe('Read-only')
    await details.click()
    await b.page.mouse.move(8, 400)
    await tooltip.waitFor()
    await b.page.keyboard.press('Escape')
    await tooltip.waitFor({ state: 'hidden' })
    await b.header.hover()
    await tooltip.waitFor()
    await b.page.setViewportSize({ width: 390, height: 844 })
    const compact = b.page.locator('[data-thread-activity="compact"]')
    await compact.waitFor()
    expect(await compact.innerText()).toContain(partner)
    await expect.poll(() => peerFits(compact)).toBe(true)
    await tooltip.waitFor({ state: 'hidden' })
    const sidebar = b.page.getByRole('button', { name: 'Open sidebar', exact: true })
    if (!await sidebar.isVisible()) await b.page.keyboard.press('Escape')
    await sidebar.waitFor()
    await capture(b.page, 'mobile')
    await sidebar.click()
    await b.badges.first().waitFor()
    await capture(b.page, 'drawer')
    await b.page.keyboard.press('Escape')
    expect(await b.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await b.page.setViewportSize({ width: 1200, height: 760 })
    await writeFile(release, '')
    await a.page.getByText(answer, { exact: true }).last().waitFor()
    await expect.poll(() => b.header.getAttribute('aria-label')).toContain('发布检查')
    await writeFile(release + '-finish', '')
    await a.page.getByText('验收通过，两个任务没有同时操作手机。', { exact: true }).last().waitFor()
    for (const pane of [a, b]) await expect.poll(() => pane.page.locator('[data-thread-activity]').count()).toBe(0)
    await capture(a.page, 'done')
    expect([...a.errors.pageErrors, ...b.errors.pageErrors]).toEqual([])
  } finally {
    await Promise.all([writeFile(release, ''), writeFile(release + '-finish', '')])
  }
})

it.skipIf(mode === 'record').each(['invitation', 'choice'])('checks the %s before contacting another workspace', async (scenario) => {
  const refine = scenario === 'choice'
  const message = 'Please verify build 17 and report any failed checks.'
  const { scaffold, ctx, source, destination, release } = await pair(file => ({
    outgoing: [
      ...refine ? [callTool('find', 'send_thread_message', { message }),
        callTool('invite', 'send_thread_message', { message, recommendations: [] })]
        : [toolCall('invite', 'chat:Build verification', message)],
      response('Sent'), response('Done'),
    ],
    incoming: [toolCall('answer', 'reply:', 'Ready', file), response('Reported')],
  }))
  const log = await ctx.sessionPersistence.load(destination)
  ctx.sessionProjectionCache.coldSnapshot(log.meta, log.inheritedEventCount, log.events)
  const delivered: string[] = []
  ctx.on('session/event', (session, event) => {
    if (session.header.parentSession !== destination || event.type !== 'user/message' || event.data.source.kind !== 'user') return
    const body = event.data.content.at(-1)
    if (body?.type === 'text') delivered.push(body.text)
  })
  for (const id of [source, destination]) {
    await ctx.agents.resume({ resumeSessionId: id, setup: scope => ctx.agentPresets.mount(scope).then(() => undefined) })
    ctx.permissionPresets.set(ctx.agents.get(id)!.session, 'read-only')
  }
  await ctx.threadMessages.request({ action: 'configure', field: 'crossWorkspace', value: true })
  const { page, submit, errors } = await openSource(scaffold, source)
  const workspace = await ctx.workspaceRegistry.create(scaffold.workspaceCwd)
  await workspace.setTitle('Delivery')
  await workspace.attachSession(destination)
  await submit(refine ? 'Ask “Quality control” to check the release.' : 'Find out whether this build is ready.')
  const recipient = 'Delivery · “Build verification”'
  const choice = page.getByRole('radio', { name: refine ? recipient : 'Send message', exact: true })
  try {
    const composer = page.locator('[data-question-key]')
    const snapshots = []
    if (refine) {
      await composer.getByText(/No matching chat found/).waitFor()
      await checkDecisionLayout(page, 'clue-en')
      snapshots.push(await composer.ariaSnapshot())
      const clue = composer.getByRole('textbox')
      await clue.fill('Build')
      await clue.press('Enter')
    }
    await choice.waitFor()
    const preview = composer.getByText(message, { exact: true })
    await preview.waitFor()
    const english = await composer.ariaSnapshot()
    expect(english).toContain(refine ? recipient : 'Delivery · Build verification')
    expect(english).not.toMatch(/\p{Script=Han}/u)
    await checkDecisionLayout(page, scenario + '-en')
    await switchToChinese(page)
    const confirm = composer.getByRole('radio', { name: refine ? recipient : '同意发送' })
    await confirm.waitFor()
    await preview.waitFor()
    await checkDecisionLayout(page, scenario + '-zh')
    await compareOrRefreshGolden(join(expected, scenario + '.expected.md'),
      [...snapshots, english, await composer.ariaSnapshot()].join('\n'), mode)
    expect(delivered).toEqual([])
    expect(await page.locator('[data-thread-activity]').count()).toBe(0)
    await confirm.click()
    await composer.getByRole('button', { name: '提交', exact: true }).click()
    await page.getByText('Sent', { exact: true }).last().waitFor()
    await expect.poll(() => delivered).toEqual([message])
  } finally { await writeFile(release, '') }
  await page.getByText('Done', { exact: true }).last().waitFor()
  for (const id of [source, destination]) expect(ctx.permissionPresets.current(ctx.agents.get(id)!.session)).toBe('read-only')
  expect(errors.pageErrors).toEqual([])
})

it.skipIf(mode === 'record')('keeps one durable reply when the sender closes the browser before delivery', async () => {
  const request = 'Verify the deployment window'
  const reply = 'Approved for Friday'
  const { scaffold, ctx, source, destination, release } = await pair(file => ({
    outgoing: [changeCall('handoff', 'chat:recipient', request), response('Sent for approval'),
      callTool('ack', 'send_thread_message', { threadId: 'reply:', message: 'Confirmed. No further work needed.' }), response('Scheduled for Friday')],
    incoming: [toolCall('report', 'reply:', reply, file), toolCall('retry', 'reply:', reply), response('Reviewer notes stay here')],
  }))
  const settled: string[] = []
  const accepted: string[] = []
  const refused: string[] = []
  ctx.on('session/event', (session, event) => {
    if (session.id !== source && session.id !== destination) return
    if (event.type === 'turn/end') settled.push(session.id)
    if (event.type === 'tool/result' && !event.data.message.isError) accepted.push(event.data.message.toolCallId)
    if (event.type === 'tool/result' && event.data.message.isError) {
      const first = event.data.message.content[0]
      if (first?.type === 'text') refused.push(first.text)
    }
  })
  const original = await openSource(scaffold, source)
  const prompt = 'Ask recipient to update the deployment window.'
  try {
    await original.submit(prompt)
    await expect.poll(() => settled).toEqual([source])
    expect(accepted).toEqual(['handoff'])
    await original.page.close()
  } finally {
    await writeFile(release, '')
  }
  await expect.poll(() => settled.toSorted(), { timeout: 12_000 }).toEqual([destination, source, source].sort())
  expect(accepted).toEqual(['handoff', 'report', 'retry'])
  expect(refused).toEqual([expect.stringContaining('needs no acknowledgement')])
  const { page, choose, errors } = await openSource(scaffold, source)
  await page.getByText('Scheduled for Friday', { exact: true }).last().waitFor()
  const answer = page.locator('[data-thread-message="MESSAGE"]')
  await expect.poll(() => answer.count()).toBe(1)
  expect(await page.locator('[data-chat-flow]').first().innerText()).not.toContain('Reviewer notes')
  const received = await answer.locator('..').ariaSnapshot()
  await choose(destination)
  const task = page.locator('[data-thread-message="NEW_TASK"]')
  await expect.poll(() => task.count()).toBe(1)
  await compareOrRefreshGolden(join(expected, 'reopen.expected.md'),
    [await task.locator('..').ariaSnapshot(), received, ...refused].join('\n'), mode)
  for (const [id, message] of [[source, reply], [destination, request]] as const) {
    const { events } = await ctx.sessionPersistence.load(id)
    expect(events.filter(event => event.type === 'user/message'
      && event.data.content.some(block => block.type === 'text' && block.text === message))).toHaveLength(1)
  }
  expect([...original.errors.pageErrors, ...errors.pageErrors]).toEqual([])
})

it.skipIf(mode === 'record').each([false, true])('requires a human decision before round four (allow=%s)', async (allow) => {
  const { scaffold, ctx, source, destination, release } = await pair((file) => {
    const outgoing: ReplayEntry[] = []
    const incoming: ReplayEntry[] = []
    for (let round = 1; round <= (allow ? 5 : 3); round++) {
      const n = String(round)
      outgoing.push(round === 1 ? changeCall('ask-1', 'chat:Build verification', 'Check run 1')
        : toolCall('ask-' + n, 'reply:ask:', 'Check run ' + n, file + String(round * 2 - 2)), response('Requested ' + n))
      incoming.push(toolCall('report-' + n, 'reply:', 'Run ' + n + ' checked', file + String(round * 2 - 1)), response('Checked ' + n))
    }
    if (!allow) {
      outgoing.push(toolCall('extend', 'reply:ask:', 'Check run 4', file + '6'),
        toolCall('retry', 'reply:ask:', 'Check run 4'), changeCall('restart', 'queue:recipient', 'Restart verification'))
    }
    outgoing.push(response('Verification finished', allow ? file + '10' : undefined))
    return { outgoing, incoming }
  })
  const log = await ctx.sessionPersistence.load(destination)
  ctx.sessionProjectionCache.coldSnapshot(log.meta, log.inheritedEventCount, log.events)
  const { page, submit, errors } = await openSource(scaffold, source)
  const headers: string[] = []
  const receipts: string[] = []
  const refusals: string[] = []
  let ended = 0
  ctx.on('session/event', (session, event) => {
    if (session.id !== source && session.id !== destination) return
    if (event.type === 'turn/end') ended++
    if (event.type === 'user/message' && event.data.source.kind === 'user') {
      const first = event.data.content[0]
      if (first?.type === 'text' && first.text.startsWith('【来自其他对话】')) {
        headers.push(first.text.split('\n')[0]!.replace(/(reply:(?:ask:)?)[0-9a-f]{16}/u, '$1<id>'))
      }
    }
    if (event.type === 'tool/result') {
      const { content, isError } = event.data.message
      const first = content[0]
      if (first?.type === 'text') {
        if (isError) refusals.push(first.text)
        else receipts.push(first.text.split('\n').at(-1)!)
      }
    }
  })
  await submit('Ask Build verification to run checks until they finish.')
  const deliver = async (step: number) => {
    await expect.poll(() => ended, { timeout: 12_000 }).toBe(step)
    const round = Math.ceil(step / 2)
    const status = round <= 3
      ? `第 ${round}/3 轮，本轮后剩余 ${3 - round} 轮`
      : `第 ${round} 轮，用户已授权本次协作不限轮次`
    expect(refusals).toEqual([])
    expect(receipts[step - 1]).toContain(status)
    await expect.poll(() => headers[step - 1]).toContain(receipts[step - 1])
    if (step === 7) await expect.poll(() => page.locator('[data-thread-activity="header"]').getAttribute('aria-label')).toContain('第 4 轮 · 已授权')
    await writeFile(release + String(step), '')
  }
  for (let step = 1; step <= 6; step++) await deliver(step)
  const composer = page.locator('[data-question-key]')
  await composer.waitFor()
  expect(headers).toHaveLength(6)
  const approval = await composer.ariaSnapshot()
  expect(approval).toContain('limit of 3 rounds')
  expect(approval).not.toMatch(/\p{Script=Han}/u)
  await expect.poll(() => page.locator('[data-thread-activity="header"]').innerText()).toContain('Awaiting input')
  if (allow) await checkDecisionLayout(page, 'approval-en')
  await composer.getByRole('radio', { name: allow ? 'Allow unlimited rounds for this task' : 'Decline' }).click()
  const snapshots = [approval]
  if (allow) {
    await switchToChinese(page)
    const selected = composer.getByRole('radio', { name: '允许本次协作不限轮次', checked: true })
    await selected.waitFor()
    snapshots.push(await composer.ariaSnapshot())
    expect(snapshots[1]).toContain('已用完 3 轮')
    expect(headers).toHaveLength(6)
    await checkDecisionLayout(page, 'approval-zh')
  }
  await composer.getByRole('button', { name: allow ? '提交' : 'Submit', exact: true }).click()
  if (allow) {
    for (let step = 7; step <= 10; step++) await deliver(step)
    expect(refusals).toEqual([])
    await compareOrRefreshGolden(join(expected, 'rounds.expected.md'),
      [...snapshots, ...headers.flatMap((header, index) => [header, receipts[index]])].join('\n'), mode)
  } else {
    await expect.poll(() => refusals).toHaveLength(3)
    expect(refusals[0]).toContain('did not approve')
    expect(refusals[1]).toContain('already requested')
    expect(refusals[2]).toContain('Forwarded messages')
  }
  await expect.poll(() => ended).toBe(allow ? 11 : 7)
  expect(headers).toHaveLength(allow ? 10 : 6)
  expect(await composer.count()).toBe(0)
  expect(errors.pageErrors).toEqual([])
})

it.skipIf(mode === 'record')('finds a cold chat by session ID and processes each incoming task in its own turn', async () => {
  const { scaffold, ctx, source, destination, release } = await pair(file => ({
    outgoing: [
      changeCall('start', 'chat:recipient', 'Check the build'),
      changeCall('duplicate', 'queue:recipient', 'Check the build'),
      changeCall('alias', 'chat:Build verification', 'Renamed task'),
      changeCall('restart', 'queue:recipient', 'Restart'),
      response('Sent first'),
      changeCall('second', 'chat:recipient', 'Check the tests too'), response('Sent second'),
      changeCall('queue', 'queue:recipient', 'Then review the release'),
      response('Sent'),
    ],
    incoming: [response('First received', file), response('Second received'), response('Third received')],
  }))
  const events: string[] = []
  let sourceTurns = 0
  let sourceFinished = 0
  const tools: string[] = []
  ctx.on('session/event', (session, event) => {
    if (session.id === source && event.type === 'turn/start') sourceTurns++
    if (session.id === source && event.type === 'turn/end') sourceFinished++
    if (session.id === source && event.type === 'tool/result') {
      const first = event.data.message.content[0]
      tools.push(event.data.message.isError && first?.type === 'text' ? first.text : event.data.message.toolCallId)
    }
    if (session.id !== destination) return
    if (event.type === 'turn/start' || event.type === 'turn/end') events.push(event.type)
    if (event.type === 'user/message' && event.data.source.kind === 'user') {
      const body = event.data.content.at(-1)
      if (body?.type === 'text') events.push(body.text)
    }
  })
  const { submit } = await openSource(scaffold, source)
  expect(ctx.sessions.get(destination)).toBeUndefined()
  await submit('Ask recipient to run the build.')
  try {
    await expect.poll(() => sourceFinished).toBe(1)
    expect(tools).toEqual(['start', 'duplicate', expect.stringContaining('target prompt refused'), expect.stringContaining('target prompt refused')])
    await submit('Ask recipient to run the tests too.')
    await expect.poll(() => sourceFinished).toBe(2)
    expect(tools[4]).toBe('second')
    await submit('Ask recipient to run a release review too.')
    await expect.poll(() => sourceFinished).toBe(3)
    expect(tools[5]).toBe('queue')
    await expect.poll(() => events).toEqual(['turn/start', 'Check the build'])
  } finally {
    await writeFile(release, '')
  }
  await expect.poll(() => events.length).toBe(9)
  // Final answers in another chat stay there unless its agent explicitly sends a reply.
  expect(sourceTurns).toBe(3)
  expect(events).toEqual([
    'turn/start', 'Check the build', 'turn/end',
    'turn/start', 'Check the tests too', 'turn/end',
    'turn/start', 'Then review the release', 'turn/end',
  ])
})

it.skipIf(mode === 'record')('deduplicates replies and rechecks the switch before the next follow-up', async () => {
  const { scaffold, ctx, source, destination, release } = await pair(file => ({
    outgoing: [
      changeCall('start', 'chat:recipient', 'Run the tests'), response('Requested tests'),
      toolCall('more', 'reply:ask:', 'Check the logs', file + '-off'), response('Stopped'),
    ],
    incoming: [
      toolCall('answer', 'reply:', 'One failure', file), toolCall('retry', 'reply:', 'One failure'),
      toolCall('changed', 'reply:', 'Changed reply'), response('Reported'),
    ],
  }))
  const results: Array<[string, boolean]> = []
  const prompts: string[] = []
  const settled: string[] = []
  ctx.on('session/event', (session, event) => {
    if (session.id !== destination && session.id !== source) return
    if (event.type === 'tool/result') results.push([event.data.message.toolCallId, event.data.message.isError === true])
    if (event.type === 'turn/end') settled.push(session.id)
    if (event.type === 'user/message' && event.data.source.kind === 'user') {
      const body = event.data.content.at(-1)
      if (body?.type === 'text') prompts.push(body.text)
    }
  })
  const { submit } = await openSource(scaffold, source)
  await submit('Ask recipient to run tests and diagnose any failures.')
  await expect.poll(() => settled).toEqual([source])
  await writeFile(release, '')
  await expect.poll(() => settled).toEqual([source, destination])
  expect(results).toEqual([['start', false], ['answer', false], ['retry', false], ['changed', true]])
  await ctx.threadMessages.request({ action: 'configure', field: 'enabled', value: false })
  await writeFile(release + '-off', '')
  await expect.poll(() => settled).toEqual([source, destination, source])
  expect(results.at(-1)).toEqual(['more', true])
  expect(prompts).toEqual(['Ask recipient to run tests and diagnose any failures.', 'Run the tests', 'One failure'])
})

it.skipIf(mode === 'record')('waits on a task sent by title without polling, even when the recipient never replies', async () => {
  const threadId = 'Build verification'
  const targets = [{ threadId: 'chat:' + threadId }]
  const { scaffold, ctx, source, destination, release } = await pair(file => ({
    outgoing: [
      toolCall('start', threadId, 'Review the build'),
      callTool('check', 'wait_threads', { targets, timeoutMs: 0 }, file + '-observed'),
      callTool('wait', 'wait_threads', { targets, timeoutMs: 30000 }),
      response('The other chat finished without sending a report.'),
    ],
    incoming: [response('Private findings stay here', file)],
  }))
  const log = await ctx.sessionPersistence.load(destination)
  ctx.sessionProjectionCache.coldSnapshot(log.meta, log.inheritedEventCount, log.events)
  const { page, submit, calls, errors } = await openSource(scaffold, source)
  const statuses = vi.spyOn(ctx.apiProxy.sessions, 'promptStatus')
  const history = vi.spyOn(ctx.apiProxy.sessions, 'history')
  const list = vi.spyOn(ctx.apiProxy.sessions, 'list')
  onTestFinished(() => { statuses.mockRestore(); history.mockRestore(); list.mockRestore() })
  let consumed = false
  const results: string[] = []
  ctx.on('session/event', (session, event) => {
    if (session.id !== source || event.type !== 'tool/result') return
    const block = event.data.message.content[0]
    if (block?.type === 'text') results.push(block.text)
  })
  ctx.on('session/event', (session, event) => {
    if (session.header.parentSession === destination && event.type === 'user/message') consumed = true
  })
  await submit('Wait until the Build verification chat has finished.')
  try {
    await expect.poll(() => consumed, { timeout: 5000 }).toBe(true)
    await writeFile(release + '-observed', '')
    await expect.poll(() => results.length, { timeout: 5000 }).toBeGreaterThanOrEqual(2)
    expect(results[0]).not.toContain('Error:')
    expect(results[1]).toContain('"reason":"snapshot"')
    expect(results[1]).toContain('"status":"running"')
    await expect.poll(() => statuses.mock.calls.filter(([req]) => req.payload.watch).length).toBe(2)
    expect(results).toHaveLength(2)
  } finally {
    await writeFile(release + '-observed', '')
    await writeFile(release, '')
  }
  await expect.poll(() => results[2]).toContain('"reason":"turnCompleted"')
  expect(results[2]).toContain('"status":"completed"')
  await compareOrRefreshGolden(join(expected, 'wait.expected.md'), results.slice(1).map((text) => {
    const result = JSON.parse(text) as { reason: string; threads: { threadId: string; status: string }[] }
    return result.reason + ' ' + result.threads.map(thread => thread.threadId + ' ' + thread.status).join(', ')
  }).join('\n'), mode)
  expect(results.join(' ')).not.toContain('Private findings')
  await page.getByText('The other chat finished without sending a report.', { exact: true }).last().waitFor()
  expect(list).not.toHaveBeenCalled()
  expect(history.mock.calls.some(([req]) => req.payload.sessionId !== source)).toBe(false)
  expect(statuses.mock.calls.filter(([req]) => req.payload.watch)).toHaveLength(2)
  expect(calls).toEqual([])
  expect(errors.pageErrors).toEqual([])
})

it.skipIf(mode === 'record')('releases the waiting tool when an explicit reply steers its caller', async () => {
  const threadId = 'chat:recipient'
  const { scaffold, ctx, source, release } = await pair(file => ({
    outgoing: [
      toolCall('start', threadId, 'Review the build'),
      callTool('wait', 'wait_threads', { targets: [{ threadId }], timeoutMs: 30000 }),
      response('The build passed.'),
    ],
    incoming: [toolCall('report', 'reply:', 'Check 39 passed', file), response('Reported')],
  }))
  const { page, submit, errors } = await openSource(scaffold, source)
  const statuses = vi.spyOn(ctx.apiProxy.sessions, 'promptStatus')
  onTestFinished(() => { statuses.mockRestore() })
  const results: string[] = []
  ctx.on('session/event', (session, event) => {
    if (session.id !== source) return
    if (event.type === 'user/message' && event.data.source.kind === 'user') {
      const body = event.data.content.at(-1)
      if (body?.type === 'text') results.push(body.text)
    }
    if (event.type === 'tool/result' && event.data.message.toolCallId === 'wait') {
      const body = event.data.message.content[0]
      if (body?.type === 'text') results.push(body.text)
    }
  })
  const prompt = 'Wait for the build result.'
  await submit(prompt)
  try {
    await expect.poll(() => statuses.mock.calls.some(([req]) => req.payload.watch !== undefined), { timeout: 5000 }).toBe(true)
  } finally { await writeFile(release, '') }
  await expect.poll(() => results, { timeout: 5000 }).toEqual([prompt, '{"reason":"input","threads":[]}', 'Check 39 passed'])
  await page.getByText('The build passed.', { exact: true }).last().waitFor()
  expect(errors.pageErrors).toEqual([])
})

it.skipIf(mode === 'record')('collects two independent completions in arrival order and releases all losing watchers', async () => {
  const first = { threadId: 'chat:recipient' }
  const second = { threadId: 'chat:reviewer' }
  const { scaffold, ctx, source, release } = await pair(file => ({
    outgoing: [
      toolCall('build', first.threadId, 'Review the build'),
      toolCall('review', second.threadId, 'Review the release'),
      callTool('both', 'wait_threads', { targets: [first, second] }),
      callTool('remaining', 'wait_threads', { targets: [first] }),
      response('Both reviews have finished.'),
    ],
    incoming: [response('Build review complete', file + '1')],
    another: [response('Release review complete', file + '2')],
  }))
  const { page, submit, errors } = await openSource(scaffold, source)
  const statuses = vi.spyOn(ctx.apiProxy.sessions, 'promptStatus')
  onTestFinished(() => { statuses.mockRestore() })
  const results: string[] = []
  ctx.on('session/event', (session, event) => {
    if (session.id !== source || event.type !== 'tool/result') return
    const block = event.data.message.content[0]
    if (block?.type === 'text') results.push(block.text)
  })
  const watches = () => statuses.mock.calls.filter(([req]) => req.payload.watch !== undefined)
  await submit('Wait for both reviews before summarizing.')
  try {
    await expect.poll(() => watches().length, { timeout: 6000 }).toBe(2)
    await writeFile(release + '2', '')
    await expect.poll(() => results[2], { timeout: 5000 }).toContain(second.threadId)
    await expect.poll(() => watches().length, { timeout: 5000 }).toBe(3)
    expect(watches()[0]![1]?.aborted).toBe(true)
  } finally {
    await Promise.all(['1', '2'].map(n => writeFile(release + n, '')))
  }
  await expect.poll(() => results[3], { timeout: 5000 }).toContain(first.threadId)
  for (const result of results.slice(2)) expect(result).toContain('"status":"completed"')
  await page.getByText('Both reviews have finished.', { exact: true }).last().waitFor()
  expect(errors.pageErrors).toEqual([])
})

it.skipIf(mode === 'record')('keeps follow-ups in the original read-only branch and rejects shell commands', async () => {
  const { scaffold, ctx, source, destination, release } = await pair(file => ({
    outgoing: [
      toolCall('ask', 'Build verification', 'What is the release branch?'), response('Asked about release'),
      toolCall('follow', 'reply:ask:', 'And the target version?', file + '2'),
      changeCall('switch', '{{fromRequest:reply:ask:[0-9a-f]{16}}}', 'Update the release notes'), response('Asked about version'),
      response('Release branch and version confirmed'),
    ],
    incoming: [
      callTool('blocked', 'bash', { command: 'touch attempted-write', description: 'Create a file' }, file + '1'),
      toolCall('first', 'reply:', 'release'), response('Answered branch'),
      toolCall('second', 'reply:', 'v2', file + '3'), response('Answered version'),
    ],
  }))
  const log = await ctx.sessionPersistence.load(destination)
  ctx.sessionProjectionCache.coldSnapshot(log.meta, log.inheritedEventCount, log.events)
  const { page, submit, errors } = await openSource(scaffold, source)
  const branches = new Set<typeof destination>()
  const primary: string[] = []
  const headers: string[] = []
  let denied = false
  let switched: string | undefined
  let ended = 0
  ctx.on('session/event', (session, event) => {
    if (session.id === destination) primary.push(event.type)
    if (session.id === source && event.type === 'turn/end') ended++
    if (session.id === source && event.type === 'tool/result' && event.data.message.toolCallId === 'switch') {
      const first = event.data.message.content[0]
      if (event.data.message.isError && first?.type === 'text') switched = first.text
    }
    if (session.header.parentSession !== destination) return
    branches.add(session.id)
    if (event.type === 'tool/result' && event.data.message.toolCallId === 'blocked') denied = !!event.data.message.isError
    if (event.type === 'user/message') {
      const first = event.data.content[0]
      if (first?.type === 'text' && first.text.startsWith('【来自其他对话】')) headers.push(first.text)
    }
  })
  try {
    await submit('Ask Build verification about the release.')
    await expect.poll(() => ended).toBe(1)
    await writeFile(release + '1', '')
    await expect.poll(() => denied).toBe(true)
    await expect.poll(() => [...branches].filter(id => ctx.workspaceRegistry.isArchived(id))).toHaveLength(1)
    expect(primary).toEqual([])
    expect(ctx.sessions.get(destination)).toBeUndefined()
    const rename = await ctx.apiProxy.sessions.rename({ rpcId: RpcId('rename'), payload: { sessionId: destination, title: 'Release checks' } })
    expect(rename.result.ok).toBe(true)
    primary.length = 0
    await writeFile(release + '2', '')
    await expect.poll(() => ended).toBe(2)
    await writeFile(release + '3', '')
    await page.getByText('Release branch and version confirmed', { exact: true }).last().waitFor()
    await expect.poll(() => [...branches].filter(id => ctx.workspaceRegistry.isArchived(id))).toHaveLength(1)
    expect(branches.size).toBe(1)
    expect(switched).toContain('cannot switch between consultation and execution')
    if (switched === undefined) throw new Error('Missing refusal for the change request')
    await compareOrRefreshGolden(join(expected, 'switch.expected.md'), switched, mode)
    expect(headers).toHaveLength(2)
    expect(headers[0]).toContain('第 1/3 轮')
    expect(headers[1]).toContain('第 2/3 轮')
    const cutoffs = headers.map(text => text.match(/Source history through (\S+)/u)?.[1])
    expect(cutoffs[0]).toBeDefined()
    expect(cutoffs[1]).toBe(cutoffs[0])
    expect(primary).toEqual([])
    expect(existsSync(join(scaffold.workspaceCwd, 'attempted-write'))).toBe(false)
    expect(errors.pageErrors).toEqual([])
  } finally {
    for (const suffix of ['1', '2', '3']) await writeFile(release + suffix, '')
  }
})

it.skipIf(mode === 'record')('delivers a direct file task once when a filename contains a reporting verb', async () => {
  const prompt = 'Ask Build verification to update scripts/existing-deployment-latency/report.ts.'
  const task = 'Update scripts/existing-deployment-latency/report.ts.'
  const { scaffold, ctx, source, destination } = await pair(() => ({
    outgoing: [changeCall('file', 'chat:recipient', task), response('File task sent')],
    incoming: [response('File task received')],
  }))
  const log = await ctx.sessionPersistence.load(destination)
  ctx.sessionProjectionCache.coldSnapshot(log.meta, log.inheritedEventCount, log.events)
  const { page, choose, submit, errors } = await openSource(scaffold, source)
  const received: string[] = []
  const finished: string[] = []
  ctx.on('session/event', (session, event) => {
    if (session.id !== destination) return
    if (event.type === 'turn/end') finished.push(event.data.reason.kind)
    if (event.type !== 'user/message' || event.data.source.kind !== 'user') return
    const body = event.data.content.at(-1)
    if (body?.type === 'text') received.push(body.text)
  })
  await submit(prompt)
  await page.getByText('File task sent', { exact: true }).last().waitFor()
  await expect.poll(() => finished, { timeout: 12_000 }).toEqual(['completed'])
  expect(received).toEqual([task])
  expect(await page.locator('[data-question-key]').count()).toBe(0)
  const request = page.locator('[data-quote-source="user"]').filter({ hasText: prompt })
  await request.waitFor({ state: 'visible' })
  const shown = await request.innerText()
  await choose(destination)
  await page.getByText('File task received', { exact: true }).last().waitFor()
  const marker = page.locator('[data-thread-message="NEW_TASK"]')
  await expect.poll(() => marker.count()).toBe(1)
  await marker.waitFor({ state: 'visible' })
  expect(await marker.innerText()).toBe('Task from another chat')
  const delivered = marker.locator('..').locator('[data-quote-source="user"]')
  await delivered.waitFor()
  await compareOrRefreshGolden(join(expected, 'file-target.expected.md'), [shown, await delivered.innerText()].join('\n'), mode)
  expect(received).toEqual([task])
  expect(finished).toEqual(['completed'])
  expect(errors.pageErrors).toEqual([])
})

it.skipIf(mode === 'record')('keeps the change refusal when the destination later matches the requested title', async () => {
  const message = 'Update the release notes.'
  const deliveries: string[] = []
  let recipientTurns = 0
  onTestFinished(() => {
    expect(deliveries).toEqual([])
    expect(recipientTurns).toBe(0)
  })
  const { scaffold, ctx, source, destination } = await pair(() => ({
    outgoing: [changeCall('ask', 'chat:recipient', message), changeCall('retry', 'queue:recipient', message), response('Stopped')],
    incoming: null,
  }))
  const log = await ctx.sessionPersistence.load(destination)
  ctx.sessionProjectionCache.coldSnapshot(log.meta, log.inheritedEventCount, log.events)
  const { page, submit, errors } = await openSource(scaffold, source)
  const refusals: string[] = []
  ctx.on('session/event', (session, event) => {
    if (session.id === destination && event.type === 'user/message') deliveries.push(event.data.id)
    if (session.id === destination && event.type === 'turn/start') recipientTurns++
    if (session.id !== source || event.type !== 'tool/result' || !event.data.message.isError) return
    const first = event.data.message.content[0]
    if (first?.type === 'text') refusals.push(first.text)
  })
  await submit('Ask Release checks to update the notes.')
  const composer = page.locator('[data-question-key]')
  await composer.getByText(message, { exact: true }).waitFor()
  const title = 'Release checks'
  const { result } = await ctx.apiProxy.sessions.rename({ rpcId: RpcId('rename-before-refusal'), payload: { sessionId: destination, title } })
  expect(result).toMatchObject({ ok: true, value: { title } })
  await composer.getByRole('radio', { name: 'Decline' }).click()
  await composer.getByRole('button', { name: 'Submit', exact: true }).click()
  await page.getByText('Stopped', { exact: true }).last().waitFor()
  expect(refusals).toEqual([expect.stringContaining('did not approve'), expect.stringContaining('already requested')])
  expect(deliveries).toEqual([])
  await compareOrRefreshGolden(join(expected, 'decision.expected.md'), refusals.join('\n'), mode)
  expect(errors.pageErrors).toEqual([])
})

it.skipIf(mode === 'record').each([
  { prompt: 'Ask Build verification for an update.', snapshot: 'status-request', title: 'Build verification' },
  { prompt: 'Ask Build verification to run the tests by me.', snapshot: 'run-by', title: 'Build verification' },
  {
    prompt: 'Ask Build verification to run the release build and integration tests by Friday.',
    snapshot: 'compound-deadline', title: 'Build verification',
  },
  { prompt: 'Ask “update” to update me on the release.', snapshot: 'title-verb', title: 'update' },
  {
    prompt: 'Ask Build verification to write back and update me on the release.',
    snapshot: 'report-back', title: 'Build verification',
  },
])('shows the proposed edit for $prompt', async ({ prompt, snapshot, title }) => {
  const message = 'Update the release notes.'
  let delivered = false
  let recipientTurns = 0
  onTestFinished(() => {
    expect(delivered).toBe(false)
    expect(recipientTurns).toBe(0)
  })
  const { scaffold, ctx, source, destination } = await pair(() => ({
    outgoing: [changeCall('proposal', 'chat:recipient', message), response('No changes sent')],
    incoming: null,
  }))
  if (title !== 'Build verification') {
    const { result } = await ctx.apiProxy.sessions.rename({ rpcId: RpcId('rename-before-update'), payload: { sessionId: destination, title } })
    expect(result).toMatchObject({ ok: true, value: { title } })
  }
  const log = await ctx.sessionPersistence.load(destination)
  ctx.sessionProjectionCache.coldSnapshot(log.meta, log.inheritedEventCount, log.events)
  const { page, submit, errors } = await openSource(scaffold, source)
  const output: string[] = []
  ctx.on('session/event', (session, event) => {
    if (session.id === destination && event.type === 'user/message') delivered = true
    if (session.id === destination && event.type === 'turn/start') recipientTurns++
    if (session.id !== source || event.type !== 'tool/result' || !event.data.message.isError) return
    const first = event.data.message.content[0]
    if (first?.type === 'text') output.push(first.text)
  })
  await submit(prompt)
  const composer = page.locator('[data-question-key]')
  const preview = await composer.getByText(message, { exact: true }).innerText()
  expect(delivered).toBe(false)
  await composer.getByRole('radio', { name: 'Decline' }).click()
  await composer.getByRole('button', { name: 'Submit', exact: true }).click()
  await page.getByText('No changes sent', { exact: true }).last().waitFor()
  expect(output).toEqual([expect.stringContaining('did not approve')])
  expect(delivered).toBe(false)
  await compareOrRefreshGolden(join(expected, snapshot + '.expected.md'), [prompt, preview, ...output].join('\n'), mode)
  expect(errors.pageErrors).toEqual([])
})

it.skipIf(mode === 'record')('previews an ambiguous change in each language and writes the file only after approval', async () => {
  const message = 'Update the release notes in CHANGELOG.md.'
  const { scaffold, ctx, source, destination } = await pair(() => ({
    outgoing: [changeCall('change', 'reply:ask:0123456789abcdef', message), response('Task sent')],
    incoming: [callTool('write-notes', 'write', { file_path: 'CHANGELOG.md', content: 'Release notes updated.\n' }),
      response('Updated CHANGELOG.md.')],
  }))
  const file = join(scaffold.workspaceCwd, 'CHANGELOG.md')
  const log = await ctx.sessionPersistence.load(destination)
  ctx.sessionProjectionCache.coldSnapshot(log.meta, log.inheritedEventCount, log.events)
  const { page, submit, errors } = await openSource(scaffold, source)
  const delivered: string[] = []
  const receipts: string[] = []
  ctx.on('session/event', (session, event) => {
    if (session.id === source && event.type === 'tool/result') {
      const first = event.data.message.content[0]
      if (first?.type === 'text') receipts.push(first.text)
    }
    if (session.id !== destination || event.type !== 'user/message' || event.data.source.kind !== 'user') return
    const body = event.data.content.at(-1)
    if (body?.type === 'text') delivered.push(body.text)
  })
  await submit('Ask “Build verification” what we should change.')
  const composer = page.locator('[data-question-key]')
  await composer.getByRole('radio', { name: 'Allow this task' }).waitFor()
  await composer.getByText(message, { exact: true }).waitFor()
  await checkDecisionLayout(page, 'change-en')
  const english = await composer.ariaSnapshot()
  await switchToChinese(page)
  const confirm = composer.getByRole('radio', { name: '允许执行本次任务' })
  await confirm.waitFor()
  await checkDecisionLayout(page, 'change-zh')
  const chinese = await composer.ariaSnapshot()
  expect(delivered).toEqual([])
  expect(existsSync(file)).toBe(false)
  await confirm.click()
  await composer.getByRole('button', { name: '提交', exact: true }).click()
  await page.getByText('Task sent', { exact: true }).last().waitFor()
  await expect.poll(() => delivered).toEqual([message])
  await expect.poll(() => existsSync(file)).toBe(true)
  const written = await readFile(file, 'utf8')
  expect(written).toBe('Release notes updated.\n')
  expect(receipts).toEqual([expect.stringContaining('Message delivered to chat Build verification')])
  await compareOrRefreshGolden(join(expected, 'change.expected.md'), [english, chinese, ...receipts, 'CHANGELOG.md', written.trimEnd()].join('\n'), mode)
  expect(errors.pageErrors).toEqual([])
})
