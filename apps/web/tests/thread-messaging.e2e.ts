/** The user asks in chat. Both Agents communicate through their standard send_message tool. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ReplayEntry } from '@deepseek-ai/dsh-llm-replay'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import { compareOrRefreshGolden, launchWebScaffold, seedSession, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { newEnglishPage, waitForOptionalSettled } from './support.ts'

const mode = webSnapshotMode()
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

function toolCall(call: string, agent: string, message: string, releaseFile?: string): ReplayEntry {
  const address = agent === 'reply:' ? '{{fromRequest:reply:[0-9a-f]{16}}}' : agent
  return callTool(call, 'send_message', { agent: address, message }, releaseFile)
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

async function pair(script: (release: string) => { outgoing: ReplayEntry[]; incoming: ReplayEntry[]; another?: ReplayEntry[] }) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-thread-agents-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const sender = join(dir, 'sender.json')
  const receiver = join(dir, 'receiver.json')
  const release = join(dir, 'release')
  const shell = join(dir, 'receiver.jsonl')
  const { outgoing, incoming, another } = script(release)
  await writeFile(sender, JSON.stringify(outgoing))
  await writeFile(receiver, JSON.stringify(incoming))
  await writeFile(shell, '{"type":"session","version":0,"id":"recorded-receiver","createdAt":1784998084443}\n')
  const fixtures = [shell]
  const scripts = [receiver]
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
  const seed = async (id: string, title: string) => await seedSession(scaffold,
    createChatScrollFixture({ markerPrefix: id, title, turns: 1 }).log, id)
  const source = await seed('sender', 'Release planning')
  const destination = await seed('recipient', 'Build verification')
  if (another) await seed('reviewer', 'Reviewer')
  return { scaffold, ctx, source, destination, release }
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

it.skipIf(mode === 'record')('coordinates three exchanges after one user request and prevents unrelated relay', async () => {
  const task = 'Report build status'
  const question = 'Which branch should I check?'
  const branch = 'Check the release branch'
  const result = 'Build passed on release'
  const followup = 'Verify the integration tests on that branch too'
  const conclusion = 'All 36 integration tests passed on release'
  const { scaffold, ctx, source, destination, release } = await pair(file => ({
    outgoing: [
      toolCall('contact', 'chat:Build verification', task), response('Requested verification'),
      toolCall('clarify', 'reply:', branch, file + '2'), response('Branch specified'),
      toolCall('followup', 'reply:', followup, file + '4'), response('Checking integration tests'),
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
  const prompt = 'Work with the Build verification chat to verify the release build and integration tests.'
  await submit(prompt)
  const delivered = ['contact', 'ask', 'clarify', 'build', 'followup', 'tests']
  // Each response arrives after the other Agent has already finished its turn.
  for (const [index, call] of delivered.entries()) {
    await expect.poll(() => tools[index], { timeout: 12_000 }).toBe(call + ' accepted')
    await expect.poll(() => receipt.filter(text => text.endsWith(' settled'))).toHaveLength(index + 1)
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
  const toggle = preferences.getByRole('switch', { name: 'Enable cross-chat messaging' })
  await toggle.click()
  await expect.poll(() => toggle.getAttribute('aria-checked')).toBe('false')
  expect(calls).toHaveLength(2)
  await compareOrRefreshGolden(join(expected, 'collaboration.expected.md'),
    [recalled, ...requests.flatMap((request, index) => [request, answers[index]]), await toggle.ariaSnapshot()].join('\n'), mode)
  expect(errors.pageErrors).toEqual([])
})

it.skipIf(mode === 'record')('keeps one durable reply when the sender closes the browser before delivery', async () => {
  const request = 'Verify the deployment window'
  const reply = 'Approved for Friday'
  const { scaffold, ctx, source, destination, release } = await pair(file => ({
    outgoing: [toolCall('handoff', 'chat:recipient', request), response('Sent for approval'), response('Scheduled for Friday')],
    incoming: [toolCall('report', 'reply:', reply, file), toolCall('retry', 'reply:', reply), response('Reviewer notes stay here')],
  }))
  const settled: string[] = []
  const accepted: string[] = []
  ctx.on('session/event', (session, event) => {
    if (session.id !== source && session.id !== destination) return
    if (event.type === 'turn/end') settled.push(session.id)
    if (event.type === 'tool/result' && !event.data.message.isError) accepted.push(event.data.message.toolCallId)
  })
  const original = await openSource(scaffold, source)
  const prompt = 'Ask the build team to verify the deployment window.'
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
    [await task.locator('..').ariaSnapshot(), received].join('\n'), mode)
  for (const [id, message] of [[source, reply], [destination, request]] as const) {
    const { events } = await ctx.sessionPersistence.load(id)
    expect(events.filter(event => event.type === 'user/message'
      && event.data.content.some(block => block.type === 'text' && block.text === message))).toHaveLength(1)
  }
  expect([...original.errors.pageErrors, ...errors.pageErrors]).toEqual([])
})

it.skipIf(mode === 'record')('finds a cold chat by session ID and processes each incoming task in its own turn', async () => {
  const { scaffold, ctx, source, destination, release } = await pair(file => ({
    outgoing: [
      toolCall('start', 'chat:recipient', 'Check the build'),
      toolCall('second', 'chat:recipient', 'Check the tests too'),
      toolCall('queue', 'queue:recipient', 'Then review the release'),
      response('Sent'),
    ],
    incoming: [response('First received', file), response('Second received'), response('Third received')],
  }))
  const events: string[] = []
  let sourceTurns = 0
  const tools: string[] = []
  ctx.on('session/event', (session, event) => {
    if (session.id === source && event.type === 'turn/start') sourceTurns++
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
  await submit('Ask recipient to check the build and tests, then queue a release review.')
  try {
    await expect.poll(() => tools.length).toBe(3)
    expect(tools).toEqual(['start', 'second', 'queue'])
    await expect.poll(() => events).toEqual(['turn/start', 'Check the build'])
  } finally {
    await writeFile(release, '')
  }
  await expect.poll(() => events.length).toBe(9)
  // Final answers in another chat stay there unless its agent explicitly sends a reply.
  expect(sourceTurns).toBe(1)
  expect(events).toEqual([
    'turn/start', 'Check the build', 'turn/end',
    'turn/start', 'Check the tests too', 'turn/end',
    'turn/start', 'Then review the release', 'turn/end',
  ])
})

it.skipIf(mode === 'record')('deduplicates replies and rechecks the switch before the next follow-up', async () => {
  const { scaffold, ctx, source, destination, release } = await pair(file => ({
    outgoing: [
      toolCall('start', 'chat:recipient', 'Run the tests'), response('Requested tests'),
      toolCall('more', 'reply:', 'Check the logs', file + '-off'), response('Stopped'),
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
  await submit('Ask recipient to test and diagnose any failures.')
  await expect.poll(() => settled).toEqual([source])
  await writeFile(release, '')
  await expect.poll(() => settled).toEqual([source, destination])
  expect(results).toEqual([['start', false], ['answer', false], ['retry', false], ['changed', true]])
  await ctx.threadMessages.request({ action: 'configure', field: 'enabled', value: false })
  await writeFile(release + '-off', '')
  await expect.poll(() => settled).toEqual([source, destination, source])
  expect(results.at(-1)).toEqual(['more', true])
  expect(prompts).toEqual(['Ask recipient to test and diagnose any failures.', 'Run the tests', 'One failure'])
})

it.skipIf(mode === 'record')('waits on the admitted task without polling, even when the recipient never replies', async () => {
  const threadId = 'chat:Build verification'
  const targets = [{ threadId }]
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
    if (session.id === destination && event.type === 'user/message') consumed = true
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
