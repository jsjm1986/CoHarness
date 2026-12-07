/** A historical project question uses the same Gateway form inside an assembled Web conversation. */
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, onTestFailed } from 'vitest'
import { projectHandoffPage, stoppedProjectPage } from '../../../gateway/tests/fixtures/project-handoff-documents.mjs'
import { openActivitySession } from './activity-responsive-state.ts'
import { computerBrowser } from './computer-browser.ts'
import { compareOrRefreshGolden, webSnapshotMode } from './expected.ts'
import { expandTurnProcesses, launchWebScaffold, rewriteSeedEvents, seedSession } from './scaffold.ts'
import { saveFailureShot } from './support.ts'

it('opens the original project question in chat, records its receipt and returns it to the project', async () => {
  const host = await launchWebScaffold({ openInApp: false })
  const browser = await computerBrowser()
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' })
  try {
    const runtimeId = '10000000-0000-4000-8000-000000000009', nodeId = '20000000-0000-4000-8000-000000000009'
    const sessionId = 'release-window-review', callId = 'release-window-business-decision', decisionId = 'release-window'
    const question = 'Which release window should we use?', choice = 'Thursday 09:00 UTC'
    const questions = [{ id: 'window', question, options: [{ label: choice }, { label: 'Friday 14:00 UTC' }] }]
    const recording = (await readFile(join(import.meta.dirname, 'snapshots/seeded-history/seed.jsonl'), 'utf8')).replaceAll('DONE', 'RELEASEWINDOWREVIEW')
    const lines = rewriteSeedEvents(recording, events => events).trimEnd().split('\n')
    const endings = lines.splice(-2).map(line => JSON.parse(line) as { seq: number; time: number })
    const first = endings[0]!
    lines.push(JSON.stringify({ seq: first.seq, time: first.time, type: 'project-question/opened',
      data: { callId, decisionId, questions, scopeId: 'original-execution' } }),
    ...endings.map(event => JSON.stringify({ ...event, seq: event.seq + 1 })))
    const id = await seedSession(host, lines.join('\n') + '\n', sessionId)
    const workspace = await host.ctx.workspaceRegistry.create(host.workspaceCwd)
    await workspace.attachSession(id)
    const other = await seedSession(host, recording.replaceAll('RELEASEWINDOWREVIEW', 'SEPARATEPLANNING'), 'separate-planning')
    await workspace.attachSession(other)
    const scope = { kind: 'project', projectId: 9, projectName: 'Release planning', mode: 'rw' }
    const page = await context.newPage()
    onTestFailed(() => saveFailureShot(page, 'web-e2e-project-handoff'))
    await page.route(/\/api\/host\.describe(?:\?.*)?$/u, async (route) => {
      const response = await route.fetch()
      const body = await response.json() as { result: { ok: boolean; value: { runtimeTarget?: unknown } } }
      if (body.result.ok) body.result.value.runtimeTarget = { ...scope, runtimeId, nodeId }
      await route.fulfill({ response, json: body })
    })
    await page.route(/\/account\/api\/context(?:\?.*)?$/u, route => route.fulfill({ json: {
      user: { id: 7, username: 'reviewer', displayName: 'Reviewer', role: 'member' }, scope,
      projects: [{ projectId: 9, name: scope.projectName, path: '/synthetic/release', mode: 'rw' }], environment: { id: runtimeId, nodeId },
    } }))
    await page.route(/\/account\/api\/scope(?:\?.*)?$/u, route => route.fulfill({ status: 204, body: '' }))
    interface RecordedAnswer {
      version: number
      actorUserId: number
      actorDisplayName: string
      answers: { id: string; selected: string[] }[]
    }
    let row = { decisionId, sessionId, rootSessionId: sessionId, callId, questions, state: 'open', version: 1,
      answer: undefined as RecordedAnswer | undefined,
      historical: false, continuation: 'pending', canWrite: true, canManage: false, canAnswer: true, canVoid: false, canWithdraw: false }
    const addressed: string[] = [], submissions: string[] = []
    await page.route(/\/account\/project-handoff\?/u, async (route) => {
      addressed.push(route.request().url())
      const query = new URL(route.request().url()).searchParams
      expect(query.get('dshPrincipal')).toBe('7')
      const focused = query.get('sessionId') === sessionId && query.get('callId') === callId && query.get('decisionId') === decisionId
      await route.fulfill({ contentType: 'text/html; charset=utf-8', body: projectHandoffPage('en', 7, focused ? row : undefined) })
    })
    await page.route(/\/account\/api\/project-decisions(?:\/[^?]+)?\?/u, async (route) => {
      const request = route.request(), url = new URL(request.url())
      addressed.push(request.url())
      expect(request.headers()['x-dsh-expected-principal-id']).toBe('7')
      if (request.method() === 'GET') {
        expect([sessionId, null]).toContain(url.searchParams.get('sessionId'))
        await route.fulfill({ json: { decisions: [row] } })
        return
      }
      const action = url.pathname.split('/').at(-1)
      if (action !== 'answer' && action !== 'withdraw') throw new Error('Unexpected project question action')
      const body = request.postDataJSON() as {
        sessionId: string
        expectedVersion: number
        operationId: string
        answers?: { id: string; selected: string[] }[]
      }
      expect(body.sessionId).toBe(sessionId)
      expect(body.expectedVersion).toBe(row.version)
      const version = row.version + 1, state = action === 'answer' ? 'received' : 'open'
      if (action === 'answer') expect(body.answers).toEqual([{ id: 'window', selected: [choice] }])
      row = { ...row, version, state, canAnswer: action === 'withdraw', canWithdraw: action === 'answer' }
      if (action === 'answer') row.answer = { version, actorUserId: 7, actorDisplayName: 'Rae <review>', answers: body.answers! }
      else row.answer = undefined
      submissions.push(action)
      const receipt = { decisionId, submissionId: body.operationId, version, state, actorUserId: 7 }
      await route.fulfill({ json: { decision: row, receipt } })
    })
    await page.goto(host.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openActivitySession(page, 'RELEASEWINDOWREVIEW')
    await expandTurnProcesses(page)
    const card = page.locator('[data-project-question]')
    await card.getByText(question, { exact: true }).waitFor()
    expect(await page.locator('[data-question-key]').count()).toBe(0)
    expect(addressed).toEqual([])
    await compareOrRefreshGolden(join(import.meta.dirname, 'expected/project-handoff/chat-location.expected.md'), await card.ariaSnapshot(), webSnapshotMode())
    await card.getByRole('button', { name: 'View or answer decision' }).click()
    const form = card.frameLocator('iframe')
    await form.getByRole('radio', { name: choice, exact: true }).check()
    expect(addressed).toHaveLength(1)
    await form.getByRole('button', { name: 'Submit answer' }).click()
    await form.getByText('Receipt · Version 2 · Rae <review>', { exact: true }).waitFor()
    const evidence = process.env.DSH_WEB_ARTIFACT_DIR
    if (evidence) {
      await mkdir(evidence, { recursive: true })
      await card.screenshot({ path: join(evidence, 'handoff-chat-receipt.png') })
    }
    await form.getByRole('button', { name: 'Withdraw answer' }).click()
    await form.getByRole('radio', { name: choice, exact: true }).waitFor()
    expect(submissions).toEqual(['answer', 'withdraw'])
    for (const url of addressed) {
      const selector = new URL(url).searchParams
      expect(selector.get('dshRuntime')).toBe(runtimeId)
      expect(selector.get('dshTarget')).toBe('project:9')
      expect(selector.get('dshNode')).toBe(nodeId)
    }
    const all = await form.getByRole('link', { name: 'All project decisions' }).getAttribute('href')
    await openActivitySession(page, 'SEPARATEPLANNING')
    row = { ...row, version: 4, state: 'adopted', continuation: 'completed', canAnswer: false, canWithdraw: false,
      answer: { version: 4, actorUserId: 7, actorDisplayName: 'Rae <review>', answers: [{ id: 'window', selected: [choice] }] } }
    await page.route(/\/account\/api\/progress\?/u, route => route.fulfill({ json: { current: null, periods: [] } }))
    await page.goto(new URL(all!, host.authenticatedUrl).href)
    await page.getByText('Earlier decisions (1)', { exact: true }).click()
    const source = page.getByRole('link', { name: 'Open original conversation' })
    const hint = new URLSearchParams(new URL((await source.getAttribute('href'))!).hash.slice(1))
    expect(Object.fromEntries(hint)).toEqual({
      projectDecisionRoot: sessionId, dshPrincipal: '7', dshTarget: 'project:9', dshRuntime: runtimeId, dshNode: nodeId,
    })
    const adopted = page.locator('[data-decision]')
    const captured = (await adopted.ariaSnapshot()).replaceAll(new URL(host.authenticatedUrl).origin, '')
    await compareOrRefreshGolden(join(import.meta.dirname, 'expected/project-handoff/adopted-source.expected.md'), captured, webSnapshotMode())
    let starts = 0
    await page.route(url => url.pathname === '/' && url.searchParams.get('dshTarget') === 'project:9', route =>
      route.fulfill({ contentType: 'text/html', body: stoppedProjectPage({ runtimeId, nodeId, projectId: 9, principalId: 7 }) }), { times: 1 })
    await page.route(/\/account\/runtime\/start(?:\?.*)?$/u, async (route) => {
      starts++
      expect(route.request().method()).toBe('POST')
      await route.fulfill({ status: 303, headers: { location: '/?dshRuntime=' + runtimeId } })
    })
    await source.click()
    const start = page.getByRole('button', { name: 'Start and open' })
    await start.waitFor()
    expect(starts).toBe(0)
    await start.click()
    await page.waitForURL(url => url.pathname === '/' && url.hash === '')
    await page.getByText('RELEASEWINDOWREVIEW', { exact: true }).waitFor()
    expect(await page.getByText('SEPARATEPLANNING', { exact: true }).count()).toBe(0)
    expect(starts).toBe(1)
  } finally {
    try { await context.close(); await browser.close() } finally { await host.close() }
  }
}, 60_000)

it('preserves conditional custom choices, reports the first incomplete question and clears content when the account changes', async () => {
  const browser = await computerBrowser()
  const page = await browser.newPage()
  try {
    const decision = { sessionId: 'release', rootSessionId: 'release', decisionId: 'approval', callId: 'ask-release',
      state: 'open', version: 1, historical: false, continuation: 'pending', canWrite: true, canManage: false, canAnswer: true,
      canWithdraw: false, canVoid: false, questions: [
        { id: 'review', question: 'Who reviews <release>?', options: [{ label: 'Primary' }, { label: 'Backup' }], multiSelect: true },
        { id: 'slot', question: 'Choose a slot', options: [{ label: 'Thursday' }] },
        { id: 'reason', question: 'Why this slot?' },
      ] }
    let posted: unknown
    await page.route('http://handoff.test/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (path === '/account/project-handoff') {
        await route.fulfill({ contentType: 'text/html', body: projectHandoffPage('en', 7) })
      } else if (path === '/account/api/project-decisions') {
        await route.fulfill({ json: { decisions: [decision] } })
      } else if (path === '/account/api/project-decisions/approval/answer') {
        posted = route.request().postDataJSON()
        await route.fulfill({ status: 409, json: { error: 'account-changed' } })
      } else throw new Error('Unexpected handoff form request: ' + path)
    })
    await page.goto('http://handoff.test/account/project-handoff?dshRuntime=runtime&dshTarget=project%3A2&dshPrincipal=7#session=release&decision=approval&call=ask-release')
    const first = page.getByRole('group', { name: 'Who reviews <release>?' })
    const slot = page.getByRole('group', { name: 'Choose a slot' })
    const submit = page.getByRole('button', { name: 'Submit answer' })
    await submit.click()
    expect(await first.getByRole('alert').innerText()).toBe('Choose an option or write an answer.')
    expect(await first.getByRole('checkbox', { name: 'Primary' }).evaluate(item => item === document.activeElement)).toBe(true)
    await first.getByRole('checkbox', { name: 'Primary' }).check()
    await first.getByRole('textbox', { name: 'Your own answer' }).fill('Legal')
    await slot.getByRole('textbox', { name: 'Your own answer' }).fill('Next month')
    await slot.getByRole('radio', { name: 'Thursday' }).check()
    await submit.click()
    const reason = page.getByRole('group', { name: 'Why this slot?' }).getByRole('textbox')
    expect(await reason.evaluate(item => item === document.activeElement)).toBe(true)
    await reason.fill('  Partner available  ')
    await submit.click()
    await page.getByText('Access has changed. Open the project handoff again.').waitFor()
    expect(posted).toHaveProperty('operationId')
    expect(posted).toMatchObject({ expectedVersion: 1, sessionId: decision.sessionId, answers: [
      { id: 'review', selected: ['Primary'], custom: 'Legal' }, { id: 'slot', selected: ['Thursday'] },
      { id: 'reason', selected: [], custom: 'Partner available' },
    ] })
    expect(await page.getByText('Who reviews <release>?').count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Refresh' }).isDisabled()).toBe(true)
  } finally { await browser.close() }
})
