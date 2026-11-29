// Web e2e scenario: conversation-tier history omits settled assistant
// attempts on the first browser download, then Trajectory fill requests
// detail=full and reconstructs the same logical window the physical records
// page already paginates. Direct API callers that omit `detail` still receive
// every event.

import { responsiveBrowser } from './responsive-browser.ts'
import { fileURLToPath } from 'node:url'
import type { Browser, Page, Response as PlaywrightResponse } from 'playwright'

import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { DEFAULT_HISTORY_PAGE_TARGET_BYTES, RpcId } from '@deepseek-ai/dsh-host-apiproxy'
import { clientSessionKey } from '@deepseek-ai/dsh-host-apiproxy/api'
import { parseSessionLog } from '@deepseek-ai/dsh-llm-replay'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden, expandTurnProcesses,
  launchWebScaffold, seedSession, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/lossless-history-wire', import.meta.url))
const INITIAL_EXPECTED = fileURLToPath(new URL('./snapshots/lossless-history-wire/initial.expected.md', import.meta.url))
const EXPANDED_EXPECTED = fileURLToPath(new URL('./snapshots/lossless-history-wire/expanded.expected.md', import.meta.url))
const MODE = webSnapshotMode()
const WEB_HISTORY_PAGE_TARGET_BYTES = 262_144
const SEED_ID = 'lossless-history-wire-web-e2e'
const LARGE_TURNS = 6
const DELTA_REPETITIONS = 1_600
const FULL_COUNTS = '8 turns · 9 steps'
const TOOL_CALL_ID = 'lossless-history-wire-bash'
const TOOL_DESCRIPTION = 'Verify history wire pagination'
const TOOL_OUTPUT = 'WIRE_TOOL_OUTPUT'
const INTERRUPTED_REASONING = 'WIRE_INTERRUPTED_REASONING'
const INTERRUPTED_TEXT = 'WIRE_INTERRUPTED_TEXT'
const USER_MARKERS = Array.from(
  { length: LARGE_TURNS },
  (_, index) => `WIRE_USER_${String(index + 1).padStart(2, '0')}`,
)
const ASSISTANT_MARKERS = Array.from(
  { length: LARGE_TURNS },
  (_, index) => `WIRE_ASSISTANT_${String(index + 1).padStart(2, '0')}`,
)
const REASONING_MARKERS = Array.from(
  { length: LARGE_TURNS },
  (_, index) => `WIRE_REASONING_${String(index + 1).padStart(2, '0')}`,
)
const TOOL_USER_MARKER = 'WIRE_USER_TOOL'
const TOOL_CALL_MARKER = 'WIRE_ASSISTANT_TOOL_CALL'
const TOOL_DONE_MARKER = 'WIRE_ASSISTANT_TOOL_DONE'
const INTERRUPTED_USER_MARKER = 'WIRE_USER_INTERRUPTED'
const MESSAGE_MARKERS = [
  ...USER_MARKERS,
  ...ASSISTANT_MARKERS,
  TOOL_USER_MARKER,
  TOOL_CALL_MARKER,
  TOOL_DONE_MARKER,
  INTERRUPTED_USER_MARKER,
  INTERRUPTED_TEXT,
]

interface SeedEvidence {
  jsonl: string
  eventCount: number
  appendMessageCount: number
  reasoningDeltaEvents: number
  textDeltaEvents: number
}

interface WirePageEvidence {
  beforeSeq?: number
  detail?: 'conversation' | 'full'
  bytes: number
  recordCount: number
  attemptRecordCount: number
  hasMore: boolean
  hasProjections: boolean
  omittedSpanCount: number
}

interface StableUiEvidence {
  stats: string
  tool: string
  interruptedTextCount: number
  interruptedReasoningCount: number
  stoppedCount: number
}

const usage = {
  inputTokens: 100,
  outputTokens: 50,
  cacheReadTokens: 300,
  cacheWriteTokens: 0,
}

/** Build a deterministic, valid log with large packable Unicode delta runs. */
function buildSeed(): SeedEvidence {
  const lines = [JSON.stringify({
    type: 'session',
    version: 0,
    id: '{{sessionId}}',
    createdAt: 1786665600000,
    cwd: '{{cwd}}/workspace',
  })]
  let seq = 0
  let time = 1786665600000
  let messageNumber = 0
  let appendMessageCount = 0
  let reasoningDeltaEvents = 0
  let textDeltaEvents = 0

  const messageId = (): string =>
    `00000000-0000-4000-8000-${String(++messageNumber).padStart(12, '0')}`

  const at = (event: Record<string, unknown>): number => {
    const assigned = seq++
    lines.push(JSON.stringify({ ...event, seq: assigned, time: time++ }))
    return assigned
  }

  const appendUser = (marker: string): void => {
    appendMessageCount += 1
    at({
      type: 'user/message',
      data: {
        id: messageId(),
        role: 'user',
        content: [{ type: 'text', text: marker }],
        source: { kind: 'user' },
      },
      surfaceOp: 'append',
    })
  }

  const appendAssistant = (
    turn: number,
    step: number,
    assistantMarker: string,
    reasoningMarker: string,
    repetitions: number,
    tool?: { id: string; name: string; arguments: string },
  ): void => {
    const chunkSeqs: number[] = []
    const chunk = (value: Record<string, unknown>): void => {
      chunkSeqs.push(at({
        type: 'assistant/chunk',
        data: { turn, step, chunk: value },
      }))
    }

    chunk({ type: 'block-start', index: 0, blockType: 'reasoning' })
    const reasoningParts = [repetitions === 0 ? reasoningMarker : `${reasoningMarker}\n`]
    chunk({ type: 'reasoning-delta', index: 0, text: reasoningParts[0] })
    reasoningDeltaEvents += 1
    for (let index = 0; index < repetitions; index++) {
      reasoningParts.push('推')
      chunk({ type: 'reasoning-delta', index: 0, text: '推' })
      reasoningDeltaEvents += 1
    }
    const reasoningText = reasoningParts.join('')
    chunk({
      type: 'block-end',
      index: 0,
      block: { type: 'reasoning', text: reasoningText },
    })

    chunk({ type: 'block-start', index: 1, blockType: 'text' })
    const textParts = repetitions === 0 ? [assistantMarker] : [`${assistantMarker}\n<!--`]
    chunk({ type: 'text-delta', index: 1, text: textParts[0] })
    textDeltaEvents += 1
    for (let index = 0; index < repetitions; index++) {
      textParts.push('文')
      chunk({ type: 'text-delta', index: 1, text: '文' })
      textDeltaEvents += 1
    }
    if (repetitions > 0) {
      textParts.push('-->')
      chunk({ type: 'text-delta', index: 1, text: '-->' })
      textDeltaEvents += 1
    }
    const assistantText = textParts.join('')
    chunk({
      type: 'block-end',
      index: 1,
      block: { type: 'text', text: assistantText },
    })

    const content: Record<string, unknown>[] = [
      { type: 'reasoning', text: reasoningText },
      { type: 'text', text: assistantText },
    ]
    if (tool !== undefined) {
      chunk({ type: 'block-start', index: 2, blockType: 'tool-call' })
      chunk({
        type: 'tool-call-delta',
        index: 2,
        id: tool.id,
        name: tool.name,
        argumentsDelta: tool.arguments,
      })
      const toolBlock = {
        type: 'tool-call',
        id: tool.id,
        name: tool.name,
        arguments: tool.arguments,
      }
      chunk({ type: 'block-end', index: 2, block: toolBlock })
      content.push(toolBlock)
    }
    chunk({ type: 'usage', usage })
    chunk({ type: 'finish', reason: { kind: tool === undefined ? 'stop' : 'tool-calls' } })

    appendMessageCount += 1
    at({
      type: 'assistant/message',
      data: {
        turn,
        step,
        message: {
          id: messageId(),
          role: 'assistant',
          content,
          source: { kind: 'model', provider: 'snapshot', model: 'snapshot-replier' },
        },
        usage,
      },
      sourceEventSeqs: chunkSeqs,
      surfaceOp: 'append',
    })
  }

  for (let turn = 1; turn <= LARGE_TURNS; turn++) {
    at({ type: 'turn/start', data: { turn } })
    at({ type: 'step/start', data: { turn, step: 1 } })
    appendUser(USER_MARKERS[turn - 1] as string)
    appendAssistant(
      turn,
      1,
      ASSISTANT_MARKERS[turn - 1] as string,
      REASONING_MARKERS[turn - 1] as string,
      DELTA_REPETITIONS,
    )
    at({ type: 'step/end', data: { turn, step: 1 } })
    at({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }

  const toolTurn = LARGE_TURNS + 1
  const toolArguments = JSON.stringify({
    command: `printf '${TOOL_OUTPUT}\\n'`,
    description: TOOL_DESCRIPTION,
  })
  at({ type: 'turn/start', data: { turn: toolTurn } })
  at({ type: 'step/start', data: { turn: toolTurn, step: 1 } })
  appendUser(TOOL_USER_MARKER)
  appendAssistant(
    toolTurn,
    1,
    TOOL_CALL_MARKER,
    'WIRE_REASONING_TOOL_CALL',
    0,
    { id: TOOL_CALL_ID, name: 'bash', arguments: toolArguments },
  )
  const toolCallSeq = at({
    type: 'tool/call',
    data: {
      turn: toolTurn,
      step: 1,
      callId: TOOL_CALL_ID,
      name: 'bash',
      arguments: toolArguments,
    },
  })
  at({
    type: 'tool/result',
    data: {
      turn: toolTurn,
      step: 1,
      message: {
        id: messageId(),
        role: 'user',
        content: [{
          type: 'tool-result',
          toolCallId: TOOL_CALL_ID,
          content: [{ type: 'text', text: TOOL_OUTPUT }],
          isError: false,
        }],
        source: { kind: 'tool', callId: TOOL_CALL_ID },
      },
    },
    sourceEventSeqs: [toolCallSeq],
    surfaceOp: 'append',
  })
  at({ type: 'step/end', data: { turn: toolTurn, step: 1 } })
  at({ type: 'step/start', data: { turn: toolTurn, step: 2 } })
  // The first call in the step failed, so its stream settles as an
  // `assistant/attempt`; the retry's message completes the same step and
  // conversation detail reports the attempt as an omitted span.
  const failedChunk = (value: Record<string, unknown>): void => {
    at({ type: 'assistant/chunk', data: { turn: toolTurn, step: 2, chunk: value } })
  }
  failedChunk({ type: 'block-start', index: 0, blockType: 'reasoning' })
  failedChunk({ type: 'reasoning-delta', index: 0, text: 'WIRE_FAILED_ATTEMPT' })
  reasoningDeltaEvents += 1
  failedChunk({
    type: 'block-end',
    index: 0,
    block: { type: 'reasoning', text: 'WIRE_FAILED_ATTEMPT' },
  })
  failedChunk({
    type: 'finish',
    reason: { kind: 'error', failure: { message: 'first call failed', code: 'UNKNOWN' } },
  })
  appendAssistant(toolTurn, 2, TOOL_DONE_MARKER, 'WIRE_REASONING_TOOL_DONE', 0)
  at({ type: 'step/end', data: { turn: toolTurn, step: 2 } })
  at({ type: 'turn/end', data: { turn: toolTurn, reason: { kind: 'completed' } } })

  const interruptedTurn = LARGE_TURNS + 2
  at({ type: 'turn/start', data: { turn: interruptedTurn } })
  at({ type: 'step/start', data: { turn: interruptedTurn, step: 1 } })
  appendUser(INTERRUPTED_USER_MARKER)
  const interruptedChunkSeqs: number[] = []
  interruptedChunkSeqs.push(at({
    type: 'assistant/chunk',
    data: {
      turn: interruptedTurn,
      step: 1,
      chunk: { type: 'block-start', index: 0, blockType: 'reasoning' },
    },
  }))
  interruptedChunkSeqs.push(at({
    type: 'assistant/chunk',
    data: {
      turn: interruptedTurn,
      step: 1,
      chunk: { type: 'reasoning-delta', index: 0, text: `${INTERRUPTED_REASONING}\n` },
    },
  }))
  reasoningDeltaEvents += 1
  for (let index = 0; index < 64; index++) {
    interruptedChunkSeqs.push(at({
      type: 'assistant/chunk',
      data: {
        turn: interruptedTurn,
        step: 1,
        chunk: { type: 'reasoning-delta', index: 0, text: '断' },
      },
    }))
    reasoningDeltaEvents += 1
  }
  interruptedChunkSeqs.push(at({
    type: 'assistant/chunk',
    data: {
      turn: interruptedTurn,
      step: 1,
      chunk: { type: 'block-start', index: 1, blockType: 'text' },
    },
  }))
  interruptedChunkSeqs.push(at({
    type: 'assistant/chunk',
    data: {
      turn: interruptedTurn,
      step: 1,
      chunk: { type: 'text-delta', index: 1, text: `${INTERRUPTED_TEXT}\n<!--` },
    },
  }))
  textDeltaEvents += 1
  for (let index = 0; index < 64; index++) {
    interruptedChunkSeqs.push(at({
      type: 'assistant/chunk',
      data: {
        turn: interruptedTurn,
        step: 1,
        chunk: { type: 'text-delta', index: 1, text: '未' },
      },
    }))
    textDeltaEvents += 1
  }
  interruptedChunkSeqs.push(at({
    type: 'assistant/chunk',
    data: {
      turn: interruptedTurn,
      step: 1,
      chunk: { type: 'text-delta', index: 1, text: '-->' },
    },
  }))
  textDeltaEvents += 1
  appendMessageCount += 1
  at({
    type: 'assistant/message',
    data: {
      turn: interruptedTurn,
      step: 1,
      message: {
        id: messageId(),
        role: 'assistant',
        content: [
          { type: 'reasoning', text: `${INTERRUPTED_REASONING}\n${'断'.repeat(64)}` },
          { type: 'text', text: `${INTERRUPTED_TEXT}\n<!--${'未'.repeat(64)}-->` },
        ],
        source: { kind: 'model', provider: 'snapshot', model: 'snapshot-replier' },
      },
      interrupted: true,
      usage,
    },
    sourceEventSeqs: interruptedChunkSeqs,
    surfaceOp: 'append',
  })
  // A crashed retry leaves one dangling chunk run that the migration folds
  // into an assistant/attempt, keeping attempt records on the log tail.
  for (const value of [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'WIRE_CRASHED_RETRY' },
  ]) {
    at({
      type: 'assistant/chunk',
      data: { turn: interruptedTurn, step: 1, chunk: value },
    })
    textDeltaEvents += 1
  }
  at({ type: 'step/end', data: { turn: interruptedTurn, step: 1 } })
  at({ type: 'turn/end', data: { turn: interruptedTurn, reason: { kind: 'aborted' } } })

  const jsonl = `${lines.join('\n')}\n`
  return {
    jsonl,
    eventCount: parseSessionLog(jsonl).length,
    appendMessageCount,
    reasoningDeltaEvents,
    textDeltaEvents,
  }
}

function parseWirePage(
  text: string,
  beforeSeq?: number,
  detail?: 'conversation' | 'full',
): WirePageEvidence {
  const body = JSON.parse(text) as {
    result?: {
      ok?: boolean
      value?: {
        records?: unknown[]
        events?: unknown
        hasMore?: boolean
        projections?: unknown
        omittedSpans?: unknown[]
      }
    }
  }
  if (body.result?.ok !== true || !Array.isArray(body.result.value?.records)) {
    throw new Error('history response did not carry a successful physical records page')
  }
  if (body.result.value.events !== undefined || typeof body.result.value.hasMore !== 'boolean') {
    throw new Error('history response leaked logical events or omitted hasMore')
  }
  return {
    ...(beforeSeq === undefined ? {} : { beforeSeq }),
    ...(detail === undefined ? {} : { detail }),
    bytes: new TextEncoder().encode(text).byteLength,
    recordCount: body.result.value.records.length,
    attemptRecordCount: body.result.value.records.filter(record =>
      typeof record === 'object' && record !== null
        && (record as { event?: { type?: unknown } }).event?.type === 'assistant/attempt').length,
    hasMore: body.result.value.hasMore,
    hasProjections: body.result.value.projections !== undefined,
    omittedSpanCount: Array.isArray(body.result.value.omittedSpans)
      ? body.result.value.omittedSpans.length
      : 0,
  }
}

function observeHistoryPages(page: Page, reads: Array<Promise<WirePageEvidence>>): void {
  page.on('response', (response: PlaywrightResponse) => {
    const url = new URL(response.url())
    if (!url.pathname.endsWith('/api/session.history')) return
    const request = response.request()
    let envelope: {
      method?: string
      payload?: { sessionId?: string; beforeSeq?: number; detail?: 'conversation' | 'full' }
    }
    try {
      envelope = request.postDataJSON() as typeof envelope
    } catch {
      return
    }
    if (envelope.method !== 'session.history' || envelope.payload?.sessionId !== SEED_ID) return
    reads.push(response.body().then(
      buffer => parseWirePage(
        buffer.toString('utf8'),
        envelope.payload?.beforeSeq,
        envelope.payload?.detail,
      ),
      (error: unknown) => {
        if (error instanceof Error && /closed/.test(error.message)) {
          return {
            ...envelope.payload?.beforeSeq === undefined ? {} : { beforeSeq: envelope.payload.beforeSeq },
            ...envelope.payload?.detail === undefined ? {} : { detail: envelope.payload.detail },
            bytes: 0,
            recordCount: 0,
            attemptRecordCount: 0,
            hasMore: false,
            hasProjections: false,
            omittedSpanCount: 0,
          }
        }
        throw error
      },
    ))
  })
}

/** Marker reads scope to the transcript: the session title is the first
 * prompt's text and legitimately shows USER_MARKERS[0] in header and sidebar. */
function transcript(page: Page) {
  return page.locator('[data-conversation-scroll]:visible').first()
}

async function markerCount(page: Page): Promise<number> {
  const counts = await Promise.all(MESSAGE_MARKERS.map(marker =>
    transcript(page).getByText(marker, { exact: true }).count()))
  return counts.reduce((total, count) => total + count, 0)
}

/**
 * Put the reader at the head of the loaded window. Reaching it may request
 * the next older page, whose anchored prepend moves the offset back down, so
 * the settled offset is not asserted here; callers observe the page itself.
 */
async function scrollToHistoryStart(page: Page): Promise<void> {
  const scroller = page.locator('[data-conversation-scroll]:visible').first()
  await scroller.waitFor({ state: 'visible', timeout: 15_000 })
  await scroller.evaluate(async (element) => {
    element.scrollTop = 0
    element.dispatchEvent(new Event('scroll'))
    await new Promise<void>(resolve => requestAnimationFrame(() => {
      requestAnimationFrame(() => { resolve() })
    }))
  })
}

/**
 * Center-column aria with the optional calendar-day prefix collapsed so
 * goldens depend on neither the runner timezone nor the seed wall clock.
 */
async function captureHistoryAria(page: Page, scaffold: WebScaffold): Promise<string> {
  return (await captureStableAria(page, '[class*="centerCol"]', scaffold.workspaceCwd))
    .replace(/(?:\b\d{1,2}\/\d{1,2} )?\{\{clock\}\}/g, '{{date}} {{clock}}')
    .split(SEED_ID).join('{{seededId}}')
}

async function firstBrowserHistoryPage(
  reads: Array<Promise<WirePageEvidence>>,
): Promise<WirePageEvidence | undefined> {
  const pages = await Promise.all(reads)
  return pages.find(current => current.beforeSeq === undefined) ?? pages[0]
}

async function stableUiEvidence(page: Page, scaffold: WebScaffold): Promise<StableUiEvidence> {
  const stats = page.locator('[data-composer-stats]').first()
  const tails = page.locator('[data-chat-flow-kind="turn-tail"]')
  if (await tails.count() < 2) throw new Error('expected settled and interrupted turn tails')
  return {
    stats: (await stats.textContent()) ?? '',
    tool: await captureStableAria(page, '[data-sample="bash"]', scaffold.workspaceCwd),
    interruptedTextCount: await page.getByText(INTERRUPTED_TEXT, { exact: true }).count(),
    interruptedReasoningCount: await page.getByRole('button', {
      name: new RegExp(`^Thinking ${INTERRUPTED_REASONING}`),
    }).count(),
    // A stopped turn-process announces through one hidden status row; its
    // visible "Stopped" control label repeats the same text, so scope the
    // count to the status seat rather than every matching text node.
    stoppedCount: await page.getByRole('status').filter({ hasText: 'Stopped' }).count(),
  }
}

/**
 * Expand every turn-process disclosure without scrolling the transcript.
 * Playwright clicks scroll their target into view, which can land inside the
 * near-head auto-load threshold and grow the rendered window mid-scenario;
 * DOM clicks keep the scrollport pinned at the tail.
 * @param page - the page under test.
 */
async function expandTurnProcessesAtTail(page: Page): Promise<void> {
  const selector = '[data-turn-process][aria-expanded="false"]'
  await page.locator('[data-turn-process][aria-expanded]').first().waitFor({ timeout: 15_000 })
  for (let guard = 0; guard < 32; guard += 1) {
    const pending = page.locator(selector)
    if (await pending.count() === 0) return
    const turn = await pending.last().evaluate((element) => {
      const id = element.getAttribute('data-turn-process')
      const button = element as HTMLElement
      button.click()
      return id
    })
    await page.waitForFunction(
      id => document.querySelector(`[data-turn-process="${id}"]`)?.getAttribute('aria-expanded') !== 'false',
      turn, { timeout: 5_000 },
    )
  }
}

const seed = buildSeed()

describe('web e2e: lossless history wire pagination', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let initialUi: StableUiEvidence
  let loadOlderOperations = 0
  const historyReads: Array<Promise<WirePageEvidence>> = []

  beforeAll(async () => {
    if (MODE === 'record') throw new Error('lossless-history-wire is a keyless assembled snapshot')
    scaffold = await launchWebScaffold({})
    await seedSession(scaffold, seed.jsonl, SEED_ID)
    // Every host-written session carries a projection-cache row; a seeded log
    // has none, so its cold tail page would serve no projections block. One
    // cold read writes the row back, as the fuller read ladder does.
    const seededLog = await scaffold.ctx.sessionPersistence.load(SessionId(SEED_ID))
    scaffold.ctx.get('sessionProjectionCache')?.coldSnapshot(seededLog.meta, seededLog.inheritedEventCount, seededLog.events)
    browser = await responsiveBrowser.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    observeHistoryPages(page, historyReads)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('exposes one full logical history and a Web-target physical tail page', async () => {
    expect(DEFAULT_HISTORY_PAGE_TARGET_BYTES).toBe(131_072)
    expect(seed.appendMessageCount).toBe(MESSAGE_MARKERS.length)
    expect(seed.appendMessageCount).toBeLessThan(50)
    expect(seed.reasoningDeltaEvents).toBeGreaterThan(9_000)
    expect(seed.textDeltaEvents).toBeGreaterThan(9_000)

    const logical = await scaffold.ctx.apiProxy.sessions.history({
      rpcId: RpcId('lossless-history-logical'),
      payload: { sessionId: SessionId(SEED_ID) },
    })
    expect(logical.result.ok).toBe(true)
    if (!logical.result.ok) throw new Error(logical.result.error.message)
    expect(logical.result.value.hasMore).toBe(false)
    expect(logical.result.value.events).toHaveLength(seed.eventCount)
    expect(logical.result.value.events.map(({ event }) => event.seq))
      .toEqual(Array.from({ length: seed.eventCount }, (_, index) => index))
    expect(logical.result.value.events.filter(({ event }) =>
      (event.type === 'user/message' || event.type === 'assistant/message')
      && event.surfaceOp === 'append')).toHaveLength(seed.appendMessageCount)

    const response = await scaffold.hostFetch('/api/session.history', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'lossless-history-physical-tail',
        method: 'session.history',
        payload: { sessionId: SEED_ID },
      }),
    })
    expect(response.ok).toBe(true)
    const physical = parseWirePage(await response.text())
    expect(physical.bytes).toBeGreaterThan(DEFAULT_HISTORY_PAGE_TARGET_BYTES)
    expect(physical.bytes).toBeLessThanOrEqual(WEB_HISTORY_PAGE_TARGET_BYTES)
    expect(physical.recordCount).toBeGreaterThan(0)
    expect(physical.attemptRecordCount).toBeGreaterThan(0)
    expect(physical.hasMore).toBe(true)
    expect(physical.hasProjections).toBe(true)

    const conversationLogical = await scaffold.ctx.apiProxy.sessions.history({
      rpcId: RpcId('lossless-history-conversation'),
      payload: { sessionId: SessionId(SEED_ID), detail: 'conversation' },
    })
    expect(conversationLogical.result.ok).toBe(true)
    if (!conversationLogical.result.ok) throw new Error(conversationLogical.result.error.message)
    expect(conversationLogical.result.value.omittedSpans?.length).toBeGreaterThan(0)
    expect(conversationLogical.result.value.events.length).toBeLessThan(seed.eventCount)

    const conversationResponse = await scaffold.hostFetch('/api/session.history', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'lossless-history-conversation-wire',
        method: 'session.history',
        payload: { sessionId: SEED_ID, detail: 'conversation' },
      }),
    })
    expect(conversationResponse.ok).toBe(true)
    const conversationPhysical = parseWirePage(await conversationResponse.text(), undefined, 'conversation')
    expect(conversationPhysical.omittedSpanCount).toBeGreaterThan(0)
    expect(conversationPhysical.attemptRecordCount).toBeLessThan(physical.attemptRecordCount)
    expect(conversationPhysical.bytes).toBeLessThanOrEqual(WEB_HISTORY_PAGE_TARGET_BYTES)
  }, 60_000)

  it('renders the conversation-tier Chat without settled assistant attempts', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-lossless-history-initial'))
    const groupRow = page.locator('[role="treeitem"]').first()
    await groupRow.waitFor({ timeout: 15_000 })
    await groupRow.click()
    const sessionRow = page.locator('[role="treeitem"]').nth(1)
    await sessionRow.waitFor({ timeout: 10_000 })
    await sessionRow.click()

    await expect.poll(() => page.getByText(TOOL_DONE_MARKER, { exact: true }).count(), {
      timeout: 30_000,
    }).toBe(1)
    await expect.poll(() => page.getByText(INTERRUPTED_TEXT, { exact: true }).count(), {
      timeout: 15_000,
    }).toBe(1)

    expect(await transcript(page).getByText(USER_MARKERS[0] as string, { exact: true }).count()).toBe(0)
    await expect.poll(() => page.getByRole('button', { name: 'Load earlier' }).count(), {
      timeout: 10_000,
    }).toBe(1)

    await expect.poll(async () => (await Promise.all(historyReads)).length, {
      timeout: 10_000,
    }).toBeGreaterThanOrEqual(1)
    const firstBrowserPage = await firstBrowserHistoryPage(historyReads)
    expect(firstBrowserPage, JSON.stringify(await Promise.all(historyReads))).toMatchObject({
      detail: 'conversation',
    })
    expect(firstBrowserPage?.omittedSpanCount).toBeGreaterThan(0)
    expect(firstBrowserPage?.attemptRecordCount).toBe(0)
    expect(firstBrowserPage?.bytes).toBeLessThanOrEqual(WEB_HISTORY_PAGE_TARGET_BYTES)
    expect(firstBrowserPage?.hasMore).toBe(true)

    // The settled turn folds its tool row behind the turn-process disclosure.
    // DOM clicks keep the transcript at the tail: a Playwright click scrolls
    // its target into view, and landing inside the near-head auto-load
    // threshold grows the window before the first-page golden.
    await expandTurnProcessesAtTail(page)
    const toolButton = page.getByRole('button', { name: `Bash ${TOOL_DESCRIPTION}` })
    await toolButton.waitFor({ timeout: 10_000 })
    await toolButton.evaluate((el) => { (el as HTMLElement).click() })
    await expect.poll(() => page.getByText(TOOL_OUTPUT, { exact: true }).count(), {
      timeout: 10_000,
    }).toBe(1)
    await expect.poll(() => page.getByText(FULL_COUNTS, { exact: false }).count(), {
      timeout: 10_000,
    }).toBe(1)

    initialUi = await stableUiEvidence(page, scaffold)
    expect(initialUi.stats).toContain(FULL_COUNTS)
    expect(initialUi.stats).toContain('Cache hit 75%')
    expect(initialUi.stats).toContain('tok')
    const usageButton = page.locator('[data-composer-stats]').first()
      .getByRole('button', { name: /Cache hit 75%/u })
    await usageButton.click()
    const usageDetails = page.locator('[data-session-stats-usage]')
    await usageDetails.waitFor({ timeout: 10_000 })
    expect((await usageDetails.textContent()) ?? '').toMatch(/input/i)
    expect((await usageDetails.textContent()) ?? '').toContain('Output')
    await usageButton.press('Escape')
    // Per-turn TTFT and throughput live in the turn-time dialog; settled
    // messages embed their stream so the dialog derives both rows without
    // waiting for a detail fill.
    const initialTails = page.locator('[data-chat-flow-kind="turn-tail"]')
    const initialTimeButton = initialTails.nth((await initialTails.count()) - 2)
      .getByRole('button', { name: /Ran for/u })
    await initialTimeButton.evaluate((el) => { (el as HTMLElement).click() })
    const initialTimeDetails = page.locator('[data-turn-time-details]')
    await initialTimeDetails.waitFor({ timeout: 10_000 })
    expect((await initialTimeDetails.textContent()) ?? '').toContain('TTFT')
    expect((await initialTimeDetails.textContent()) ?? '').toContain('tok/s')
    await page.keyboard.press('Escape')
    expect(initialUi.interruptedTextCount).toBe(1)
    expect(initialUi.interruptedReasoningCount).toBe(1)
    expect(initialUi.stoppedCount).toBe(1)

    const snapshot = await captureHistoryAria(page, scaffold)
    await compareOrRefreshGolden(INITIAL_EXPECTED, snapshot, MODE)
  }, 90_000)

  it('fills Trajectory detail and restores Chat goldens', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-lossless-history-expanded'))
    while (await transcript(page).getByText(USER_MARKERS[0] as string, { exact: true }).count() === 0) {
      expect(loadOlderOperations).toBeLessThan(10)
      const beforeReadCount = historyReads.length
      const beforeMarkerCount = await markerCount(page)
      // Reaching the head requests the older page by itself; the explicit
      // control remains for a reader who stopped short of that threshold.
      if (historyReads.length === beforeReadCount) {
        const loadEarlier = page.getByRole('button', { name: 'Load earlier' })
        const loadingEarlier = page.getByRole('button', { name: /Loading earlier history/ })
        if (await loadEarlier.count() === 0 && await loadingEarlier.count() === 0) {
          await scrollToHistoryStart(page)
        }
        await expect.poll(async () => (await loadEarlier.count()) + (await loadingEarlier.count()), {
          timeout: 30_000,
        }).toBeGreaterThan(0)
        if (await loadingEarlier.count() === 0) await loadEarlier.click()
      }
      loadOlderOperations += 1
      await expect.poll(() => historyReads.length, { timeout: 15_000 })
        .toBeGreaterThan(beforeReadCount)
      await expect.poll(() => markerCount(page), { timeout: 20_000 })
        .toBeGreaterThan(beforeMarkerCount)
    }
    await expect.poll(() => page.getByRole('button', { name: 'Load earlier' }).count(), {
      timeout: 10_000,
    }).toBe(0)
    // Every loaded turn is settled and folds its intermediate rows.
    await expandTurnProcesses(page)
    for (const marker of MESSAGE_MARKERS) {
      expect(await transcript(page).getByText(marker, { exact: true }).count(), marker).toBe(1)
    }
    const olderConversationPages = (await Promise.all(historyReads))
      .filter(current => current.detail === 'conversation' && current.beforeSeq !== undefined)
    expect(olderConversationPages.length).toBeGreaterThanOrEqual(Math.max(1, loadOlderOperations))

    const beforeFill = (await Promise.all(historyReads)).length
    await page.getByRole('tab', { name: 'Trajectory', exact: true }).click()
    await page.getByLabel('Trajectory timeline').waitFor({ timeout: 30_000 })
    await expect.poll(async () => {
      const pages = await Promise.all(historyReads)
      return pages.filter(current => current.detail === 'full').length
    }, { timeout: 30_000 }).toBeGreaterThanOrEqual(1)
    expect((await Promise.all(historyReads)).length).toBeGreaterThan(beforeFill)

    await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    await expect.poll(() => page.getByText(TOOL_DONE_MARKER, { exact: true }).count(), {
      timeout: 15_000,
    }).toBe(1)
    await scrollToHistoryStart(page)
    // Every loaded turn is settled and folds its intermediate rows.
    await expandTurnProcesses(page)
    for (const marker of MESSAGE_MARKERS) {
      expect(await transcript(page).getByText(marker, { exact: true }).count(), marker).toBe(1)
    }
    for (const marker of REASONING_MARKERS) {
      expect(await page.getByRole('button', { name: new RegExp(`^Thinking ${marker}`) }).count(), marker)
        .toBe(1)
    }

    const expandedUi = await stableUiEvidence(page, scaffold)
    const timeButton = page.getByRole('button', { name: /TTFT|turns.*steps/u }).first()
    await timeButton.click()
    const timeDetails = page.locator('[data-session-stats-details]')
    await timeDetails.waitFor({ timeout: 10_000 })
    expect((await timeDetails.textContent()) ?? '').toContain('TTFT')
    await timeButton.press('Escape')
    // The filled chunk runs land TTFT and decode throughput on the settled
    // tail's turn-time dialog rather than inline footer text.
    const expandedTails = page.locator('[data-chat-flow-kind="turn-tail"]')
    const expandedTimeButton = expandedTails.nth((await expandedTails.count()) - 2)
      .getByRole('button', { name: /Ran for/u })
    await expandedTimeButton.click()
    const turnTimeDetails = page.locator('[data-turn-time-details]')
    await turnTimeDetails.waitFor({ timeout: 10_000 })
    expect((await turnTimeDetails.textContent()) ?? '').toContain('TTFT')
    expect((await turnTimeDetails.textContent()) ?? '').toContain('tok/s')
    await expandedTimeButton.press('Escape')
    expect(expandedUi.interruptedTextCount).toBe(1)

    const pages = await Promise.all(historyReads)
    const fullPages = pages.filter(current => current.detail === 'full')
    expect(fullPages.length).toBeGreaterThanOrEqual(1)
    expect(fullPages.every(current =>
      current.bytes <= WEB_HISTORY_PAGE_TARGET_BYTES)).toBe(true)
    expect(pages.reduce((total, current) => total + current.attemptRecordCount, 0))
      .toBeGreaterThanOrEqual(2)

    const snapshot = await captureHistoryAria(page, scaffold)
    await compareOrRefreshGolden(EXPANDED_EXPECTED, snapshot, MODE)
  }, 120_000)

  it('fetches detail on a persisted trajectory view without a second click', async () => {
    const bootPage = await newEnglishPage(browser)
    const bootReads: Array<Promise<WirePageEvidence>> = []
    observeHistoryPages(bootPage, bootReads)
    await bootPage.addInitScript((sessionId: string) => {
      localStorage.setItem(`dsh.conversation.chat.${sessionId}`, JSON.stringify({
        selection: null,
        draft: '',
        view: 'trajectory',
        inspect: null,
      }))
    }, clientSessionKey({ kind: 'personal' }, SessionId(SEED_ID)))
    await bootPage.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await bootPage.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    const groupRow = bootPage.locator('[role="treeitem"]').first()
    await groupRow.waitFor({ timeout: 15_000 })
    await groupRow.click()
    const sessionRow = bootPage.locator('[role="treeitem"]').nth(1)
    await sessionRow.waitFor({ timeout: 10_000 })
    await sessionRow.click()
    await bootPage.getByLabel('Trajectory timeline').waitFor({ timeout: 30_000 })
    await expect.poll(async () => {
      const pages = await Promise.all(bootReads)
      return pages.filter(current => current.detail === 'full').length
    }, { timeout: 30_000 }).toBeGreaterThanOrEqual(1)
    await Promise.all(bootReads)
    await bootPage.close()
  }, 90_000)

  it('keeps the keyless model and browser tripwires clean', async () => {
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
    const unchanged = await scaffold.ctx.apiProxy.sessions.history({
      rpcId: RpcId('lossless-history-after-web'),
      payload: { sessionId: SessionId(SEED_ID) },
    })
    expect(unchanged.result.ok).toBe(true)
    if (!unchanged.result.ok) throw new Error(unchanged.result.error.message)
    expect(unchanged.result.value.events.length).toBeGreaterThanOrEqual(seed.eventCount)
    expect(unchanged.result.value.events.slice(0, seed.eventCount).map(({ event }) => event.seq))
      .toEqual(Array.from({ length: seed.eventCount }, (_, index) => index))
    await assertFixtureInventory(SNAPSHOT_DIR, [
      'expanded.expected.md',
      'initial.expected.md',
    ])
  })
})
