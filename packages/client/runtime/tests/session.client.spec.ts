/**
 * Session orchestration: drive the object through contract calls and injected
 * frames (open → prompt → stream → finalize → cancel → resync) and assert the
 * ConversationSnapshot it settles into. Reference stability is asserted with
 * toBe/not.toBe — it is the React.memo/uSES contract, equal-value output is not
 * enough.
 */

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-commands/types'
import type { SessionAssistantStreamFrame, SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { LlmAttemptId, ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { Session } from '../src/client/sessions/session.ts'
import { sessionPresentation } from '../src/client/sessions/presentation.ts'
import { PendingWait } from '../src/client/sessions/pending.ts'
import type {
  ChatConversationViewNode, ChatLocationNodeIndex, ChatNodeStore, ChatSnapshot,
  ConversationEventInput, ConversationNode, ConversationNodeDefinition,
  ConversationRuntime, ConversationSnapshot, ConversationTimelineSnapshot,
  ConversationViewDefinition,
} from '../src/client/index.ts'
import { FakeApiClient, deferred, err, fakeRemote, ok } from './fake-api.client.ts'
import { entries, ev, plainTurn } from './event-script.client.ts'

const SID = 'fk-s1' as SessionId
const pendingWaitOf = (session: Session): PendingWait => {
  const entry = session.getSnapshot().pending[0]
  if (!(entry instanceof PendingWait)) throw new Error('expected a wire PendingWait at pending[0]')
  return entry
}
const PARENT = 'fk-parent' as SessionId

afterEach(() => {
  vi.unstubAllGlobals()
})

const EMPTY: readonly never[] = []

function flushSubmissionFrame(): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, 0) })
}

interface TestEventState extends ConversationEventInput {}

class TestNodeStore implements ChatNodeStore {
  private readonly nodes = new Map<string, ChatConversationViewNode>()
  private cache: readonly ChatConversationViewNode[] = EMPTY

  get(key: string): ChatConversationViewNode | undefined {
    return this.nodes.get(key)
  }

  values(): readonly ChatConversationViewNode[] {
    return this.cache
  }

  replace(nodes: readonly ChatConversationViewNode[]): void {
    this.nodes.clear()
    for (const node of nodes) this.nodes.set(node.key, node)
    this.cache = [...this.nodes.values()]
  }

  upsert(nodes: readonly ChatConversationViewNode[]): void {
    if (nodes.length === 0) return
    for (const node of nodes) this.nodes.set(node.key, node)
    this.cache = [...this.nodes.values()]
  }
}

const TEST_LOCATIONS: ChatLocationNodeIndex = {
  getTurn: () => EMPTY,
  getStep: () => EMPTY,
}

function testLegacy(
  nodes: readonly ChatConversationViewNode[],
  timeline: ConversationTimelineSnapshot,
): ChatSnapshot['legacy'] {
  const legacyNodes = nodes.flatMap((node): ConversationNode[] => {
    const event = (node.data as TestEventState).event
    // Client conversation nodes carry plain numeric seqs (the brand stops at the wire).
    const seq = Number(event.seq)
    if (event.type === 'user/message') return [{ kind: 'user', seq } as ConversationNode]
    if (event.type === 'assistant/message') return [{ kind: 'assistant', seq } as ConversationNode]
    return []
  })
  const turnTimings = new Map<number, { startTime: number; endTime?: number }>()
  const turnEnds = new Map<number, number>()
  for (const turn of timeline.turns.values()) {
    if (turn.start !== undefined) {
      turnTimings.set(turn.turn, turn.end === undefined
        ? { startTime: turn.start.time }
        : { startTime: turn.start.time, endTime: turn.end.time })
    }
    if (turn.end !== undefined) turnEnds.set(turn.turn, turn.end.seq)
  }
  return { nodes: legacyNodes, turnTimings, turnEnds, partial: null, runningCalls: EMPTY }
}

function testViewDefinition(): ConversationViewDefinition<ChatConversationViewNode, ChatSnapshot> {
  return {
    target: 'chat',
    create: () => {
      const store = new TestNodeStore()
      let current: ChatSnapshot = {
        order: EMPTY,
        nodes: store,
        entries: EMPTY,
        groups: { get: () => undefined },
        locations: TEST_LOCATIONS,
        navigation: { items: () => EMPTY },
        timeline: { turnOrder: EMPTY, turns: new Map() },
        legacy: testLegacy(EMPTY, { turnOrder: EMPTY, turns: new Map() }),
      }
      const build = (timeline: ConversationTimelineSnapshot): ChatSnapshot => {
        const nodes = [...store.values()].sort((left, right) => left.anchorSeq - right.anchorSeq)
        current = {
          order: nodes.map(node => node.key),
          nodes: store,
          entries: nodes.map(node => ({ kind: 'node', key: node.key })),
          groups: { get: () => undefined },
          locations: TEST_LOCATIONS,
          navigation: { items: () => EMPTY },
          timeline,
          legacy: testLegacy(nodes, timeline),
        }
        return current
      }
      return {
        empty: current,
        replace: ({ nodes, timeline }) => {
          store.replace(nodes)
          return build(timeline)
        },
        apply: ({ upserts, timeline }) => {
          store.upsert(upserts)
          return build(timeline)
        },
      }
    },
  }
}

const TEST_EVENT_DEFINITION: ConversationNodeDefinition<TestEventState> = {
  kind: 'runtime-test-event',
  target: 'chat',
  match: event => ({ id: String(event.seq), role: 'start' }),
  start: (_context, match) => ({ event: match.event, view: match.view }),
  update: context => context.state,
  publication: match => match.event.type === 'assistant/live-chunk' ? 'animation-frame' : 'immediate',
  buildViewNode: (context) => {
    if (context.state === undefined || context.start === undefined) return null
    return {
      key: context.key,
      kind: context.start.event.type === 'command/run' && context.start.event.data.name === 'goal'
        ? 'command-input'
        : context.start.event.type === 'command/run' || context.start.event.type === 'command/done'
          ? 'command'
          : 'runtime-test-event',
      id: context.id,
      target: 'chat',
      anchorSeq: context.start.event.seq,
      location: context.start.location,
      visibility: 'visible',
      data: context.state,
    }
  },
}

const TEST_CONVERSATION: ConversationRuntime = {
  events: {
    entries: () => [TEST_EVENT_DEFINITION],
    fallbackEntry: () => undefined,
  } as unknown as ConversationRuntime['events'],
  views: {
    entries: () => [testViewDefinition()],
  } as unknown as ConversationRuntime['views'],
}

function makeSession(api = new FakeApiClient()): { api: FakeApiClient; session: Session } {
  return { api, session: new Session(SID, api, fakeRemote(api), { conversation: TEST_CONVERSATION }) }
}

function chatEvents(snapshot: ConversationSnapshot): readonly TestEventState[] {
  return snapshot.chat.order.map(key => snapshot.chat.nodes.get(key)?.data as TestEventState)
}

function chatSeqs(snapshot: ConversationSnapshot): number[] {
  return chatEvents(snapshot).map(item => item.event.seq)
}

function histResponse(
  events: SessionEvent[],
  hasMore = false,
  omittedSpans?: readonly { startSeq: number; endSeq: number }[],
  projections?: { asOfSeq: number; values: Record<string, unknown> },
) {
  // history returns HistoryEntry[] ({event, view?}); these tests are view-less.
  return Promise.resolve(ok({
    events: entries(events) as never[],
    hasMore,
    ...omittedSpans === undefined ? {} : { omittedSpans },
    ...projections === undefined ? {} : { projections },
  }))
}

async function measuredToolPage(seq: number, responseBytes: number) {
  return { ...await histResponse([ev.toolResult(seq, 2, `call-${seq}`, 'output', seq)], true), responseBytes }
}

/** One `agent/assistant-stream` frame in mux wire form. */
function streamStart(attemptId: string, startedAfterSeq: number, turn: number, step: number): SessionAssistantStreamFrame {
  return { type: 'start', attemptId: LlmAttemptId(attemptId), revision: 1, startedAfterSeq, turn, step }
}

function streamChunk(attemptId: string, index: number, text: string): SessionAssistantStreamFrame {
  return {
    type: 'chunk', attemptId: LlmAttemptId(attemptId), revision: 1, index,
    time: 1_700_100_000_000 + index,
    chunk: { type: 'text-delta', index: 0, text },
  }
}

function streamEnd(
  attemptId: string,
  index: number,
  outcome: Extract<SessionAssistantStreamFrame, { type: 'end' }>['outcome'],
): SessionAssistantStreamFrame {
  return { type: 'end', attemptId: LlmAttemptId(attemptId), revision: 1, index, outcome }
}

function feedStream(session: Session, frame: SessionAssistantStreamFrame): void {
  session.handleMuxEnvelope('s' as never, {
    type: 'session/assistant-stream', sessionId: SID, frame,
  })
}

describe('open', () => {
  it('merges a clipped catch-up during open with the first tail and buffered settlement', async () => {
    const { api, session } = makeSession()
    onTestFinished(() => { session.dispose() })
    const initial = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    const second = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => initial.promise
    const opening = session.open()
    session.handleMuxEnvelope('start' as never, { type: 'session/subscribed', sessionId: SID, lastSeq: 8 })
    api.onHistory = () => second.promise
    initial.resolve(await histResponse([...plainTurn(0, 1, 'previous', 'answer'), ev.turnStart(6, 2), ev.user(7, 'current')]))
    await vi.waitFor(() => { expect(api.callsOf('session.history')).toHaveLength(2) })
    session.handleMuxEnvelope('end' as never, { type: 'session/event', sessionId: SID, event: ev.turnEnd(9, 2) })
    second.resolve(await histResponse([ev.assistant(8, 2, 'done')], true))
    await opening
    expect(chatSeqs(session.getSnapshot())).toEqual([...Array(10).keys()])
    expect(session.getSnapshot()).toMatchObject({ hasMore: false, historyCoverage: 'complete' })
  })

  it('retains the prompt and previous answer through a concurrent completion, compact reply and later page', async () => {
    const { api, session } = makeSession()
    onTestFinished(() => { session.dispose() })
    const historyContext = {
      turn: 2, startSeq: 6, prompt: { seq: 7, text: 'latest' },
      previous: { turn: 1, startSeq: 0, endSeq: 5, response: { seq: 3, text: 'previous' } },
    }
    const timing = { turn: 2, startSeq: 6, startedAt: 100, totalMs: 20 }
    const projections = { asOfSeq: 8, values: { turnBoundary: timing }, historyContext }
    api.onHistory = () => histResponse([ev.stepStart(8, 2)], true, undefined, projections)
    session.handleRunning(true)
    await session.open()
    const late = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => late.promise
    const recovery = session.resync()
    session.handleMuxEnvelope('finish' as never, { type: 'session/event', sessionId: SID, event: ev.turnEnd(9, 2) })
    session.projections.apply('turnBoundary', { ...timing, endedAt: 120 }, 9)
    session.handleRunning(false)
    expect(session.getSnapshot().historyContext).toEqual(historyContext)
    late.resolve(await histResponse([], false, undefined, { asOfSeq: 8, values: { turnBoundary: timing } }))
    await recovery
    expect(session.getSnapshot()).toMatchObject({ historyContext, hasMore: true, historyCoverage: 'partial' })
    expect(session.captureWarmTail()?.liveHistory?.context).toEqual(historyContext)
    expect(session.projections.values().turnBoundary?.endedAt).toBe(120)
    api.onHistory = () => histResponse([...plainTurn(0, 1, 'old', 'previous'), ev.turnStart(6, 2), ev.user(7, 'latest')])
    await session.loadOlder()
    expect(session.getSnapshot().historyContext).toBeUndefined()
    expect(chatSeqs(session.getSnapshot())).toEqual([...Array(10).keys()])
  })

  it('leaves large process details on demand when both recent turns already have excerpts', async () => {
    const { api, session } = makeSession()
    onTestFinished(() => { session.dispose() })
    const historyContext = {
      turn: 2, startSeq: 6, prompt: { seq: 7, text: 'latest' },
      previous: { turn: 1, startSeq: 0, endSeq: 5, response: { seq: 3, text: 'previous' } },
    }
    const projections = { asOfSeq: 14, values: { turnBoundary: { turn: 2, startSeq: 6, startedAt: 1, totalMs: 0 } }, historyContext }
    api.onHistory = ({ beforeSeq }) => beforeSeq === undefined
      ? histResponse([ev.stepStart(14, 2)], true, undefined, projections)
      : measuredToolPage(beforeSeq - 1, 180 * 1024)
    session.handleRunning(true)
    session.enterStage()
    await session.open()
    await vi.waitFor(() => { expect(session.getSnapshot().historyWindowMode).toBe('tail') })
    expect(api.callsOf('session.history')).toHaveLength(2)
    expect(session.getSnapshot()).toMatchObject({ historyContext, historyStartSeq: 13 })
    await session.loadOlder()
    expect(session.getSnapshot().historyStartSeq).toBe(12)
  })

  it('does not duplicate missing detail ranges on repeated reconnects', async () => {
    const { api, session } = makeSession()
    onTestFinished(() => { session.dispose() })
    const omitted = [{ startSeq: 1, endSeq: 1 }]
    api.onHistory = () => histResponse([ev.turnStart(0, 1), ev.assistant(2, 1, 'answer')], false, omitted)
    await session.open()
    await session.resync()
    await session.resync()
    expect(session.captureWarmTail()?.omittedSpans).toEqual(omitted)
    expect(session.getSnapshot().historyCoverage).toBe('partial')
  })

  it('reads durable admission from the owning Session on every presentation call', () => {
    const { session } = makeSession()
    const policy = vi.spyOn(session, 'hasDurableAdmission')
      .mockReturnValueOnce(true).mockReturnValueOnce(false)
    const face = sessionPresentation(session, 'browser-key' as SessionId, id => id)
    expect(face.hasDurableAdmission?.()).toBe(true)
    expect(face.hasDurableAdmission?.()).toBe(false)
    expect(policy.mock.contexts).toEqual([session, session])
    session.dispose()
  })

  it('keeps a bare Session blank until visible content arrives', () => {
    const { session } = makeSession()
    expect(session.getSnapshot()).toMatchObject({ blank: true, composerPhase: 'blank' })

    session.handleRunning(true)
    expect(session.getSnapshot()).toMatchObject({ blank: true, composerPhase: 'active' })
  })

  it('installs the tail page: cold → loading → open with window and nodes in place', async () => {
    const { api, session } = makeSession()
    const page = plainTurn(10, 3, '问', '答')
    api.onHistory = () => histResponse(page, true)
    expect(session.getSnapshot().openState).toBe('cold')
    const opening = session.open()
    expect(session.getSnapshot().openState).toBe('loading')
    await opening
    const snapshot = session.getSnapshot()
    expect(snapshot.openState).toBe('open')
    expect(snapshot.hasMore).toBe(true)
    expect(snapshot.historyWindowMode).toBe('tail')
    expect(snapshot.nodes.map(n => n.kind)).toEqual(['user', 'assistant'])
    expect(snapshot.turnTimings.get(3)).toEqual({
      startTime: 1_700_000_000_010,
      endTime: 1_700_000_000_015,
    })
    expect(snapshot.turnEnds.get(3)).toBe(15)
  })

  it('is idempotent: concurrent opens share one history call, reopening when open is a no-op', async () => {
    const { api, session } = makeSession()
    await Promise.all([session.open(), session.open()])
    await session.open()
    expect(api.callsOf('session.history')).toHaveLength(1)
  })

  it('lands an error result in openState=error with the RpcError kept', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => Promise.resolve(err({ code: 'session-not-found', message: 'gone', details: { sessionId: SID } }))
    await session.open()
    const snapshot = session.getSnapshot()
    expect(snapshot.openState).toBe('error')
    expect(snapshot.openError?.code).toBe('session-not-found')
  })

  it('folds a transport throw into openState=error / internal', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => Promise.reject(new Error('socket died'))
    await session.open()
    expect(session.getSnapshot().openState).toBe('error')
    expect(session.getSnapshot().openError).toMatchObject({ code: 'internal', message: 'socket died' })
  })

  it('stitches live frames arriving while history is pending, dropping the page overlap', async () => {
    const { api, session } = makeSession()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => gate.promise
    const opening = session.open()
    // Three live frames land mid-open; seq 15 overlaps the page tail (page covers 10..15).
    const page = plainTurn(10, 0, '早', '安')
    session.handleMuxEnvelope('r1' as never, { type: 'session/event', sessionId: SID, event: ev.turnStart(15, 1) })
    session.handleMuxEnvelope('r2' as never, { type: 'session/event', sessionId: SID, event: ev.user(16, '插进来的') })
    gate.resolve(ok({
      events: entries(page) as never[],
      hasMore: false,
      modelSelection: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }))
    await opening
    const seqs = session.getSnapshot().nodes.map(n => n.seq)
    // Overlapping seq-15 frame (== page tail turn/end) was dropped; 16 appended once.
    expect(seqs).toEqual([11, 13, 16])
  })

  it('expands the staged live window without exposing a paging control', async () => {
    const { api, session } = makeSession()
    const older = plainTurn(0, 0, '更早的问题', '更早的回答')
    const tail = plainTurn(6, 1, '当前的问题', '当前的回答')
    api.onHistory = payload => payload.beforeSeq === undefined
      ? histResponse(tail, true)
      : histResponse(older, false)

    session.enterStage()
    await vi.waitFor(() => { expect(session.getSnapshot().openState).toBe('open') })
    expect(session.getSnapshot().historyWindowMode).toBe('tail')
    session.handleRunning(true)
    await vi.waitFor(() => { expect(session.getSnapshot().historyWindowMode).toBe('live') })

    expect(session.getSnapshot().hasMore).toBe(false)
    expect(chatSeqs(session.getSnapshot())).toEqual([...Array(12).keys()])
  })

  it('does not request earlier pages when the tail already includes the current and preceding turns', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse([...plainTurn(6, 1, 'earlier', 'reply'), ev.turnStart(12, 2), ev.user(13, 'new')], true)
    session.handleRunning(true)
    session.enterStage()
    await session.open()
    expect(api.callsOf('session.history')).toHaveLength(1)
    expect(session.getSnapshot()).toMatchObject({ historyWindowMode: 'tail', hasMore: true, historyStartSeq: 6 })
    session.dispose()
  })

  it('skips setup pages when the tail contains the first turn opening', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse([ev.turnStart(12, 1), ev.user(13, 'first')], true, undefined, {
      asOfSeq: 13, values: { turnBoundary: { turn: 1, startSeq: 12, startedAt: 1, totalMs: 0 } },
    })
    session.handleRunning(true)
    session.enterStage()
    await session.open()
    expect(api.callsOf('session.history')).toHaveLength(1)
    expect(session.getSnapshot()).toMatchObject({ hasMore: true, historyStartSeq: 12 })
    session.dispose()
  })

  it('publishes the running question before the preceding answer arrives and avoids a third read', async () => {
    const { api, session } = makeSession()
    const pending = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    const context = {
      turn: 2, startSeq: 12, prompt: { seq: 13, text: 'new' },
      previous: { turn: 1, startSeq: 6, endSeq: 11, response: { seq: 9, text: 'reply' } },
    }
    const projections = { asOfSeq: 14, historyContext: context, values: {
      turnBoundary: { turn: 2, startSeq: 12, startedAt: 1, totalMs: 0 },
    } }
    api.onHistory = payload => payload.beforeSeq === undefined
      ? histResponse([ev.stepStart(14, 2)], true, undefined, projections)
      : payload.beforeSeq === 14 ? histResponse([ev.turnStart(12, 2), ev.user(13, 'new')], true)
        : pending.promise
    session.handleRunning(true)
    session.enterStage()
    await session.open()
    await vi.waitFor(() => { expect(api.callsOf('session.history')).toHaveLength(3) })
    expect(session.getSnapshot()).toMatchObject({ historyContext: context, historyStartSeq: 12, loadingOlder: true })
    expect(chatSeqs(session.getSnapshot())).toEqual([12, 13, 14])
    pending.resolve(await histResponse(plainTurn(6, 1, 'earlier', 'reply'), true))
    await vi.waitFor(() => { expect(session.getSnapshot().loadingOlder).toBe(false) })
    expect(api.callsOf('session.history')).toHaveLength(3)
    expect(session.getSnapshot().historyContext).toBeUndefined()
    expect(session.getSnapshot().historyStartSeq).toBe(6)
    session.dispose()
  })

  it('bounds the live expansion to the retained pages and does not resume it on the next turn', async () => {
    const { api, session } = makeSession()
    // The turn opening is outside every automatically retained page.
    api.onHistory = (payload) => {
      const start = (payload.beforeSeq ?? 36) - 6
      return histResponse(Array.from({ length: 6 }, (_value, offset) => ev.stepStart(start + offset, 1, start + offset)), start > 0)
    }

    session.enterStage()
    await vi.waitFor(() => { expect(session.getSnapshot().openState).toBe('open') })
    session.handleRunning(true)
    await vi.waitFor(() => { expect(session.getSnapshot().historyWindowMode).toBe('expanding') })
    await vi.waitFor(() => { expect(session.getSnapshot().historyWindowMode).toBe('tail') })

    // Tail page plus three retained pages. A gesture can still recover older history.
    expect(api.callsOf('session.history')).toHaveLength(4)
    expect(chatSeqs(session.getSnapshot())).toEqual([...Array(24).keys()].map(seq => seq + 12))
    expect(session.getSnapshot().hasMore).toBe(true)

    session.handleRunning(false)
    session.handleRunning(true)
    await expect(session.prompt([{ type: 'text', text: '再来' }], 'queue')).resolves.toMatchObject({ ok: true })
    await Promise.resolve()
    expect(api.callsOf('session.history')).toHaveLength(4)
    expect(session.getSnapshot().historyWindowMode).toBe('tail')

    // The reader can page manually before the turn ends.
    await session.loadOlder()
    expect(chatSeqs(session.getSnapshot())).toEqual([...Array(30).keys()].map(seq => seq + 6))
  })

  it('keeps verified pages available after an error and resumes with one reader-selected page', async () => {
    const { api, session } = makeSession()
    let healthy = false
    api.onHistory = ({ beforeSeq }) => {
      if (!healthy && beforeSeq === 9) return Promise.resolve(err({ code: 'internal', message: 'unavailable', details: {} }))
      const seq = (beforeSeq ?? 11) - 1
      return histResponse([ev.stepStart(seq, 1, seq)], true)
    }
    session.handleRunning(true)
    session.enterStage()
    await session.open()
    await vi.waitFor(() => {
      expect(session.getSnapshot()).toMatchObject({ historyLoadFailed: true, historyWindowMode: 'tail', historyStartSeq: 9 })
    })
    expect(api.callsOf('session.history')).toHaveLength(3)
    healthy = true
    await session.loadOlder()
    expect(api.callsOf('session.history')).toHaveLength(4)
    expect(session.getSnapshot()).toMatchObject({ historyLoadFailed: false, historyStartSeq: 8, hasMore: true })
    session.dispose()
  })

  it('shows the first process page while the opening is remote and drops its preview on a newer turn projection', async () => {
    const { api, session } = makeSession()
    const pending = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    const historyContext = { turn: 1, startSeq: 0, prompt: { seq: 1, text: 'request' } }
    const projections = { asOfSeq: 14, historyContext, values: {
      turnBoundary: { turn: 1, startSeq: 0, startedAt: 1, totalMs: 0 },
    } }
    api.onHistory = ({ beforeSeq }) => beforeSeq === undefined
      ? histResponse([ev.stepStart(14, 1, 4)], true, undefined, projections)
      : beforeSeq === 14 ? histResponse([ev.toolResult(13, 1, 'tool', 'result', 3)], true) : pending.promise
    session.handleRunning(true)
    session.enterStage()
    await session.open()
    await vi.waitFor(() => { expect(api.callsOf('session.history')).toHaveLength(3) })
    expect(session.getSnapshot()).toMatchObject({ historyContext, historyStartSeq: 13, loadingOlder: true })
    session.projections.apply('turnBoundary', { turn: 2, startSeq: 16, startedAt: 4, totalMs: 2 }, 16)
    await vi.waitFor(() => { expect(session.getSnapshot().historyContext).toBeUndefined() })
    session.dispose()
    pending.resolve(await histResponse([], false))
  })

  it('withdraws the preview and resident window when a running predecessor read loses access', async () => {
    const { api, session } = makeSession()
    const pending = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    const historyContext = { turn: 2, startSeq: 12, prompt: { seq: 13, text: 'request' } }
    const projections = { asOfSeq: 14, historyContext, values: {
      turnBoundary: { turn: 2, startSeq: 12, startedAt: 1, totalMs: 0 },
    } }
    api.onHistory = payload => payload.beforeSeq === undefined
      ? histResponse([ev.stepStart(14, 2)], true, undefined, projections)
      : pending.promise
    session.handleRunning(true)
    session.enterStage()
    await session.open()
    expect(session.getSnapshot().historyContext).toEqual(historyContext)
    pending.resolve(err({ code: 'collaboration-forbidden', message: 'Access revoked',
      details: { action: 'read', reason: 'forbidden', sessionId: SID } }))
    await vi.waitFor(() => { expect(session.getSnapshot().openState).toBe('error') })
    expect(session.getSnapshot().historyContext).toBeUndefined()
    expect(session.getSnapshot().historyStartSeq).toBeUndefined()
    expect(chatSeqs(session.getSnapshot())).toEqual([])
    expect(session.captureWarmTail()).toBeUndefined()
    session.dispose()
  })

  it('stops issuing automatic reads at the byte budget and bounds running navigation independently', async () => {
    const { api, session } = makeSession()
    api.onHistory = async ({ beforeSeq }) => {
      const seq = (beforeSeq ?? 15) - 1
      return { ...await histResponse([ev.stepStart(seq, 1, seq)], true), responseBytes: 256 * 1024 }
    }
    session.handleRunning(true)
    session.enterStage()
    await session.open()
    await vi.waitFor(() => { expect(session.getSnapshot().historyWindowMode).toBe('tail') })
    expect(api.callsOf('session.history')).toHaveLength(3)
    expect(session.getSnapshot().historyStartSeq).toBe(12)
    expect(await session.loadHistoryUntil(2)).toBe(false)
    expect(session.getSnapshot().historyStartSeq).toBe(8)
    expect(await session.loadHistoryUntil(6)).toBe(true)
    expect(session.getSnapshot().historyStartSeq).toBe(6)
    const warm = session.captureWarmTail()
    expect(warm?.entries.map(entry => entry.event.seq)).toEqual([12, 13, 14])
    expect(warm?.liveHistory?.initialBase).toBe(14)
    session.dispose()
  })

  it.each([
    { bytes: 8 * 1024, pages: 6, reconnect: false },
    { bytes: 256 * 1024, pages: 4, reconnect: false },
    { bytes: 8 * 1024, pages: 1, reconnect: true },
  ])('limits an idle jump when a turn starts mid-read ($bytes bytes, reconnect=$reconnect)', async ({ bytes, pages, reconnect }) => {
    const { api, session } = makeSession()
    onTestFinished(() => { session.dispose() })
    const tail = [...plainTurn(70, 3, 'earlier', 'answer'), ...plainTurn(76, 4, 'last', 'answer')]
    const first = deferred<undefined>()
    const started = deferred<undefined>()
    api.onHistory = async ({ beforeSeq }) => {
      if (beforeSeq === undefined) return histResponse(tail, true)
      if (beforeSeq === 70) {
        started.resolve(undefined)
        await first.promise
      }
      return measuredToolPage(beforeSeq - 1, bytes)
    }
    session.enterStage()
    await session.open()
    const jump = session.loadHistoryUntil(0)
    await started.promise
    session.handleRunning(true)
    const repair = reconnect ? session.resync() : undefined
    first.resolve(undefined)
    expect(await jump).toBe(false)
    await repair
    expect(api.callsOf('session.history')).toHaveLength(1 + pages + Number(reconnect))
    expect(session.getSnapshot()).toMatchObject({ historyStartSeq: 70 - pages, hasMore: true, historyLoadFailed: false })
    if (reconnect) expect(api.callsOf('session.history').at(-1)).not.toHaveProperty('beforeSeq')
  })

  it('aborts stalled background reads and exposes retry without restarting the automatic walk', async () => {
    const { api, session } = makeSession()
    const pending = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    vi.useFakeTimers()
    try {
      api.onHistory = payload => payload.beforeSeq === undefined
        ? histResponse([ev.stepStart(14, 2)], true)
        : pending.promise
      session.handleRunning(true)
      session.enterStage()
      await session.open()
      expect(session.getSnapshot().historyWindowMode).toBe('expanding')
      const signal = api.lastHistorySignal
      await vi.advanceTimersByTimeAsync(4000)
      expect(signal?.aborted).toBe(true)
      pending.resolve(await histResponse([ev.user(13, 'late')], true))
      await vi.advanceTimersByTimeAsync(0)
      expect(session.getSnapshot()).toMatchObject({ historyWindowMode: 'tail', historyLoadFailed: true, historyStartSeq: 14 })
      expect(api.callsOf('session.history')).toHaveLength(2)
    } finally {
      session.dispose()
      vi.useRealTimers()
    }
  })

  it('repairs a live gap during open ahead of earlier pages even without a subscribed watermark', async () => {
    const { api, session } = makeSession()
    const initial = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => initial.promise
    session.handleRunning(true)
    session.enterStage()
    const opening = session.open()
    session.handleMuxEnvelope('late' as never, { type: 'session/event', sessionId: SID, event: ev.assistant(16, 2, 'latest') })
    api.onHistory = () => histResponse([...plainTurn(6, 1, 'earlier', 'reply'),
      ev.turnStart(12, 2), ev.user(13, 'question'), ev.stepStart(14, 2), ev.assistant(15, 2, 'missed')], true)
    initial.resolve(await histResponse([ev.stepStart(14, 2)], true))
    await opening
    expect(api.callsOf('session.history')).toEqual([
      { sessionId: SID, detail: 'conversation', maxMessages: 50 },
      { sessionId: SID, detail: 'conversation', maxMessages: 50 },
    ])
    expect(chatSeqs(session.getSnapshot())).toEqual([...Array(11).keys()].map(seq => seq + 6))
    session.dispose()
  })

  it('prioritizes gap repair over automatic history and never aborts it for a queued jump', async () => {
    const { api, session } = makeSession()
    const expansion = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    const repair = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    const tail = [ev.stepStart(14, 2)]
    api.onHistory = payload => payload.beforeSeq === undefined ? histResponse(tail, true) : expansion.promise
    session.handleRunning(true)
    session.enterStage()
    await session.open()
    const automatic = api.lastHistorySignal
    api.onHistory = payload => payload.beforeSeq === undefined ? repair.promise
      : histResponse([...plainTurn(6, 1, 'earlier', 'reply'), ev.turnStart(12, 2), ev.user(13, 'prompt')], true)
    const reconnect = session.resync()
    expect(automatic?.aborted).toBe(true)
    expansion.resolve(await histResponse([ev.user(13, 'stale')], true))
    await vi.waitFor(() => { expect(api.callsOf('session.history')).toHaveLength(3) })
    const repairSignal = api.lastHistorySignal
    const jump = session.loadHistoryUntil(12)
    expect(repairSignal?.aborted).toBe(false)
    repair.resolve(await histResponse([...tail, ev.assistant(15, 2, 'newest')], true))
    await reconnect
    expect(await jump).toBe(true)
    expect(chatSeqs(session.getSnapshot())).toEqual([...Array(10).keys()].map(seq => seq + 6))
    expect(api.callsOf('session.history')).toHaveLength(4)
    session.dispose()
  })

  it('resets only the browser window when the staged session is left and re-entered', async () => {
    const { api, session } = makeSession()
    const tail = plainTurn(6, 1, '尾部问题', '尾部回答')
    const older = plainTurn(0, 0, '更早问题', '更早回答')
    api.onHistory = payload => payload.beforeSeq === undefined
      ? histResponse(tail, true)
      : histResponse(older, false)

    session.enterStage()
    await vi.waitFor(() => { expect(session.getSnapshot().openState).toBe('open') })
    session.handleRunning(true)
    await vi.waitFor(() => { expect(session.getSnapshot().historyWindowMode).toBe('live') })
    session.handleRunning(false)
    session.leaveStage()
    expect(session.getSnapshot()).toMatchObject({ openState: 'cold', historyWindowMode: 'tail', hasMore: false, nodes: [] })

    session.enterStage()
    await vi.waitFor(() => { expect(session.getSnapshot().openState).toBe('open') })
    expect(api.callsOf('session.history')).toHaveLength(3)
    expect(session.getSnapshot().historyWindowMode).toBe('tail')
    expect(chatSeqs(session.getSnapshot())).toEqual([6, 7, 8, 9, 10, 11])
  })

  it('aborts a live-history expansion when the staged session is left', async () => {
    const { api, session } = makeSession()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    const tail = plainTurn(6, 1, '尾部问题', '尾部回答')
    api.onHistory = payload => payload.beforeSeq === undefined
      ? histResponse(tail, true)
      : gate.promise

    session.enterStage()
    await vi.waitFor(() => { expect(session.getSnapshot().openState).toBe('open') })
    session.handleRunning(true)
    await vi.waitFor(() => { expect(api.callsOf('session.history')).toHaveLength(2) })
    const signal = api.lastHistorySignal
    expect(signal?.aborted).toBe(false)
    session.leaveStage()
    expect(signal?.aborted).toBe(true)
    gate.resolve(ok({ events: entries(plainTurn(0, 0, '旧', '旧答')) as never[], hasMore: false }))
    await Promise.resolve()
    expect(session.getSnapshot()).toMatchObject({ openState: 'cold', historyWindowMode: 'tail', nodes: [] })
  })

  it('promotes an accepted staged prompt before the running status frame arrives', async () => {
    const { api, session } = makeSession()
    const tail = plainTurn(6, 1, '尾部问题', '尾部回答')
    const older = plainTurn(0, 0, '更早问题', '更早回答')
    api.onHistory = payload => payload.beforeSeq === undefined
      ? histResponse(tail, true)
      : histResponse(older, false)
    session.handleBlank(false)
    session.enterStage()
    await vi.waitFor(() => { expect(session.getSnapshot().openState).toBe('open') })
    await expect(session.prompt([{ type: 'text', text: '继续' }], 'queue')).resolves.toMatchObject({ ok: true })
    await vi.waitFor(() => { expect(session.getSnapshot().historyWindowMode).toBe('live') })
    expect(session.getSnapshot().hasMore).toBe(false)
  })
})


describe('history access loss', () => {
  const unavailable = { code: 'session-not-found', message: 'gone', details: { sessionId: SID } } as const
  const child = { parentSessionId: PARENT, childSessionId: SID, mode: 'continuable' } as const
  const unauthorized = { code: 'subagent-unauthorized', message: 'parent changed', details: { childSessionId: SID } } as const
  const projections = {
    asOfSeq: 20,
    historyContext: { turn: 2, startSeq: 12, prompt: { seq: 13, text: 'request' } },
    values: { turnBoundary: { turn: 2, startSeq: 12, startedAt: 1, totalMs: 0 } },
  }

  function trackedSession(forChild = false) {
    const api = new FakeApiClient()
    const withdrawn = vi.fn()
    const session = new Session(SID, api, fakeRemote(api), {
      conversation: TEST_CONVERSATION, onWarmTailWithdrawn: withdrawn,
      ...forChild ? { address: child } : {},
    })
    onTestFinished(() => { session.dispose() })
    return { api, session, withdrawn }
  }

  it.each(['open', 'index', 'detail', 'tool'] as const)('withdraws cached history on a denied %s read and allows a fresh open', async (read) => {
    const { api, session, withdrawn } = trackedSession()
    const index = deferred<Awaited<ReturnType<FakeApiClient['onHistoryIndex']>>>()
    const indexReader = api.onHistoryIndex
    if (read === 'index') api.onHistoryIndex = () => index.promise
    api.onHistory = async ({ beforeSeq, detail }) => {
      if (read === 'open' || detail === 'full') return err(unavailable)
      if (beforeSeq !== undefined) return measuredToolPage(17, 800 * 1024)
      return histResponse([ev.assistant(20, 2, 'answer')], true, [{ startSeq: 18, endSeq: 19 }], projections)
    }
    session.handleRunning(true)
    session.enterStage()
    await session.open()
    if (read !== 'open') {
      await vi.waitFor(() => { expect(session.getSnapshot().loadingOlder).toBe(false) })
      expect(session.getSnapshot().historyContext).toEqual(projections.historyContext)
      if (read === 'index') {
        index.resolve(err(unavailable))
        await vi.waitFor(() => { expect(session.getSnapshot().historyNavigation?.state).not.toBe('loading') })
      } else if (read === 'detail') await session.ensureHistoryDetail()
      else await expect(session.readCallHistory(ToolCallId('private'))).rejects.toThrow('gone')
    }
    expect(withdrawn).toHaveBeenCalledOnce()
    expect(session.getSnapshot()).toMatchObject({
      openState: 'error', openError: unavailable, historyDetail: 'conversation', hasMore: false,
      historyNavigation: { state: 'idle', items: [] },
    })
    expect(session.getSnapshot().historyContext).toBeUndefined()
    expect(session.getSnapshot().historyStartSeq).toBeUndefined()
    expect(session.eventSource.getSnapshot().entries).toEqual([])
    expect(chatSeqs(session.getSnapshot())).toEqual([])
    expect(session.captureWarmTail()).toBeUndefined()
    api.onHistoryIndex = indexReader
    api.onHistory = () => histResponse([ev.user(0, 'new')])
    await session.open()
    expect(chatSeqs(session.getSnapshot())).toEqual([0])
    expect(session.getSnapshot()).toMatchObject({ openState: 'open', openError: null })
  })

  it.each([
    { code: 'subagent-not-found', message: 'missing child', details: { parentSessionId: PARENT, childSessionId: SID } },
    unauthorized,
  ] as const)('withdraws an open child transcript and excerpts after $code', async (failure) => {
    const { api, session, withdrawn } = trackedSession()
    session.configureSubagent(child)
    session.handleRunning(true)
    api.onSubagentHistory = () => histResponse([ev.assistant(20, 2, 'answer')], true, undefined, projections)
    await session.open()
    expect(chatSeqs(session.getSnapshot())).toEqual([20])
    expect(session.getSnapshot().historyContext).toEqual(projections.historyContext)

    api.onSubagentHistory = async () => err(failure)
    if (failure.code === 'subagent-not-found') await session.loadOlder()
    else await expect(session.readCallHistory(ToolCallId('child-call'))).rejects.toThrow(failure.message)
    expect(api.callsOf('session.history')).toEqual([])
    expect(withdrawn).toHaveBeenCalledOnce()
    expect(session.getSnapshot()).toMatchObject({ openState: 'error', openError: failure, hasMore: false })
    expect(session.getSnapshot().historyContext).toBeUndefined()
    expect(session.eventSource.getSnapshot().entries).toEqual([])
    expect(chatSeqs(session.getSnapshot())).toEqual([])
  })

  it('keeps a child transcript on a transient failure and ignores a denial from an earlier window', async () => {
    const { api, session, withdrawn } = trackedSession()
    session.configureSubagent(child)
    api.onSubagentHistory = () => histResponse([ev.user(5, 'first')], true)
    session.enterStage()
    await session.open()
    api.onSubagentHistory = async () => err({ code: 'internal', message: 'retry later', details: {} })
    await session.loadOlder()
    expect(session.getSnapshot()).toMatchObject({ openState: 'open', historyLoadFailed: true })
    expect(chatSeqs(session.getSnapshot())).toEqual([5])

    const pending = deferred<Awaited<ReturnType<FakeApiClient['onSubagentHistory']>>>()
    api.onSubagentHistory = () => pending.promise
    const detail = session.readCallHistory(ToolCallId('earlier'))
    session.leaveStage()
    api.onSubagentHistory = () => histResponse([ev.user(6, 'current')])
    session.enterStage()
    await session.open()
    pending.resolve(err(unauthorized))
    await expect(detail).rejects.toMatchObject({ name: 'AbortError' })
    expect(chatSeqs(session.getSnapshot())).toEqual([6])
    expect(withdrawn).not.toHaveBeenCalled()
  })

  it.each(['subagent-not-found', 'subagent-unauthorized'] as const)('withdraws child history and delayed queue data on %s', async (code) => {
    const { api, session, withdrawn } = trackedSession(true)
    api.onSubagentHistory = () => histResponse([ev.user(0, 'private')])
    session.enterStage()
    await session.open()
    expect(chatSeqs(session.getSnapshot())).toEqual([0])
    const items = [{
      id: 'secret' as never, rpcId: 'private' as never, placement: 'queued' as const,
      message: createUserMessage({ content: [{ type: 'text', text: 'private' }] as never, source: { kind: 'user' } as never }),
    }]
    session.projections.apply('queuedInbox', items, 1)
    session.projections.setOptimistic('title', 'private')
    await vi.waitFor(() => { expect(session.getSnapshot().queue).toHaveLength(1) })
    api.onSubagentHistory = async () => err(code === 'subagent-not-found'
      ? { code, message: 'gone', details: { parentSessionId: PARENT, childSessionId: SID } }
      : { code, message: 'gone', details: { childSessionId: SID } })
    await expect(session.readCallHistory(ToolCallId('private'))).rejects.toThrow('gone')
    session.handleMuxEnvelope('late' as never, { type: 'session/queue', sessionId: SID, items })
    await flushSubmissionFrame()
    expect(withdrawn).toHaveBeenCalledOnce()
    expect(session.getSnapshot()).toMatchObject({ openState: 'error', queue: [] })
    expect(chatSeqs(session.getSnapshot())).toEqual([])
    expect(session.projections.values()).toEqual({})
    api.onSubagentHistory = () => histResponse([ev.user(1, 'fresh')])
    await session.open()
    expect(chatSeqs(session.getSnapshot())).toEqual([1])
  })

  it('keeps the transcript and cache when only the navigation index is unavailable', async () => {
    const { api, session, withdrawn } = trackedSession()
    api.onHistoryIndex = async () => err({ code: 'internal', message: 'unavailable', details: {} })
    api.onHistory = () => histResponse([ev.user(1, 'kept')])
    session.enterStage()
    await session.open()
    await vi.waitFor(() => { expect(session.getSnapshot().historyNavigation?.state).toBe('error') })
    expect(chatSeqs(session.getSnapshot())).toEqual([1])
    expect(session.captureWarmTail()?.entries).toHaveLength(1)
    expect(withdrawn).not.toHaveBeenCalled()
  })

  it('ignores a denied tool read from a superseded window', async () => {
    const { api, session, withdrawn } = trackedSession()
    session.enterStage()
    await session.open()
    const pending = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => pending.promise
    const tool = session.readCallHistory(ToolCallId('old'))
    session.leaveStage()
    api.onHistory = () => histResponse([ev.user(1, 'current')])
    session.enterStage()
    await session.open()
    pending.resolve(err(unavailable))
    await expect(tool).rejects.toMatchObject({ name: 'AbortError' })
    expect(chatSeqs(session.getSnapshot())).toEqual([1])
    expect(withdrawn).not.toHaveBeenCalled()
  })
})

describe('live event path', () => {
  async function opened(events: SessionEvent[] = plainTurn(0, 0, 'a', 'b')) {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(events)
    await session.open()
    return { api, session }
  }

  it('drops replayed frames at or below the window tail', async () => {
    const { session } = await opened()
    const before = session.getSnapshot()
    session.handleMuxEnvelope('r' as never, { type: 'session/event', sessionId: SID, event: ev.user(3, '重放') })
    await Promise.resolve()
    expect(session.getSnapshot().nodes).toEqual(before.nodes)
  })

  it('keeps the authoritative host blank bit across unrelated log events', async () => {
    const { session } = await opened([])
    session.handleBlank(true)
    expect(session.getSnapshot().composerPhase).toBe('blank')
    const feed = (event: SessionEvent) => { session.handleMuxEnvelope('r' as never, { type: 'session/event', sessionId: SID, event }) }
    feed(ev.commandRun(0, 'cmd-perm', 'permission', ' danger-full-access'))
    feed(ev.commandDone(1, 'cmd-perm', 'success', 'preset danger-full-access'))
    const snapshot = session.getSnapshot()
    expect(chatSeqs(snapshot)).toEqual([0, 1])
    expect(snapshot.composerPhase).toBe('blank')
  })

  it('activates a fresh conversation for a command-input View Node without opening a model turn', async () => {
    const { session } = await opened([])
    session.handleBlank(true)
    const feed = (event: SessionEvent) => {
      session.handleMuxEnvelope('r' as never, { type: 'session/event', sessionId: SID, event })
    }
    feed(ev.commandRun(0, 'cmd-goal', 'goal', ' '))
    feed(ev.commandDone(1, 'cmd-goal', 'success', 'No goal is currently set.'))

    expect(session.getSnapshot()).toMatchObject({
      blank: true,
      composerPhase: 'active',
    })
    expect(session.getSnapshot().chat.order.map(
      key => session.getSnapshot().chat.nodes.get(key)?.kind,
    )).toContain('command-input')
  })

  it('publishes hot animation-frame Definitions on a bounded cadence and lets an immediate event supersede the pending frame', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    const { session } = await opened()
    const published: number[][] = []
    session.subscribe(() => {
      published.push(chatSeqs(session.getSnapshot()))
    })
    const feed = (event: SessionEvent) => {
      session.handleMuxEnvelope('r' as never, { type: 'session/event', sessionId: SID, event })
    }

    feedStream(session, streamStart('att-1', 5, 1, 0))
    feedStream(session, streamChunk('att-1', 0, '累'))
    feedStream(session, streamChunk('att-1', 1, '计'))
    expect(published).toEqual([])
    expect(frames).toHaveLength(1)

    // Hot streams use a three-frame cadence. Each callback advances the
    // cadence; only the final callback publishes the accumulated snapshot.
    frames.shift()!(0)
    frames.shift()!(0)
    frames.shift()!(0)
    expect(published[0]).toHaveLength(8)

    feedStream(session, streamChunk('att-1', 2, '完成'))
    feed(ev.assistant(6, 1, '累计完成'))
    feedStream(session, streamEnd('att-1', 3, { kind: 'committed', eventType: 'assistant/message', seq: 6 }))
    await Promise.resolve()
    // The durable message publishes at stream end; its chunks stay visible
    // until the owning Step's boundary event retires them.
    expect(published).toHaveLength(2)
    expect(published[1]).toHaveLength(10)
    feed(ev.stepEnd(7, 1, 0))
    await Promise.resolve()
    expect(published[2]).toEqual([0, 1, 2, 3, 4, 5, 6, 7])

    frames.shift()!(0)
    expect(published).toHaveLength(3)
  })

  it('publishes session/queue frames on the animation-frame channel', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    const { session } = await opened()
    const published: number[] = []
    session.subscribe(() => {
      published.push(session.getSnapshot().queue.length)
    })

    const message = createUserMessage({
      content: [{ type: 'text', text: '排队消息' }] as never,
      source: { kind: 'user', rpcId: 'rpc-q' } as never,
    })
    session.handleMuxEnvelope('queue-1' as never, {
      type: 'session/queue', sessionId: SID,
      items: [{ id: 'q-1' as never, placement: 'queued' as const, message }],
    })
    session.handleMuxEnvelope('queue-2' as never, {
      type: 'session/queue', sessionId: SID,
      items: [{ id: 'q-1' as never, placement: 'queued' as const, message },
        { id: 'q-2' as never, placement: 'queued' as const, message }],
    })

    // The two baselines coalesce into one frame publication — no per-envelope flush.
    expect(published).toEqual([])
    expect(frames).toHaveLength(1)
    frames.shift()!(0)
    expect(published).toEqual([2])
  })

  it('publishes a timeline-only boundary even when no Definition claims the event', async () => {
    const api = new FakeApiClient()
    api.onHistory = () => histResponse([])
    const conversation: ConversationRuntime = {
      events: {
        entries: () => [],
        fallbackEntry: () => undefined,
      } as unknown as ConversationRuntime['events'],
      views: {
        entries: () => [testViewDefinition()],
      } as unknown as ConversationRuntime['views'],
    }
    const session = new Session(SID, api, fakeRemote(api), { conversation })
    await session.open()
    const snapshots: ConversationSnapshot[] = []
    session.subscribe(() => { snapshots.push(session.getSnapshot()) })

    session.handleMuxEnvelope('timeline' as never, {
      type: 'session/event',
      sessionId: SID,
      event: ev.turnStart(0, 1),
    })
    await Promise.resolve()

    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]?.chat.timeline.turns.get(1)?.status).toBe('open')
  })

  it('repairs a seq gap by repulling the tail page instead of appending a hole', async () => {
    const { api, session } = await opened(plainTurn(0, 0, 'a', 'b')) // tail seq = 5
    const repaired = [...plainTurn(0, 0, 'a', 'b'), ...plainTurn(6, 1, 'c', 'd')]
    api.onHistory = () => histResponse(repaired)
    // seq 9 with tail 5 → gap; the event detours to the buffer and one history refetch fires.
    session.handleMuxEnvelope('r' as never, { type: 'session/event', sessionId: SID, event: ev.assistant(9, 1, 'd') })
    await vi.waitFor(() => {
      expect(api.callsOf('session.history').length).toBe(2)
    })
    await Promise.resolve()
    const seqs = session.getSnapshot().nodes.map(n => n.seq)
    expect(seqs).toEqual([1, 3, 7, 9]) // both turns' user/assistant, no hole, no duplicate 9
  })

  it('merges a gap repair into the existing window instead of shrinking to the tail', async () => {
    const initial = plainTurn(6, 1, '保留的问题', '保留的回答')
    const repaired = [...initial, ...plainTurn(12, 2, '缺口之后的问题', '缺口之后的回答')]
    const { api, session } = makeSession()
    api.onHistory = payload => payload.beforeSeq === undefined && api.callsOf('session.history').length > 0
      ? histResponse(repaired, true)
      : histResponse(initial, true)
    await session.open()
    session.handleMuxEnvelope('gap' as never, {
      type: 'session/event', sessionId: SID, event: ev.assistant(18, 2, '缺口之后的回答'),
    })
    await vi.waitFor(() => { expect(api.callsOf('session.history')).toHaveLength(2) })
    await vi.waitFor(() => { expect(chatSeqs(session.getSnapshot())).toContain(7) })
    expect(chatSeqs(session.getSnapshot())).toEqual([...Array(13).keys()].map(seq => seq + 6))
    expect(session.getSnapshot().hasMore).toBe(true)
  })
})

describe('paging', () => {
  it('prepends an older page and keeps seq continuity', async () => {
    const older = plainTurn(0, 0, '旧问', '旧答')
    const newer = plainTurn(6, 1, '新问', '新答')
    const { api, session } = makeSession()
    api.onHistory = payload => payload.beforeSeq === undefined
      ? histResponse(newer, true)
      : histResponse(older, false)
    await session.open()
    await session.loadOlder()
    const snapshot = session.getSnapshot()
    expect(api.callsOf('session.history')).toMatchObject([{}, { beforeSeq: 6 }].map(p => ({ sessionId: SID, ...p })))
    expect(snapshot.hasMore).toBe(false)
    expect(snapshot.nodes.map(n => n.seq)).toEqual([1, 3, 7, 9])
  })

  it('installs a page without interpreting business replacement metadata', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse([
      ev.compactSummary(80, '窗外范围的摘要', 3, 40),
      ev.compactCheckpoint(81, 80, 3, 40),
      ev.user(82, '压缩后的新问题'),
    ], true)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await session.open()
      const snapshot = session.getSnapshot()
      expect(snapshot.openState).toBe('open')
      expect(chatSeqs(snapshot)).toEqual([80, 81, 82])
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('drops a discontinuous older page while keeping the window and a manual retry', async () => {
    const { api, session } = makeSession()
    api.onHistory = payload => payload.beforeSeq === undefined
      ? histResponse(plainTurn(10, 1, '新', '页'), true)
      : histResponse(plainTurn(0, 0, '断', '层'), true) // tail seq 5, but baseSeq is 10 → hole
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await session.open()
      const nodesBefore = session.getSnapshot().nodes
      await session.loadOlder()
      const snapshot = session.getSnapshot()
      expect(snapshot.nodes).toEqual(nodesBefore)
      expect(snapshot.hasMore).toBe(true)
      expect(snapshot.historyLoadFailed).toBe(true)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('ignores loadOlder while one is in flight (single request)', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(6, 1, 'x', 'y'), true)
    await session.open()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => gate.promise
    const first = session.loadOlder()
    const second = session.loadOlder()
    gate.resolve(ok({
      events: entries(plainTurn(0, 0, 'a', 'b')) as never[],
      hasMore: false,
      modelSelection: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }))
    await Promise.all([first, second])
    expect(api.callsOf('session.history')).toHaveLength(2) // open + one page, not two
  })
})

describe('history navigation index', () => {
  it('coalesces completions while an index read is pending and rejects older revisions', async () => {
    const { api, session } = makeSession()
    onTestFinished(() => { session.dispose() })
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onHistoryIndex']>>>()
    api.onHistory = () => histResponse([ev.turnStart(0, 1)])
    api.onHistoryIndex = () => gate.promise
    session.enterStage()
    await session.open()
    await vi.waitFor(() => { expect(api.callsOf('session.historyIndex')).toHaveLength(1) })
    vi.useFakeTimers()
    try {
      const finish = (seq: number) => {
        session.handleMuxEnvelope('end' as never, {
          type: 'session/event', sessionId: SID, event: ev.turnEnd(seq, 1),
        })
      }
      const revision = (asOfSeq: number) => ok({ asOfSeq, totalTurns: 1, items: [], truncated: false })
      finish(1)
      await vi.advanceTimersByTimeAsync(750)
      expect(api.callsOf('session.historyIndex')).toHaveLength(1)
      api.onHistoryIndex = async () => revision(1)
      gate.resolve(revision(0))
      await vi.advanceTimersByTimeAsync(0)
      expect(api.callsOf('session.historyIndex')).toHaveLength(2)
      api.onHistoryIndex = async () => revision(0)
      finish(2)
      await vi.advanceTimersByTimeAsync(750)
      expect(session.getSnapshot().historyNavigation).toMatchObject({ asOfSeq: 1, state: 'ready' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('loads bounded turn markers after the tail without delaying the first page', async () => {
    const { api, session } = makeSession()
    const tail = plainTurn(12, 3, '当前问题', '当前回答')
    api.onHistory = () => histResponse(tail, true)
    api.onHistoryIndex = () => Promise.resolve(ok({
      asOfSeq: 17,
      totalTurns: 3,
      items: [
        { turn: 1, startSeq: 0, endSeq: 5, prompt: '第一问', response: '第一答' },
        { turn: 2, startSeq: 6, endSeq: 11, prompt: '第二问', response: '第二答' },
        { turn: 3, startSeq: 12, endSeq: 17, prompt: '当前问题', response: '当前回答' },
      ],
      truncated: false,
    }))

    session.enterStage()
    await session.open()
    // The open promise settles on the history page; the index is deliberately
    // scheduled separately so a slow metadata query cannot block first paint.
    expect(session.getSnapshot().openState).toBe('open')
    await vi.waitFor(() => { expect(api.callsOf('session.historyIndex')).toHaveLength(1) })
    await vi.waitFor(() => { expect(session.getSnapshot().historyNavigation?.state).toBe('ready') })
    expect(session.getSnapshot().historyNavigation?.items).toHaveLength(3)
    expect(session.getSnapshot().historyNavigation?.items[0]?.startSeq).toBe(0)
  })

  it('materializes only the pages needed for an index jump and propagates stage cancellation', async () => {
    const { api, session } = makeSession()
    const older = plainTurn(0, 1, '旧问题', '旧回答')
    const newer = plainTurn(6, 2, '新问题', '新回答')
    api.onHistory = payload => payload.beforeSeq === undefined
      ? histResponse(newer, true)
      : histResponse(older, false)
    api.onHistoryIndex = () => Promise.resolve(ok({
      asOfSeq: 11,
      totalTurns: 2,
      items: [
        { turn: 1, startSeq: 0, endSeq: 5, prompt: '旧问题' },
        { turn: 2, startSeq: 6, endSeq: 11, prompt: '新问题' },
      ],
      truncated: false,
    }))
    session.enterStage()
    await session.open()
    await vi.waitFor(() => { expect(api.callsOf('session.historyIndex')).toHaveLength(1) })
    expect(await session.loadHistoryUntil(0)).toBe(true)
    expect(api.callsOf('session.history')).toHaveLength(2)
    expect(session.getSnapshot().nodes.map(node => node.seq)).toEqual([1, 3, 7, 9])

    vi.useFakeTimers()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onHistoryIndex']>>>()
    try {
      api.onHistoryIndex = () => gate.promise
      session.handleMuxEnvelope('turn-end' as never, {
        type: 'session/event', sessionId: SID, event: ev.turnEnd(12, 2),
      })
      await vi.advanceTimersByTimeAsync(750)
      await vi.waitFor(() => { expect(api.lastHistoryIndexSignal).toBeDefined() })
      session.leaveStage()
      expect(api.lastHistoryIndexSignal?.aborted).toBe(true)
      gate.resolve(ok({ asOfSeq: 12, totalTurns: 2, items: [], truncated: false }))
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('conversation-tier history', () => {
  it('treats omittedSpans as the logical base so loadOlder stays continuous', async () => {
    const { api, session } = makeSession()
    api.onHistory = (payload) => {
      if (payload.beforeSeq === undefined) {
        return histResponse([ev.assistant(10, 1, '尾')], true, [{ startSeq: 2, endSeq: 9 }])
      }
      expect(payload.beforeSeq).toBe(2)
      expect(payload.detail).toBe('conversation')
      return histResponse([ev.user(1, '头')], false)
    }
    await session.open()
    expect(session.getSnapshot().historyDetail).toBe('conversation')
    await session.loadOlder()
    expect(session.getSnapshot().nodes.map(node => node.seq)).toEqual([1, 10])
    expect(session.getSnapshot().hasMore).toBe(false)
  })

  it('does not repairGap when the next live seq is logicalTail + 1 across omitted spans', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse([ev.assistant(10, 1, '尾')], false, [{ startSeq: 2, endSeq: 9 }])
    await session.open()
    expect(api.callsOf('session.history')).toHaveLength(1)
    session.handleMuxEnvelope('r' as never, {
      type: 'session/event',
      sessionId: SID,
      event: ev.user(11, 'live'),
    })
    await Promise.resolve()
    expect(api.callsOf('session.history')).toHaveLength(1)
    expect(session.getSnapshot().nodes.map(node => node.seq)).toEqual([10, 11])
  })

  it('merges detail fill by seq, clears spans, and ignores a second fill', async () => {
    const { api, session } = makeSession()
    const conversationPage = [ev.user(1, '问'), ev.assistant(10, 1, '答')]
    const chunks = [2, 3, 4, 5, 6, 7, 8, 9].map(seq => ev.attempt(seq, 1))
    api.onHistory = (payload) => {
      if (payload.detail !== 'full') {
        return histResponse(conversationPage, false, [{ startSeq: 2, endSeq: 9 }])
      }
      return histResponse([...conversationPage.slice(0, 1), ...chunks, conversationPage[1]!], false)
    }
    await session.open()
    expect(session.getSnapshot().historyDetail).toBe('conversation')
    await session.ensureHistoryDetail()
    expect(session.getSnapshot().historyDetail).toBe('full')
    const afterFirst = api.callsOf('session.history').length
    await session.ensureHistoryDetail()
    expect(api.callsOf('session.history')).toHaveLength(afterFirst)
    expect(api.callsOf('session.history').filter(call =>
      (call as { detail?: string }).detail === 'full')).toHaveLength(1)
  })

  it('keeps restored diagnostic attempts out of the running warm prefix and leaves their reload to the reader', async () => {
    const { api, session } = makeSession()
    onTestFinished(() => { session.dispose() })
    const opening = [ev.turnStart(12, 1), ev.stepStart(13, 1)]
    const message = ev.assistant(15, 1, 'draft')
    const full = [...opening, ev.attempt(14, 1), message]
    const tail = ev.toolResult(16, 1, 'call', 'output')
    api.onHistory = async ({ detail, beforeSeq }) => {
      if (detail === 'full') {
        return { ...await histResponse(beforeSeq === undefined ? [...full, tail] : full, true), responseBytes: 1024 * 1024 }
      }
      if (beforeSeq === undefined) return histResponse([tail], true, undefined, {
        asOfSeq: 16, values: { turnBoundary: { turn: 1, startSeq: 12, startedAt: 1, totalMs: 0 } },
      })
      return { ...await histResponse([...opening, message], true, [{ startSeq: 14, endSeq: 14 }]), responseBytes: 600 }
    }
    session.handleRunning(true)
    session.enterStage()
    await session.open()
    await vi.waitFor(() => { expect(session.getSnapshot().loadingOlder).toBe(false) })
    expect(session.captureWarmTail()?.entries.map(row => row.event.seq)).toEqual([12, 13, 15, 16])
    await session.ensureHistoryDetail()
    expect(chatSeqs(session.getSnapshot())).toEqual([12, 13, 14, 15, 16])
    const warm = session.captureWarmTail()
    if (warm === undefined) throw new Error('Expected the original tail to remain cacheable')
    expect(warm.entries.map(row => row.event.seq)).toEqual([16])
    expect(warm.liveHistory).toMatchObject({ pages: 1, bytes: 600 })
    session.dispose()

    const reopened = new Session(SID, api, fakeRemote(api), {
      conversation: TEST_CONVERSATION,
      projections: session.projections,
      consumeWarmTail: () => ({ kind: 'snapshot', snapshot: warm }),
    })
    onTestFinished(() => { reopened.dispose() })
    reopened.handleRunning(true)
    reopened.enterStage()
    await reopened.open()
    expect(api.callsOf('session.history')).toHaveLength(3)
    await reopened.loadOlder()
    expect(api.callsOf('session.history').at(-1)).toMatchObject({ beforeSeq: 16, detail: 'full' })
    expect(chatSeqs(reopened.getSnapshot())).toEqual([12, 13, 14, 15, 16])
  })

  it('walks older full pages until the window spans are covered', async () => {
    const { api, session } = makeSession()
    api.onHistory = (payload) => {
      if (payload.detail !== 'full') {
        return histResponse(
          [ev.user(1, '问'), ev.assistant(20, 1, '答')],
          false,
          [{ startSeq: 2, endSeq: 19 }],
        )
      }
      if (payload.beforeSeq === undefined) {
        return histResponse(
          [ev.attempt(15, 1), ev.assistant(20, 1, '答')],
          true,
        )
      }
      expect(payload.beforeSeq).toBe(15)
      return histResponse([
        ev.user(1, '问'),
        ...Array.from({ length: 18 }, (_, index) => ev.attempt(index + 2, 1)),
        ev.assistant(20, 1, '答'),
      ], false)
    }
    await session.open()
    await session.ensureHistoryDetail()
    expect(session.getSnapshot().historyDetail).toBe('full')
    expect(api.callsOf('session.history').filter(call =>
      (call as { detail?: string }).detail === 'full')).toHaveLength(2)
  })

  it('finishes an empty history without fetching a detail page', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse([])
    await session.open()
    await session.ensureHistoryDetail()
    expect(session.getSnapshot().historyDetail).toBe('full')
    expect(api.callsOf('session.history')).toHaveLength(1)
  })

  it('marks a conversation page with no omitted spans as full without a fill fetch', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse([ev.user(1, '问'), ev.assistant(2, 1, '答')], false)
    await session.open()
    await session.ensureHistoryDetail()
    expect(session.getSnapshot().historyDetail).toBe('full')
    expect(api.callsOf('session.history').filter(call =>
      (call as { detail?: string }).detail === 'full')).toHaveLength(0)
  })

  it('returns a failed detail fill to the retryable conversation tier', async () => {
    const { api, session } = makeSession()
    api.onHistory = (payload) => {
      if (payload.detail !== 'full') {
        return histResponse([ev.user(1, '问'), ev.assistant(2, 1, '答')], false, [{ startSeq: 3, endSeq: 4 }])
      }
      return Promise.reject(new Error('history detail unavailable'))
    }
    await session.open()
    await expect(session.ensureHistoryDetail()).rejects.toThrow('history detail unavailable')
    expect(session.getSnapshot().historyDetail).toBe('conversation')
  })

  it('keeps prompt sendable while conversation-tier open is still loading', async () => {
    const { api, session } = makeSession()
    session.handleBlank(false)
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => gate.promise
    const opening = session.open()
    expect(session.getSnapshot().openState).toBe('loading')
    const sending = session.prompt([{ type: 'text', text: '先发' }], 'queue')
    gate.resolve(ok({ events: entries(plainTurn(0, 0, 'a', 'b')) as never[], hasMore: false }))
    await opening
    const result = await sending
    expect(result).toEqual({ ok: true, value: { accepted: true } })
    expect(api.callsOf('session.prompt')).toHaveLength(1)
  })
})

describe('prompt and cancel errors', () => {
  it('routes an addressed child through non-activating history, continuation prompt, and interrupt only', async () => {
    const api = new FakeApiClient()
    const session = new Session(SID, api, fakeRemote(api), {
      address: { parentSessionId: PARENT, childSessionId: SID, mode: 'continuable' },
      parentAvailable: true,
    })
    await session.open()
    const prompted = await session.prompt([{ type: 'text', text: '继续' }], 'queue')
    const cancelled = await session.cancel()

    expect(prompted).toEqual({ ok: true, value: { accepted: true } })
    expect(cancelled).toEqual({ ok: true, value: { accepted: true } })
    expect(api.callsOf('subagent.history')).toEqual([
      {
        parentSessionId: PARENT, childSessionId: SID, mode: 'continuable',
        maxMessages: 50, detail: 'conversation',
      },
    ])
    expect(api.callsOf('subagent.prompt')).toEqual([
      {
        requestId: expect.any(String) as string,
        parentSessionId: PARENT, childSessionId: SID, mode: 'continuable',
        delivery: 'queue',
        content: [{ type: 'text', text: '继续' }],
        clientTimeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    ])
    expect(api.callsOf('subagent.interrupt')).toEqual([
      { parentSessionId: PARENT, childSessionId: SID, mode: 'continuable' },
    ])
    expect(api.callsOf('session.history')).toEqual([])
    expect(api.callsOf('session.prompt')).toEqual([])
    expect(api.callsOf('session.cancel')).toEqual([])
    // A successful interrupt leaves no stop error behind.
    expect(session.getSnapshot().promptError).toBeNull()
    expect(session.getSnapshot().subagent).toEqual({
      address: { parentSessionId: PARENT, childSessionId: SID, mode: 'continuable' },
      parentAvailable: true,
    })
  })

  it('keeps a child request id after a lost response and renews it after acceptance', async () => {
    const api = new FakeApiClient()
    const session = new Session(SID, api, fakeRemote(api), {
      address: { parentSessionId: PARENT, childSessionId: SID, mode: 'continuable' },
      parentAvailable: true,
    })
    await session.open()
    const content = [{ type: 'text' as const, text: 'retry' }]
    const send = api.onSubagentPrompt
    api.onSubagentPrompt = () => Promise.reject(new Error('response lost'))
    await expect(session.prompt(content, 'queue')).resolves.toMatchObject({ ok: false })
    api.onSubagentPrompt = send
    await expect(session.prompt(content, 'queue')).resolves.toMatchObject({ ok: true })
    await expect(session.prompt(content, 'queue')).resolves.toMatchObject({ ok: true })
    const calls = api.callsOf('subagent.prompt') as { requestId: string }[]
    expect(calls[1]!.requestId).toBe(calls[0]!.requestId)
    expect(calls[2]!.requestId).not.toBe(calls[0]!.requestId)
  })

  it('forwards upload-shaped image parts to a continuable child', async () => {
    const api = new FakeApiClient()
    const session = new Session(SID, api, fakeRemote(api), {
      address: { parentSessionId: PARENT, childSessionId: SID, mode: 'continuable' },
      parentAvailable: true,
    })
    await session.open()
    const content = [
      { type: 'text' as const, text: '请看图' },
      { type: 'image' as const, mediaType: 'image/png' as const, data: 'aGk=', name: 'shot.png' },
    ]
    await expect(session.prompt(content, 'queue')).resolves.toMatchObject({ ok: true })
    expect(api.callsOf('subagent.prompt')).toEqual([{
      requestId: expect.any(String) as string,
      parentSessionId: PARENT,
      childSessionId: SID,
      mode: 'continuable',
      delivery: 'queue',
      content,
      clientTimeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
    }])
  })

  it('lands an interrupt business failure in promptError with op=stop', async () => {
    const api = new FakeApiClient()
    api.onSubagentInterrupt = () => Promise.resolve(err({
      code: 'subagent-unauthorized', message: 'nope', details: { childSessionId: SID },
    }) as never)
    const session = new Session(SID, api, fakeRemote(api), {
      address: { parentSessionId: PARENT, childSessionId: SID, mode: 'continuable' },
      parentAvailable: true,
    })
    await session.open()
    const cancelled = await session.cancel()
    expect(cancelled).toMatchObject({ ok: false, error: { code: 'subagent-unauthorized' } })
    expect(session.getSnapshot().promptError).toMatchObject({
      op: 'stop', error: { code: 'subagent-unauthorized' },
    })
  })

  it('keeps one-shot history readable without exposing prompt or cancel transport', async () => {
    const api = new FakeApiClient()
    const session = new Session(SID, api, fakeRemote(api), {
      address: { parentSessionId: PARENT, childSessionId: SID, mode: 'one-shot' },
    })
    await session.open()
    const prompted = await session.prompt([{ type: 'text', text: '继续' }], 'queue')
    const cancelled = await session.cancel()

    expect(prompted).toMatchObject({ ok: false, error: { code: 'subagent-not-resumable' } })
    expect(cancelled).toMatchObject({ ok: false, error: { code: 'subagent-delivery-unavailable' } })
    expect(api.callsOf('subagent.history')).toEqual([
      {
        parentSessionId: PARENT, childSessionId: SID, mode: 'one-shot',
        maxMessages: 50, detail: 'conversation',
      },
    ])
    expect(api.callsOf('subagent.prompt')).toEqual([])
    expect(api.callsOf('subagent.interrupt')).toEqual([])
    expect(api.callsOf('session.cancel')).toEqual([])
  })

  it('sends content through session.prompt; composerPhase steps blank → engaging synchronously at send entry', async () => {
    const { api, session } = makeSession()
    session.handleBlank(true)
    // The blank → engaging edge fires before the RPC settles: the first-send
    // flow reads the phase on the session area's first frame to keep the
    // guidance hero from flashing back in.
    expect(session.getSnapshot().composerPhase).toBe('blank')
    const inFlight = session.prompt([{ type: 'text', text: '要发的' }], 'queue')
    expect(session.getSnapshot().composerPhase).toBe('engaging')
    const result = await inFlight
    expect(result.ok).toBe(true)
    // Monotone: settlement alone does not step the phase anywhere.
    expect(session.getSnapshot().composerPhase).toBe('engaging')
    expect(api.callsOf('session.prompt')).toMatchObject([{
      sessionId: SID,
      mode: 'queue',
      content: [{ type: 'text', text: '要发的' }],
      clientTimeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
    }])
    // First content lands (running turn): engaging → active.
    session.handleRunning(true)
    expect(session.getSnapshot().composerPhase).toBe('active')
  })

  it('business failure lands in promptError with op=send; the phase stays engaging (retry, no hero bounce)', async () => {
    const { api, session } = makeSession()
    session.handleBlank(true)
    api.onPrompt = () => Promise.resolve(err({ code: 'agent-busy', message: 'busy', details: { reason: 'x' } }))
    const result = await session.prompt([{ type: 'text', text: '失败的' }], 'queue')
    expect(result.ok).toBe(false)
    expect(session.getSnapshot().promptError).toMatchObject({ op: 'send', error: { code: 'agent-busy' } })
    // Failed first prompt: composer + error strip is the retry surface —
    // blank is unreachable once a send was initiated.
    expect(session.getSnapshot().composerPhase).toBe('engaging')
  })

  it('lands cancel failures in promptError with op=stop', async () => {
    const { api, session } = makeSession()
    api.onCancel = () => Promise.reject(new Error('cancel transport down'))
    const result = await session.cancel()
    expect(result.ok).toBe(false)
    expect(session.getSnapshot().promptError).toMatchObject({ op: 'stop', error: { code: 'internal' } })
  })

  it('reads session-authorized attachment bytes and keeps the opaque id on the wire', async () => {
    const { api, session } = makeSession()
    const result = await session.readAttachment('attachment-1' as never)
    expect(result).toEqual({
      ok: true,
      value: {
        attachment: { attachmentId: 'a', mediaType: 'image/png', bytes: 1, width: 1, height: 1 },
        data: Uint8Array.of(0),
      },
    })
    expect(api.callsOf('session.attachment')).toEqual([{
      sessionId: SID, attachmentId: 'attachment-1',
    }])
  })
})

describe('rename', () => {
  it('settles the title projection cell from the unary response (higher-seq-wins vs the push frame)', async () => {
    const { api, session } = makeSession()
    api.onRename = () => Promise.resolve(ok({ title: '正名', seq: 7 }))
    const result = await session.rename('  正名  ')
    expect(result).toMatchObject({ ok: true, value: { title: '正名', seq: 7 } })
    expect(api.callsOf('session.rename')).toMatchObject([{ sessionId: SID, title: '  正名  ' }])
    expect(session.projections.faceOf('title').getSnapshot()).toBe('正名')
    // A stale lower-seq apply (the push-frame path routes into this same
    // store) must not roll the settled value back.
    session.projections.apply('title', '旧名', 3)
    expect(session.projections.faceOf('title').getSnapshot()).toBe('正名')
  })

  it('returns the business error untouched and folds a transport throw to internal', async () => {
    const { api, session } = makeSession()
    session.projections.apply('title', '原名', 1)
    api.onRename = async () => ok({ title: '原名', seq: 1 })
    await session.rename('临时名称')
    expect(session.projections.faceOf('title').getSnapshot()).toBe('原名')

    const rejectGate = deferred<Awaited<ReturnType<FakeApiClient['onRename']>>>()
    api.onRename = () => rejectGate.promise
    const pending = session.rename('  预览名  ')
    expect(session.projections.faceOf('title').getSnapshot()).toBe('预览名')
    rejectGate.resolve(err({ code: 'title-invalid', message: 'empty', details: { sessionId: SID } }))
    const rejected = await pending
    expect(rejected).toMatchObject({ ok: false, error: { code: 'title-invalid' } })
    expect(session.projections.faceOf('title').getSnapshot()).toBe('原名')

    api.onRename = () => Promise.resolve(err({ code: 'title-invalid', message: 'empty', details: { sessionId: SID } }))
    const blankRejected = await session.rename('   ')
    expect(blankRejected).toMatchObject({ ok: false, error: { code: 'title-invalid' } })
    expect(session.projections.faceOf('title').getSnapshot()).toBe('原名')

    const throwGate = deferred<Awaited<ReturnType<FakeApiClient['onRename']>>>()
    api.onRename = () => throwGate.promise
    const throwing = session.rename('x')
    expect(session.projections.faceOf('title').getSnapshot()).toBe('x')
    throwGate.reject(new Error('rename transport down'))
    const folded = await throwing
    expect(folded).toMatchObject({ ok: false, error: { code: 'internal' } })
    expect(session.projections.faceOf('title').getSnapshot()).toBe('原名')
  })
})

describe('pending submission echoes', () => {
  it('forwards requestId and retires one echo for duplicate queue/durable observations', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse([])
    await session.open()
    const retired = vi.fn()
    const imageRef = {
      attachmentId: 'sha256:submission-image' as never,
      mediaType: 'image/png' as const,
      bytes: 4,
      width: 2,
      height: 2,
      name: 'submission.png',
    }
    session.handleRunning(true)
    const handle = session.beginSubmission({
      mode: 'queue',
      text: '带图消息',
      images: [{ previewUrl: 'blob:submission', name: 'submission.png' }],
      onRetire: retired,
    })
    expect(session.getSnapshot().pendingSubmissions).toMatchObject([{
      requestId: handle.requestId,
      placement: 'queued',
      text: '带图消息',
      images: [{ previewUrl: 'blob:submission', name: 'submission.png' }],
    }])

    await expect(session.prompt(
      [{ type: 'text', text: '带图消息' }],
      'queue',
      undefined,
      handle.requestId,
    )).resolves.toMatchObject({ ok: true })
    expect(api.callsOf('session.prompt')).toMatchObject([{
      sessionId: SID,
      mode: 'queue',
      requestId: handle.requestId,
    }])
    expect(session.getSnapshot().pendingSubmissions?.[0]?.received).toBeUndefined()

    const message = createUserMessage({
      content: [{ type: 'image', attachment: imageRef }, { type: 'text', text: '带图消息' }] as never,
      source: { kind: 'user', rpcId: handle.requestId } as never,
    })
    const durable = {
      seq: SessionSeq(0),
      time: 1_700_000_000_000,
      type: 'user/message',
      surfaceOp: 'append',
      data: message,
    } as SessionEvent
    const queue = {
      type: 'session/queue' as const,
      sessionId: SID,
      items: [{
        id: 'queue-submission' as never,
        rpcId: handle.requestId,
        placement: 'queued' as const,
        message,
      }],
    }

    // Both delivery paths can report the same admission before the next
    // frame; the settlement latch must call the owner exactly once.
    session.handleMuxEnvelope('queue-1' as never, queue)
    session.handleMuxEnvelope('durable-1' as never, { type: 'session/event', sessionId: SID, event: durable })
    session.handleMuxEnvelope('queue-2' as never, queue)
    session.handleMuxEnvelope('durable-2' as never, { type: 'session/event', sessionId: SID, event: durable })
    expect(session.getSnapshot().pendingSubmissions).toHaveLength(1)
    await flushSubmissionFrame()
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(retired).toHaveBeenCalledTimes(1)
    expect(retired).toHaveBeenCalledWith({ reason: 'observed', attachments: [imageRef] })
  })

  it('retires failed submissions for business, transport, and abort outcomes', async () => {
    const cases = [
      {
        label: 'business',
        setup: (api: FakeApiClient) => {
          api.onPrompt = () => Promise.resolve(err({ code: 'agent-busy', message: 'busy', details: { reason: 'busy' } }))
        },
      },
      {
        label: 'transport',
        setup: (api: FakeApiClient) => {
          api.onPrompt = () => Promise.reject(new Error('wire down'))
        },
      },
      {
        label: 'abort',
        setup: (api: FakeApiClient) => {
          api.onPrompt = () => Promise.reject(new DOMException('aborted', 'AbortError'))
        },
      },
    ] as const

    for (const testCase of cases) {
      const { api, session } = makeSession()
      testCase.setup(api)
      const retired = vi.fn()
      const handle = session.beginSubmission({ mode: 'queue', text: testCase.label, images: [], onRetire: retired })
      const controller = new AbortController()
      const result = await session.prompt(
        [{ type: 'text', text: testCase.label }],
        'queue',
        controller.signal,
        handle.requestId,
      )
      expect(result.ok).toBe(false)
      expect(session.getSnapshot().pendingSubmissions).toEqual([])
      expect(retired).toHaveBeenCalledOnce()
      expect(retired).toHaveBeenCalledWith({ reason: 'failed' })
      expect(api.lastPromptSignal).toBe(controller.signal)
    }
  })

  it('releases later submissions when an earlier retirement listener fails', () => {
    const { session } = makeSession()
    const observer = vi.fn()
    session.beginSubmission({ mode: 'queue', text: 'one', images: [], onRetire: () => { throw new Error('observer failed') } })
    session.beginSubmission({ mode: 'queue', text: 'two', images: [], onRetire: observer })
    expect(() => { session.dispose() }).toThrow(AggregateError)
    expect(observer.mock.calls).toEqual([[{ reason: 'failed' }]])
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(() => { session.dispose() }).not.toThrow()
  })

  it('disposes an unresolved echo once and leaves no pending submission', () => {
    const { session } = makeSession()
    const retired = vi.fn()
    session.beginSubmission({ mode: 'queue', text: '待处理', images: [], onRetire: retired })
    session.dispose()
    session.dispose()
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(retired).toHaveBeenCalledOnce()
    expect(retired).toHaveBeenCalledWith({ reason: 'failed' })
  })

  const queueFrame = (items: readonly { rpcId?: string }[]) => ({
    type: 'session/queue' as const,
    sessionId: SID,
    items: items.map((item, index) => ({
      id: `queue-${index}` as never,
      rpcId: item.rpcId as never,
      placement: 'queued' as const,
      message: createUserMessage({ content: [{ type: 'text', text: '队' }] as never, source: { kind: 'user' } as never }),
    })),
  })

  it('settles a queue-observed echo during disposal even if its scheduled frame never runs', () => {
    const { session } = makeSession()
    const callbacks = new Map<number, FrameRequestCallback>()
    const cancel = vi.fn((id: number) => { callbacks.delete(id) })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      callbacks.set(1, cb)
      return 1
    })
    vi.stubGlobal('cancelAnimationFrame', cancel)
    try {
      const retired = vi.fn()
      session.handleRunning(true)
      const handle = session.beginSubmission({ mode: 'steer', text: 'pending', images: [], onRetire: retired })
      session.handleMuxEnvelope('queue' as never, queueFrame([{ rpcId: handle.requestId }]))
      expect(retired).not.toHaveBeenCalled()
      expect(callbacks.size).toBe(1)
      session.dispose()
      session.dispose()
      expect(cancel).toHaveBeenCalledWith(1)
      expect(callbacks.size).toBe(0)
      expect(retired.mock.calls).toEqual([[{ reason: 'observed', attachments: [] }]])
      expect(session.getSnapshot().pendingSubmissions).toEqual([])
    } finally { session.dispose(); vi.unstubAllGlobals() }
  })

  const durableUser = (seq: number, rpcId: string): SessionEvent => ({
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    type: 'user/message',
    surfaceOp: 'append',
    data: createUserMessage({
      content: [{ type: 'text', text: '到' }] as never,
      source: { kind: 'user', rpcId } as never,
    }),
  })

  const spliceEvent = (seq: number, outcome?: 'canceled'): SessionEvent => ({
    seq: SessionSeq(seq),
    time: 1_700_000_000_000 + seq,
    type: 'agent/inbox/spliced',
    data: {
      target: 'next-turn', start: 0, removedCount: 1, inserted: [],
      ...(outcome === undefined ? {} : { outcome }),
    },
  })

  it('fails a departed transcript echo only after the log moves past its queue removal', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse([])
    await session.open()
    const retired = vi.fn()
    const handle = session.beginSubmission({ mode: 'queue', text: '先丢', images: [], onRetire: retired })
    session.handleMuxEnvelope('q1' as never, queueFrame([{ rpcId: handle.requestId }]))
    session.handleMuxEnvelope('q2' as never, queueFrame([]))
    // Removal alone is not proof: the durable admission may still be in flight.
    expect(session.getSnapshot().pendingSubmissions).toHaveLength(1)
    expect(retired).not.toHaveBeenCalled()
    session.handleMuxEnvelope('e1' as never, { type: 'session/event', sessionId: SID, event: ev.turnEnd(9, 1) })
    await flushSubmissionFrame()
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(retired).toHaveBeenCalledWith({ reason: 'failed' })
  })

  it('fails a departed transcript echo immediately on a canceled splice', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse([])
    await session.open()
    const retired = vi.fn()
    const handle = session.beginSubmission({ mode: 'queue', text: '被取消', images: [], onRetire: retired })
    session.handleMuxEnvelope('q1' as never, queueFrame([{ rpcId: handle.requestId }]))
    session.handleMuxEnvelope('q2' as never, queueFrame([]))
    session.handleMuxEnvelope('e1' as never, { type: 'session/event', sessionId: SID, event: spliceEvent(4, 'canceled') })
    await flushSubmissionFrame()
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(retired).toHaveBeenCalledWith({ reason: 'failed' })
  })

  it('settles a transcript echo observed when admission follows the queue removal', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse([])
    await session.open()
    const retired = vi.fn()
    const handle = session.beginSubmission({ mode: 'queue', text: '迟到录取', images: [], onRetire: retired })
    session.handleMuxEnvelope('q1' as never, queueFrame([{ rpcId: handle.requestId }]))
    session.handleMuxEnvelope('q2' as never, queueFrame([]))
    session.handleMuxEnvelope('e1' as never, { type: 'session/event', sessionId: SID, event: durableUser(7, handle.requestId) })
    await flushSubmissionFrame()
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(retired).toHaveBeenCalledWith({ reason: 'observed', attachments: [] })
  })

  it('keeps an admitted echo until the queue publication drops its row', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse([])
    await session.open()
    const retired = vi.fn()
    const handle = session.beginSubmission({ mode: 'queue', text: '入队', images: [], onRetire: retired })
    session.handleMuxEnvelope('q1' as never, queueFrame([{ rpcId: handle.requestId }]))
    session.handleMuxEnvelope('e1' as never, { type: 'session/event', sessionId: SID, event: durableUser(5, handle.requestId) })
    // Admitted while the queue still carries it: hold until the publication removes the row.
    await flushSubmissionFrame()
    expect(session.getSnapshot().pendingSubmissions).toHaveLength(1)
    expect(retired).not.toHaveBeenCalled()
    session.handleMuxEnvelope('q2' as never, queueFrame([]))
    await flushSubmissionFrame()
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(retired).toHaveBeenCalledWith({ reason: 'observed', attachments: [] })
  })

  it.each(['queue', 'splice'] as const)('retires a steering echo after its accepted %s publication', async (publication) => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse([])
    await session.open()
    const retired = vi.fn()
    session.handleRunning(true)
    const handle = session.beginSubmission({ mode: 'steer', text: '插队', images: [], onRetire: retired })
    const message = createUserMessage({
      content: [{ type: 'text', text: '插队' }] as never,
      source: { kind: 'user', rpcId: handle.requestId } as never,
    })
    session.handleMuxEnvelope('q1' as never, publication === 'queue' ? {
      type: 'session/queue', sessionId: SID,
      items: [{ id: 'queue-steer' as never, rpcId: handle.requestId, placement: 'steering' as const, message }],
    } : {
      type: 'session/event', sessionId: SID,
      event: { seq: SessionSeq(1), time: 1_700_000_000_000, type: 'agent/inbox/spliced',
        data: { target: 'next-step', start: 0, removedCount: 0, inserted: [message] } } as SessionEvent,
    })
    await flushSubmissionFrame()
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(retired).toHaveBeenCalledWith({ reason: 'observed', attachments: [] })
    session.handleMuxEnvelope('q2' as never, queueFrame([]))
    session.handleMuxEnvelope('e1' as never, { type: 'session/event', sessionId: SID, event: durableUser(8, handle.requestId) })
    await flushSubmissionFrame()
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(retired).toHaveBeenCalledTimes(1)
  })

  it('keeps an echo whose queue row moves inside one splice', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse([])
    await session.open()
    const retired = vi.fn()
    const handle = session.beginSubmission({ mode: 'queue', text: '移位', images: [], onRetire: retired })
    session.handleMuxEnvelope('q1' as never, queueFrame([{ rpcId: handle.requestId }]))
    session.handleMuxEnvelope('e1' as never, { type: 'session/event', sessionId: SID, event: {
      seq: SessionSeq(4), time: 1_700_000_000_004,
      type: 'agent/inbox/spliced',
      data: {
        target: 'next-turn', start: 0, removedCount: 1,
        inserted: [createUserMessage({
          content: [{ type: 'text', text: '移位' }] as never,
          source: { kind: 'user', rpcId: handle.requestId } as never,
        })],
      },
    } as SessionEvent })
    session.handleMuxEnvelope('e2' as never, { type: 'session/event', sessionId: SID, event: ev.turnEnd(5, 1) })
    await flushSubmissionFrame()
    expect(session.getSnapshot().pendingSubmissions).toHaveLength(1)
    expect(retired).not.toHaveBeenCalled()
  })

  it('disposes an admitted echo as observed rather than failed', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse([])
    await session.open()
    const retired = vi.fn()
    const handle = session.beginSubmission({ mode: 'queue', text: '已收', images: [], onRetire: retired })
    session.handleMuxEnvelope('e1' as never, { type: 'session/event', sessionId: SID, event: durableUser(3, handle.requestId) })
    session.dispose()
    await flushSubmissionFrame()
    expect(retired).toHaveBeenCalledOnce()
    expect(retired).toHaveBeenCalledWith({ reason: 'observed', attachments: [] })
  })

  it('accepts queue-confirmed identities as observed when a follow baseline installs', async () => {
    const { api, session } = makeSession()
    const retired = vi.fn()
    const handle = session.beginSubmission({ mode: 'queue', text: '重连存活', images: [], onRetire: retired })
    api.onHistory = () => histResponse([], false, undefined, {
      asOfSeq: 9,
      values: {
        queuedInbox: [{
          id: 'q-baseline' as never,
          rpcId: handle.requestId,
          placement: 'queued' as const,
          message: createUserMessage({ content: [{ type: 'text', text: '重连存活' }] as never, source: { kind: 'user' } as never }),
        }],
      },
    })
    await session.open()
    await flushSubmissionFrame()
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(retired).toHaveBeenCalledOnce()
    expect(retired).toHaveBeenCalledWith({ reason: 'observed', attachments: [] })
  })

  it.each(['buffered', 'replayed'] as const)('retires a %s input receipt outside the installed history window', async (delivery) => {
    const { api, session } = makeSession()
    onTestFinished(() => { session.dispose() })
    const tail = await histResponse([durableUser(48, 'another-request')], true, undefined, {
      asOfSeq: 48, values: { queuedInbox: [] },
    })
    const history = deferred<typeof tail>()
    api.onHistory = () => history.promise
    const opening = session.open()
    const retired = vi.fn()
    const handle = session.beginSubmission({ mode: 'queue', text: '已接受的输入', images: [], onRetire: retired })
    await expect(session.prompt([{ type: 'text', text: '已接受的输入' }], 'queue', undefined, handle.requestId))
      .resolves.toMatchObject({ ok: true })
    const receipt = { type: 'session/event' as const, sessionId: SID, event: durableUser(9, handle.requestId) }
    if (delivery === 'buffered') session.handleMuxEnvelope('receipt-buffered' as never, receipt)
    history.resolve(tail)
    await opening
    if (delivery === 'replayed') session.handleMuxEnvelope('receipt-replayed' as never, receipt)
    session.handleMuxEnvelope('receipt-duplicate' as never, receipt)
    await flushSubmissionFrame()
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(retired).toHaveBeenCalledOnce()
    expect(retired).toHaveBeenCalledWith({ reason: 'observed', attachments: [] })
    expect(chatSeqs(session.getSnapshot())).toEqual([48])
  })

  it('retires a matching input receipt when an older history page supplies it', async () => {
    const { api, session } = makeSession()
    onTestFinished(() => { session.dispose() })
    const retired = vi.fn()
    const handle = session.beginSubmission({ mode: 'queue', text: '补读前已接受', images: [], onRetire: retired })
    api.onHistory = () => histResponse([durableUser(48, 'another-request')], true)
    await session.open()
    expect(retired).not.toHaveBeenCalled()
    api.onHistory = () => histResponse([durableUser(47, handle.requestId)])
    await session.loadOlder()
    await flushSubmissionFrame()
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(retired).toHaveBeenCalledOnce()
    expect(retired).toHaveBeenCalledWith({ reason: 'observed', attachments: [] })
    expect(chatSeqs(session.getSnapshot())).toEqual([47, 48])
  })

  it('repairs a fresh tail far ahead of the window as a partial history window', async () => {
    const { api, session } = makeSession()
    onTestFinished(() => { session.dispose() })
    api.onHistory = () => histResponse([], false)
    await session.open()
    expect(session.getSnapshot().hasMore).toBe(false)
    api.onHistory = () => histResponse([ev.turnStart(20, 1), ev.assistant(21, 1, '尾部')], true)
    await session.resync()
    expect(chatSeqs(session.getSnapshot())).toEqual([20, 21])
    expect(session.getSnapshot().hasMore).toBe(true)
  })

  it('walks older pages after a reconnect until a transcript receipt retires', async () => {
    const { api, session } = makeSession()
    onTestFinished(() => { session.dispose() })
    api.onHistory = () => histResponse([], false)
    await session.open()
    const retired = vi.fn()
    const handle = session.beginSubmission({ mode: 'queue', text: '断线前已接受', images: [], onRetire: retired })
    await expect(session.prompt([{ type: 'text', text: '断线前已接受' }], 'queue', undefined, handle.requestId))
      .resolves.toMatchObject({ ok: true })
    const tail = [ev.turnStart(20, 1), ev.assistant(21, 1, '尾部')]
    api.onHistory = payload => payload.beforeSeq === 20
      ? histResponse([durableUser(19, handle.requestId)], false)
      : histResponse(tail, true)
    await session.resync()
    await vi.waitFor(() => { expect(retired).toHaveBeenCalledOnce() })
    await flushSubmissionFrame()
    expect(retired).toHaveBeenCalledWith({ reason: 'observed', attachments: [] })
    expect(session.getSnapshot().pendingSubmissions).toEqual([])
    expect(chatSeqs(session.getSnapshot())).toEqual([19, 20, 21])
    expect(api.callsOf('session.history')).toMatchObject([{}, {}, { beforeSeq: 20 }])
  })

  it('walks older pages after first open when submission registration preceded the tail', async () => {
    const { api, session } = makeSession()
    onTestFinished(() => { session.dispose() })
    const retired = vi.fn()
    const handle = session.beginSubmission({ mode: 'queue', text: '打开前已接受', images: [], onRetire: retired })
    const tail = [ev.turnStart(20, 1), ev.assistant(21, 1, '尾部')]
    api.onHistory = payload => payload.beforeSeq === 20
      ? histResponse([durableUser(19, handle.requestId)], false)
      : histResponse(tail, true)
    await session.open()
    await vi.waitFor(() => { expect(retired).toHaveBeenCalledOnce() })
    expect(chatSeqs(session.getSnapshot())).toEqual([19, 20, 21])
    expect(api.callsOf('session.history')).toMatchObject([{}, { beforeSeq: 20 }])
  })

  it('discards a receipt recovery walk that reaches the log head without a match', async () => {
    const { api, session } = makeSession()
    onTestFinished(() => { session.dispose() })
    api.onHistory = () => histResponse([], false)
    await session.open()
    const retired = vi.fn()
    const handle = session.beginSubmission({ mode: 'queue', text: '仍待录取', images: [], onRetire: retired })
    await expect(session.prompt([{ type: 'text', text: '仍待录取' }], 'queue', undefined, handle.requestId))
      .resolves.toMatchObject({ ok: true })
    const tail = [ev.turnStart(20, 1), ev.assistant(21, 1, '尾部')]
    api.onHistory = payload => payload.beforeSeq === 20
      ? histResponse([ev.turnStart(19, 1)], false)
      : histResponse(tail, true)
    await session.resync()
    await vi.waitFor(() => {
      expect(api.callsOf('session.history')).toMatchObject([{}, {}, { beforeSeq: 20 }])
    })
    expect(retired).not.toHaveBeenCalled()
    expect(session.getSnapshot().pendingSubmissions).toHaveLength(1)
    expect(chatSeqs(session.getSnapshot())).toEqual([20, 21])
    expect(session.getSnapshot().hasMore).toBe(true)
  })
})

describe('pending interactions', () => {
  it('adds approval/question on requested and removes them on resolved', async () => {
    const { session } = makeSession()
    session.handleMuxEnvelope('ra' as never, { type: 'approval/requested', sessionId: SID, approvalId: 'ap1' as never, toolName: 'rm' })
    session.handleMuxEnvelope('rq' as never, { type: 'question/requested', sessionId: SID, questions: [] })
    expect(session.getSnapshot().pending.map(p => p.kind).sort()).toEqual(['approval', 'question'])
    session.handleMuxEnvelope('rx' as never, { type: 'approval/resolved', sessionId: SID, approvalId: 'ap1' as never, outcome: 'approved' as never })
    session.handleMuxEnvelope('ry' as never, { type: 'question/resolved', sessionId: SID, questionRpcId: 'rq' as never, outcome: 'answered' })
    expect(session.getSnapshot().pending).toEqual([])
  })

  it('mints waits whose respond() backfills the requested rpcId into the client-response envelope', async () => {
    const { api, session } = makeSession()
    session.handleMuxEnvelope('rq-answer' as never, { type: 'question/requested', sessionId: SID, questions: [] })
    const wait = pendingWaitOf(session)
    expect(wait).toMatchObject({ kind: 'question', key: 'q:rq-answer', sessionId: SID, payload: { questions: [] } })
    const receipt = await wait.respond({
      ok: true,
      value: { sessionId: SID, answer: { answers: [{ id: 'mode', selected: ['Fast'] }] } },
    })
    expect(receipt).toEqual({ accepted: true })
    expect(api.callsOf('respond')).toEqual([{
      type: 'client-response', rpcId: 'rq-answer',
      result: {
        ok: true,
        value: { sessionId: SID, answer: { answers: [{ id: 'mode', selected: ['Fast'] }] } },
      },
    }])
  })

  it('settles the wait on the authoritative resolved frame: respond() then throws synchronously', async () => {
    const { api, session } = makeSession()
    session.handleMuxEnvelope('rq1' as never, { type: 'question/requested', sessionId: SID, questions: [] })
    const wait = pendingWaitOf(session)
    session.handleMuxEnvelope('ry' as never, { type: 'question/resolved', sessionId: SID, questionRpcId: 'rq1' as never, outcome: 'answered' })
    expect(session.getSnapshot().pending).toEqual([])
    expect(() => wait.respond({ ok: false, error: { code: 'internal', message: 'x', details: {} } }))
      .toThrow('already settled')
    expect(api.callsOf('respond')).toEqual([])
  })
})

describe('remaining branches', () => {
  it('prompt transport throw folds to internal promptError', async () => {
    const { api, session } = makeSession()
    api.onPrompt = () => Promise.reject(new Error('prompt wire down'))
    const result = await session.prompt([{ type: 'text', text: 'x' }], 'queue')
    expect(result.ok).toBe(false)
    expect(session.getSnapshot().promptError).toMatchObject({ op: 'send', error: { code: 'internal', message: 'prompt wire down' } })
  })

  it('cancel business error also lands op=stop promptError', async () => {
    const { api, session } = makeSession()
    api.onCancel = () => Promise.resolve(err({ code: 'agent-busy', message: 'nope', details: { reason: 'r' } }))
    await session.cancel()
    expect(session.getSnapshot().promptError).toMatchObject({ op: 'stop', error: { code: 'agent-busy' } })
  })

  it('loadOlder guards: not-open/no-hasMore no-op, err result kept window, empty page updates hasMore, throw fail-soft', async () => {
    const { api, session } = makeSession()
    await session.loadOlder() // cold: no-op, zero calls
    expect(api.calls).toEqual([])
    api.onHistory = () => histResponse(plainTurn(6, 1, 'x', 'y'), true)
    await session.open()
    // err result: window unchanged
    api.onHistory = () => Promise.resolve(err({ code: 'internal', message: 'x', details: {} }))
    await session.loadOlder()
    expect(session.getSnapshot().nodes).toHaveLength(2)
    expect(session.getSnapshot().hasMore).toBe(true)
    // empty page: hasMore adopts the response
    api.onHistory = () => histResponse([], false)
    await session.loadOlder()
    expect(session.getSnapshot().hasMore).toBe(false)
    // hasMore false now: further loadOlder is a guard no-op
    const calls = api.calls.length
    await session.loadOlder()
    expect(api.calls.length).toBe(calls)
    // throw path: fail-soft with console.error (a fresh window that still has an older prefix)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const paged = makeSession()
      paged.api.onHistory = () => histResponse(plainTurn(6, 1, 'x', 'y'), true)
      await paged.session.open()
      paged.api.onHistory = () => Promise.reject(new Error('page wire down'))
      await paged.session.loadOlder()
      expect(errorSpy).toHaveBeenCalled()
      expect(paged.session.getSnapshot().loadingOlder).toBe(false)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('subscribe delivers snapshot-change notifications and unsubscribes', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, 'a', 'b'))
    let notified = 0
    const unsubscribe = session.subscribe(() => { notified++ })
    await session.open()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(notified).toBeGreaterThan(0)
    const seen = notified
    unsubscribe()
    session.handleRunning(true) // any snapshot mutation; the listener must stay silent
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(notified).toBe(seen)
  })

  it('subscribed baseline past the window tail triggers the second stitch pull in doOpen', async () => {
    const { api, session } = makeSession()
    const full = [...plainTurn(0, 0, 'a', 'b'), ...plainTurn(6, 1, 'c', 'd')]
    let call = 0
    api.onHistory = () => {
      call++
      return histResponse(call === 1 ? plainTurn(0, 0, 'a', 'b') : full)
    }
    // Baseline arrives before open: lastSeq 11 > first page tail 5 → doOpen repulls once.
    session.handleMuxEnvelope('rs' as never, { type: 'session/subscribed', sessionId: SID, lastSeq: 11 })
    await session.open()
    expect(call).toBe(2)
    expect(session.getSnapshot().nodes.map(n => n.seq)).toEqual([1, 3, 7, 9])
  })

  it('uses a prepared empty tail on first connection, repairs a later watermark, and rechecks history after a real disconnect', async () => {
    const { api, session } = makeSession()
    const read = vi.fn(() => histResponse(plainTurn(0, 0, 'first', 'reply')))
    api.onHistory = read
    await session.open(await histResponse([]))
    await session.resync(true)
    session.handleMuxEnvelope('initial' as never, { type: 'session/subscribed', sessionId: SID, lastSeq: -1 })
    expect(read).not.toHaveBeenCalled()
    session.handleMuxEnvelope('newer' as never, { type: 'session/subscribed', sessionId: SID, lastSeq: 5 })
    await vi.waitFor(() => { expect(read).toHaveBeenCalledTimes(1) })
    await vi.waitFor(() => { expect(session.getSnapshot().nodes).toHaveLength(2) })
    await session.resync(false)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it.each([5, 11])('merges one prepared tail only when the resumed watermark %s is missing', async (watermark) => {
    const initial = plainTurn(0, 0, 'first', 'reply')
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(initial)
    await session.open()
    session.enterStage()
    const carrier = new AbortController()
    const read = vi.fn(() => histResponse([...initial, ...plainTurn(6, 1, 'missed', 'recovered')]))
    expect(session.beginMuxRecovery(4, carrier.signal, read)).toBe(false)
    expect(session.beginMuxRecovery(watermark, carrier.signal, read)).toBe(true)
    session.handleMuxEnvelope('resumed' as never, { type: 'session/subscribed', sessionId: SID, lastSeq: watermark })
    await session.resync()
    expect(read).toHaveBeenCalledTimes(watermark === 11 ? 1 : 0)
    if (watermark === 11) expect(read).toHaveBeenCalledWith({ sessionId: SID, maxMessages: 50, detail: 'conversation' }, expect.any(AbortSignal))
    expect(api.callsOf('session.history')).toHaveLength(1)
    expect(session.getSnapshot().nodes.map(node => node.seq)).toEqual(watermark === 11 ? [1, 3, 7, 9] : [1, 3])
    carrier.abort()
    expect(session.followsResumedMux(carrier.signal)).toBe(false)
  })

  it('discards a prepared reply from a superseded Mux', async () => {
    const initial = plainTurn(0, 0, 'first', 'reply')
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(initial)
    await session.open()
    session.enterStage()
    const carrier = new AbortController()
    const held = deferred<Awaited<ReturnType<typeof api.sessions.history>>>()
    expect(session.beginMuxRecovery(11, carrier.signal, () => held.promise)).toBe(true)
    session.handleMuxEnvelope('old' as never, { type: 'session/subscribed', sessionId: SID, lastSeq: 11 })
    const resync = session.resync()
    carrier.abort()
    held.resolve(await histResponse([...initial, ...plainTurn(6, 1, 'aborted', 'not present')]))
    await resync
    expect(session.getSnapshot().nodes.map(node => node.seq)).toEqual([1, 3])
  })

  it('a failed second stitch pull keeps the first window and still opens', async () => {
    const { api, session } = makeSession()
    let call = 0
    api.onHistory = () => {
      call++
      return call === 1
        ? histResponse(plainTurn(0, 0, 'a', 'b'))
        : Promise.resolve(err({ code: 'internal', message: 'stitch pull down', details: {} }))
    }
    session.handleMuxEnvelope('rs' as never, { type: 'session/subscribed', sessionId: SID, lastSeq: 11 })
    await session.open()
    expect(call).toBe(2)
    const snapshot = session.getSnapshot()
    expect(snapshot.openState).toBe('open') // stitch-pull failure is not an open failure
    expect(snapshot.nodes.map(n => n.seq)).toEqual([1, 3]) // first window kept
  })

  it('approval frame with callId/reason keeps the optional fields; duplicate resolved is a no-op', () => {
    const { session } = makeSession()
    session.handleMuxEnvelope('ra' as never, {
      type: 'approval/requested', sessionId: SID, approvalId: 'ap2' as never, toolName: 'rm', callId: 'c1' as never, reason: '危险',
    })
    expect(session.getSnapshot().pending[0]).toMatchObject({ kind: 'approval', payload: { callId: 'c1', reason: '危险' } })
    session.handleMuxEnvelope('rx' as never, { type: 'approval/resolved', sessionId: SID, approvalId: 'ap2' as never, outcome: 'approved' as never })
    session.handleMuxEnvelope('rx2' as never, { type: 'approval/resolved', sessionId: SID, approvalId: 'ap2' as never, outcome: 'approved' as never })
    session.handleMuxEnvelope('ry2' as never, { type: 'question/resolved', sessionId: SID, questionRpcId: 'never-was' as never, outcome: 'cancelled' })
    expect(session.getSnapshot().pending).toEqual([])
  })

  it('ignores unknown mux frame types and repeated running flips (documented defaults)', () => {
    const { session } = makeSession()
    const before = session.getSnapshot()
    session.handleMuxEnvelope('rz' as never, { type: 'future/frame' } as never)
    session.handleRunning(false) // already false: dedup branch
    expect(session.getSnapshot()).toBe(before)
    session.handleRemoved()
    expect(session.getSnapshot().removed).toBe(true)
  })

  it('drops live events while cold/error (no window upkeep)', async () => {
    const { api, session } = makeSession()
    session.handleMuxEnvelope('r' as never, { type: 'session/event', sessionId: SID, event: ev.user(0, '冷态帧') })
    expect(session.getSnapshot().nodes).toEqual([])
    api.onHistory = () => Promise.resolve(err({ code: 'internal', message: 'x', details: {} }))
    await session.open()
    session.handleMuxEnvelope('r' as never, { type: 'session/event', sessionId: SID, event: ev.user(0, '错态帧') })
    expect(session.getSnapshot().nodes).toEqual([])
  })

  it('repairGap failure logs and clears stitching; concurrent gaps coalesce into one repair', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, 'a', 'b'))
    await session.open()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    let repairs = 0
    api.onHistory = () => {
      repairs++
      return gate.promise
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      session.handleMuxEnvelope('r1' as never, { type: 'session/event', sessionId: SID, event: ev.user(9, '洞一') })
      session.handleMuxEnvelope('r2' as never, { type: 'session/event', sessionId: SID, event: ev.user(10, '洞二') }) // stitching: detours, no second repair
      expect(repairs).toBe(1)
      gate.reject(new Error('repair wire down'))
      await vi.waitFor(() => { expect(errorSpy).toHaveBeenCalled() })
      // Window unchanged; a later successful repull still lands the buffered frames.
      expect(session.getSnapshot().nodes).toHaveLength(2)
    } finally {
      session.dispose()
      errorSpy.mockRestore()
    }
  })

  it('retries failed gap repair with exponential backoff and stitches buffered messages once history recovers', async () => {
    vi.useFakeTimers()
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, 'a', 'b'))
    await session.open()
    let attempts = 0
    api.onHistory = () => {
      attempts += 1
      if (attempts <= 2) return Promise.reject(new Error(`transient failure ${String(attempts)}`))
      return histResponse([...plainTurn(0, 0, 'a', 'b'), ...plainTurn(6, 1, 'recovered', 'reply')])
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      session.handleMuxEnvelope('r1' as never, { type: 'session/event', sessionId: SID, event: ev.user(12, 'live-after-gap') })
      await vi.advanceTimersByTimeAsync(0)
      expect(attempts).toBe(1)
      // Backoff 1: 500ms
      await vi.advanceTimersByTimeAsync(499)
      expect(attempts).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(attempts).toBe(2)
      // Backoff 2: 1000ms -> succeeds and stitches buffered live event seq 12
      await vi.advanceTimersByTimeAsync(999)
      expect(attempts).toBe(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(attempts).toBe(3)
      expect(session.getSnapshot().nodes.map(node => node.seq)).toEqual([1, 3, 7, 9, 12])
    } finally {
      session.dispose()
      errorSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('caps gap-repair retries on persistent failure, retries behind-subscribed empty windows, and skips retry when no gap exists', async () => {
    vi.useFakeTimers()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      // 1. Empty prepared window + subscribedLastSeq ahead -> retries up to MAX_REPAIR_RETRIES (5) then stops.
      const { api, session } = makeSession()
      await session.open(await histResponse([]))
      let attempts = 0
      api.onHistory = () => {
        attempts += 1
        return Promise.reject(new Error('persistent failure'))
      }
      session.handleMuxEnvelope('sub' as never, { type: 'session/subscribed', sessionId: SID, lastSeq: 4 })
      await vi.advanceTimersByTimeAsync(0)
      expect(attempts).toBe(1)
      for (const delay of [500, 1000, 2000, 4000, 8000]) {
        await vi.advanceTimersByTimeAsync(delay)
      }
      expect(attempts).toBe(6) // initial + 5 retries
      await vi.advanceTimersByTimeAsync(30_000)
      expect(attempts).toBe(6)
      session.dispose()

      // 2. Pending retry timer is cancelled cleanly on dispose without firing after teardown.
      const { api: api2, session: session2 } = makeSession()
      api2.onHistory = () => histResponse(plainTurn(0, 0, 'a', 'b'))
      await session2.open()
      let attempts2 = 0
      api2.onHistory = () => {
        attempts2 += 1
        return Promise.reject(new Error('fail once'))
      }
      session2.handleMuxEnvelope('r1' as never, { type: 'session/event', sessionId: SID, event: ev.user(9, 'buffered') })
      await vi.advanceTimersByTimeAsync(0)
      expect(attempts2).toBe(1)
      session2.dispose()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(attempts2).toBe(1)

      // 3. Failed repair with no uncovered gap (resync on open window without liveBuffer or subscribedLastSeq) does not retry.
      const { api: api3, session: session3 } = makeSession()
      api3.onHistory = () => histResponse(plainTurn(0, 0, 'a', 'b'))
      await session3.open()
      let attempts3 = 0
      api3.onHistory = () => {
        attempts3 += 1
        return Promise.reject(new Error('resync failed'))
      }
      await session3.resync()
      expect(attempts3).toBe(1)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(attempts3).toBe(1)
      session3.dispose()
    } finally {
      errorSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('a gap repair in flight at dispose settles quietly instead of logging teardown noise', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, 'a', 'b'))
    await session.open()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => gate.promise
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      session.handleMuxEnvelope('r1' as never, { type: 'session/event', sessionId: SID, event: ev.user(9, '洞一') })
      session.dispose()
      // The real transport rejects the read with the abort reason once dispose
      // tears down; the fake settles the parked call with that same reason.
      gate.reject(api.lastHistorySignal?.reason ?? new Error('session disposed'))
      // The rejection propagates through the repair loop entirely in
      // microtasks; a macrotask boundary drains it before the assertion.
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('doOpen transport throw of a stale generation is swallowed (generation guard in catch)', async () => {
    const { api, session } = makeSession()
    const stale = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => stale.promise
    const opening = session.open()
    api.onHistory = () => histResponse(plainTurn(0, 0, 'a', 'b'))
    const resynced = session.resync()
    stale.reject(new Error('stale wire'))
    await Promise.all([opening, resynced])
    expect(session.getSnapshot().openState).toBe('open') // stale catch did not write error
  })

  it('drops a stale doOpen whose history resolved successfully after resync superseded it', async () => {
    const { api, session } = makeSession()
    const stale = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => stale.promise
    const opening = session.open()
    api.onHistory = () => histResponse(plainTurn(6, 1, '新', '代'))
    const resynced = session.resync()
    stale.resolve(ok({
      events: entries(plainTurn(0, 0, '旧', '代')) as never[],
      hasMore: false,
      modelSelection: { provider: 'deepseek-official', model: 'stale' },
    })) // success, but its generation is gone
    await Promise.all([opening, resynced])
    expect(session.getSnapshot().nodes.map(n => n.seq)).toEqual([7, 9]) // only the fresh generation's window
  })

  it('drops a stale stitch pull (second doOpen fetch) superseded mid-flight by resync', async () => {
    const { api, session } = makeSession()
    const secondPull = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    let call = 0
    api.onHistory = () => {
      call++
      if (call === 1) return histResponse(plainTurn(0, 0, 'a', 'b')) // first page: tail 5
      if (call === 2) return secondPull.promise // gap-stitch pull: held
      return histResponse(plainTurn(6, 1, 'c', 'd'))
    }
    session.handleMuxEnvelope('rs' as never, { type: 'session/subscribed', sessionId: SID, lastSeq: 11 })
    const opening = session.open() // triggers the second pull, which parks
    await vi.waitFor(() => { expect(call).toBe(2) })
    const resynced = session.resync()
    secondPull.resolve(ok({
      events: entries([...plainTurn(0, 0, 'a', 'b'), ...plainTurn(6, 1, 'c', 'd')]) as never[],
      hasMore: false,
      modelSelection: { provider: 'deepseek-official', model: 'stale' },
    }))
    await Promise.all([opening, resynced])
    expect(session.getSnapshot().openState).toBe('open')
  })

  it('a resync during an in-flight gap repair coalesces into one more tail read and keeps the window', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, 'a', 'b'))
    await session.open()
    const repairPull = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => repairPull.promise
    session.handleMuxEnvelope('r' as never, { type: 'session/event', sessionId: SID, event: ev.user(9, '洞') }) // starts repairGap
    api.onHistory = () => histResponse(plainTurn(6, 1, 'c', 'd'))
    const resynced = session.resync() // open window: no second competing read, the running repair loops once more
    repairPull.resolve(ok({
      events: entries(plainTurn(0, 0, '旧', '页')) as never[],
      hasMore: false,
      modelSelection: { provider: 'deepseek-official', model: 'stale' },
    })) // first read predates the reconnect: nothing new lands
    await resynced
    expect(api.callsOf('session.history')).toHaveLength(3) // open + repair + coalesced catch-up
    expect(session.getSnapshot().nodes.map(n => n.seq)).toEqual([1, 3, 7, 9]) // resident rows kept, missed turn appended
  })

  it('a gap repair whose tail no longer touches the window replaces it instead of bridging', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, 'a', 'b'))
    await session.open()
    // The stream was down for longer than one page: the tail read starts at seq 60, past tail 5.
    api.onHistory = () => histResponse(plainTurn(60, 9, '很久以后的问题', '很久以后的回答'), true)
    session.handleMuxEnvelope('late' as never, { type: 'session/event', sessionId: SID, event: ev.user(66, '再之后') })
    await vi.waitFor(() => { expect(api.callsOf('session.history')).toHaveLength(2) })
    await vi.waitFor(() => { expect(session.getSnapshot().nodes.map(n => n.seq)).toEqual([61, 63, 66]) })
    expect(session.getSnapshot().hasMore).toBe(true)
  })

  async function stagedExpandedHistory() {
    const { api, session } = makeSession()
    const older = plainTurn(0, 0, 'older question', 'older answer')
    const initial = plainTurn(6, 1, 'recent question', 'recent answer')
    api.onHistory = ({ beforeSeq }) => beforeSeq === undefined ? histResponse(initial, true) : histResponse(older)
    onTestFinished(() => { session.dispose() })
    session.enterStage()
    await session.open()
    await session.loadOlder()
    expect(session.getSnapshot().hasMore).toBe(false)
    return { api, session, loaded: [...older, ...initial] }
  }

  it('preserves manually loaded history over a disjoint Mux tail with a contiguous backward bridge', async () => {
    const { api, session, loaded } = await stagedExpandedHistory()
    const mid = plainTurn(13, 2, 'missed question', 'missed answer')
    const tail = plainTurn(19, 3, 'new question', 'new answer')
    const bridgeStarted = deferred<undefined>()
    const lastPage = deferred<Awaited<ReturnType<typeof histResponse>>>()
    const read = vi.fn<Parameters<Session['beginMuxRecovery']>[2]>(({ beforeSeq }) => {
      if (beforeSeq === undefined) return histResponse(tail, true)
      if (beforeSeq === 19) return histResponse(mid, true)
      expect(beforeSeq).toBe(13)
      bridgeStarted.resolve(undefined)
      return lastPage.promise
    })
    const carrier = new AbortController()
    expect(session.beginMuxRecovery(24, carrier.signal, read)).toBe(true)
    session.handleMuxEnvelope('baseline' as never, { type: 'session/subscribed', sessionId: SID, lastSeq: 24 })
    const repaired = session.resync()
    try {
      await Promise.race([
        bridgeStarted.promise,
        repaired.then(() => { throw new Error('Repair settled before reading the older bridge page') }),
      ])
      expect(chatSeqs(session.getSnapshot())).toEqual(loaded.map(event => event.seq))
    } finally {
      lastPage.resolve(await histResponse([], true, [{ startSeq: 12, endSeq: 12 }]))
      await repaired
    }
    expect(read.mock.calls.map(([request]) => request.beforeSeq)).toEqual([undefined, 19, 13])
    expect(api.callsOf('session.history')).toHaveLength(2)
    expect(chatSeqs(session.getSnapshot())).toEqual([...loaded, ...mid, ...tail].map(event => event.seq))
    expect(session.getSnapshot().hasMore).toBe(false)
  })

  it('uses the recovered tail when a predecessor leaves a gap before the tail', async () => {
    const { api, session } = await stagedExpandedHistory()
    const tail = plainTurn(19, 3, 'new question', 'new answer')
    api.onHistory = ({ beforeSeq }) => beforeSeq === undefined ? histResponse(tail, true)
      : histResponse(plainTurn(12, 2, 'incomplete page', 'missing tail'), true)

    await session.resync()

    expect(api.callsOf('session.history').slice(2)).toMatchObject([{ sessionId: SID }, { beforeSeq: 19 }])
    expect(chatSeqs(session.getSnapshot())).toEqual(tail.map(event => event.seq))
    expect(session.getSnapshot().hasMore).toBe(true)
  })

  it('uses the recovered tail when the bridge cannot reach the loaded window within three pages', async () => {
    const { api, session } = await stagedExpandedHistory()
    const tail = plainTurn(36, 6, 'new question', 'new answer')
    api.onHistory = ({ beforeSeq }) => {
      if (beforeSeq === undefined) return histResponse(tail, true)
      return histResponse(plainTurn(beforeSeq - 6, beforeSeq / 6 - 1, 'missed question', 'missed answer'), true)
    }

    await session.resync()

    expect(api.callsOf('session.history').slice(2)).toMatchObject([
      { sessionId: SID }, { beforeSeq: 36 }, { beforeSeq: 30 }, { beforeSeq: 24 },
    ])
    expect(chatSeqs(session.getSnapshot())).toEqual(tail.map(event => event.seq))
    expect(session.getSnapshot().hasMore).toBe(true)
  })

  it.each([
    { bytes: 181389, pages: 3, cached: 3 },
    { bytes: 256 * 1024, pages: 2, cached: 2 },
    { bytes: 800 * 1024, pages: 1, cached: 0 },
  ])('reuses a disjoint live bridge within the expansion and warm budgets ($bytes bytes)', async ({ bytes, pages, cached }) => {
    const { api, session } = await stagedExpandedHistory()
    session.handleRunning(true)
    api.onHistory = ({ beforeSeq }) => measuredToolPage((beforeSeq ?? 101) - 1, bytes)
    await session.resync()
    await vi.waitFor(() => { expect(session.getSnapshot().historyWindowMode).toBe('tail') })
    expect(api.callsOf('session.history').slice(2)).toMatchObject([
      { sessionId: SID }, { beforeSeq: 100 }, { beforeSeq: 99 }, { beforeSeq: 98 },
    ])
    expect(chatSeqs(session.getSnapshot())).toEqual(Array.from({ length: pages + 1 }, (_, index) => 100 - pages + index))
    const warm = session.captureWarmTail()
    expect(warm?.liveHistory).toMatchObject({ pages, bytes: pages * bytes })
    expect(warm?.liveHistory?.initialBase).toBe(cached === 0 ? undefined : 100)
    expect(warm?.entries.map(row => row.event.seq)).toEqual(Array.from({ length: cached + 1 }, (_, index) => 100 - cached + index))
  })

  it('uses the first nonempty reconnect tail as the cache boundary of an empty window', async () => {
    const { api, session } = makeSession()
    onTestFinished(() => { session.dispose() })
    session.enterStage()
    await session.open()
    session.handleRunning(true)
    api.onHistory = ({ beforeSeq }) => measuredToolPage((beforeSeq ?? 101) - 1, 800 * 1024)
    await session.resync()
    await vi.waitFor(() => { expect(session.getSnapshot().historyWindowMode).toBe('tail') })
    await session.loadOlder()
    expect(chatSeqs(session.getSnapshot())).toEqual([98, 99, 100])
    expect(session.captureWarmTail()?.entries.map(row => row.event.seq)).toEqual([100])
  })

  it.each(['denied', 'transient'] as const)('handles a %s read after a verified live bridge page', async (failure) => {
    const { api, session } = await stagedExpandedHistory()
    session.handleRunning(true)
    api.onHistory = async ({ beforeSeq }) => {
      if (beforeSeq !== 99) return measuredToolPage((beforeSeq ?? 101) - 1, 1000)
      return failure === 'denied'
        ? err({ code: 'session-not-found', message: 'gone', details: { sessionId: SID } })
        : err({ code: 'internal', message: 'unavailable', details: {} })
    }
    await session.resync()
    if (failure === 'denied') {
      expect(session.getSnapshot()).toMatchObject({ openState: 'error', hasMore: false })
      expect(session.captureWarmTail()).toBeUndefined()
      expect(chatSeqs(session.getSnapshot())).toEqual([])
      return
    }
    expect(session.getSnapshot()).toMatchObject({ historyStartSeq: 99, historyLoadFailed: true })
    expect(api.callsOf('session.history').slice(2)).toMatchObject([{ sessionId: SID }, { beforeSeq: 100 }, { beforeSeq: 99 }])
    api.onHistory = ({ beforeSeq }) => measuredToolPage((beforeSeq ?? 101) - 1, 1000)
    await session.loadOlder()
    expect(chatSeqs(session.getSnapshot())).toEqual([98, 99, 100])
  })

  it.each(['responds', 'rejects'] as const)('keeps the loaded window when a superseded Mux bridge %s', async (outcome) => {
    const { session, loaded } = await stagedExpandedHistory()
    const tail = plainTurn(18, 3, 'new question', 'new answer')
    const bridgeStarted = deferred<AbortSignal | undefined>()
    const bridge = deferred<Awaited<ReturnType<typeof histResponse>>>()
    void bridge.promise.catch(() => undefined)
    const read: Parameters<Session['beginMuxRecovery']>[2] = ({ beforeSeq }, signal) => {
      if (beforeSeq === undefined) return histResponse(tail, true)
      bridgeStarted.resolve(signal)
      return bridge.promise
    }
    const carrier = new AbortController()
    const withdrawn = new DOMException('Mux generation ended', 'AbortError')
    expect(session.beginMuxRecovery(23, carrier.signal, read)).toBe(true)
    session.handleMuxEnvelope('baseline' as never, { type: 'session/subscribed', sessionId: SID, lastSeq: 23 })
    const repaired = session.resync()
    try {
      const signal = await Promise.race([
        bridgeStarted.promise,
        repaired.then(() => { throw new Error('Repair settled before reading the bridge page') }),
      ])
      carrier.abort(withdrawn)
      expect(signal?.aborted).toBe(true)
    } finally {
      carrier.abort(withdrawn)
      if (outcome === 'responds') bridge.resolve(await histResponse(plainTurn(12, 2, 'missed question', 'missed answer'), true))
      else bridge.reject(withdrawn)
      await repaired
    }
    expect(chatSeqs(session.getSnapshot())).toEqual(loaded.map(event => event.seq))
    expect(session.getSnapshot().hasMore).toBe(false)
  })

  it('a tail read that also covers an older prefix merges the whole page and keeps node identity for the rest', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(6, 1, '中', '间'), true)
    await session.open()
    // The window is shorter than a page: the repaired tail reaches below its base and past its tail.
    api.onHistory = () => histResponse([...plainTurn(0, 0, '更', '早'), ...plainTurn(6, 1, '中', '间'),
      ...plainTurn(12, 2, '缺', '口'), ev.turnStart(18, 3)], false)
    session.handleMuxEnvelope('gap' as never, { type: 'session/event', sessionId: SID, event: ev.user(19, '再之后') })
    await vi.waitFor(() => { expect(session.getSnapshot().nodes.map(n => n.seq)).toEqual([1, 3, 7, 9, 13, 15, 19]) })
    expect(session.getSnapshot().hasMore).toBe(false)
  })

  it('an append-only tail read that reaches the log head clears hasMore', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, 'a', 'b'), true) // the Host claimed an older prefix
    await session.open()
    api.onHistory = () => histResponse([...plainTurn(0, 0, 'a', 'b'), ...plainTurn(6, 1, 'c', 'd'), ev.turnStart(12, 2)], false)
    session.handleMuxEnvelope('gap' as never, { type: 'session/event', sessionId: SID, event: ev.user(13, '后') })
    await vi.waitFor(() => { expect(session.getSnapshot().nodes.map(n => n.seq)).toEqual([1, 3, 7, 9, 13]) })
    expect(session.getSnapshot().hasMore).toBe(false)
  })

  it('a subscribed baseline past an idle open window repulls the tail once', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, 'a', 'b'))
    await session.open()
    api.onHistory = () => histResponse([...plainTurn(0, 0, 'a', 'b'), ...plainTurn(6, 1, 'c', 'd')])
    session.handleMuxEnvelope('rs' as never, { type: 'session/subscribed', sessionId: SID, lastSeq: 11 })
    await vi.waitFor(() => { expect(session.getSnapshot().nodes.map(n => n.seq)).toEqual([1, 3, 7, 9]) })
    // A baseline at the tail is not a gap.
    session.handleMuxEnvelope('rs2' as never, { type: 'session/subscribed', sessionId: SID, lastSeq: 11 })
    await Promise.resolve()
    expect(api.callsOf('session.history')).toHaveLength(2)
  })

  it('successful cancel leaves no promptError', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, 'a', 'b'))
    await session.open()
    const result = await session.cancel()
    expect(result.ok).toBe(true)
    expect(session.getSnapshot().promptError).toBeNull()
  })

  it('dispose is idempotent on resident instances', () => {
    const { session } = makeSession()
    expect(() => { session.dispose() }).not.toThrow()
  })

  it('dispose aborts an in-flight initial history read', async () => {
    const { api, session } = makeSession()
    const gate = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => gate.promise
    const opening = session.open()
    await vi.waitFor(() => { expect(api.lastHistorySignal?.aborted).toBe(false) })
    session.dispose()
    expect(api.lastHistorySignal?.aborted).toBe(true)
    gate.resolve(ok({ events: [], hasMore: false }))
    await opening
  })

  it('carries history-entry and mux-frame views into the business-neutral Event input', async () => {
    const { api, session } = makeSession()
    const callView = { for: 'call', view: { card: 'generic', title: '历史卡' } }
    api.onHistory = () => Promise.resolve(ok({
      events: [
        ...entries(plainTurn(0, 0, 'a', 'b')),
        { event: ev.toolCall(6, 1, 'h1', 'bash', '{}'), view: callView },
        { event: ev.toolResult(7, 1, 'h1', 'done'), view: { for: 'result', view: { card: 'generic', title: '历史果' } } },
      ] as never[],
      hasMore: false,
      modelSelection: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }))
    await session.open()
    expect(chatEvents(session.getSnapshot()).slice(-2).map(item => item.view)).toEqual([
      callView,
      { for: 'result', view: { card: 'generic', title: '历史果' } },
    ])
    session.handleMuxEnvelope('rv1' as never, {
      type: 'session/event', sessionId: SID, event: ev.toolCall(8, 2, 'l1', 'write', '{}'),
      view: { for: 'call', view: { card: 'generic', title: '直播卡' } },
    } as never)
    expect(chatEvents(session.getSnapshot()).at(-1)?.view).toEqual({
      for: 'call', view: { card: 'generic', title: '直播卡' },
    })
    session.handleMuxEnvelope('rv2' as never, {
      type: 'session/event', sessionId: SID, event: ev.toolResult(9, 2, 'l1', 'ok'),
      view: { for: 'result', view: { card: 'generic', title: '直播果' } },
    } as never)
    expect(chatEvents(session.getSnapshot()).at(-1)?.view).toEqual({
      for: 'result', view: { card: 'generic', title: '直播果' },
    })
  })
})

describe('resync', () => {
  it.each([true, false])('preserves the Host execution restriction when replacing a disjoint tail (restricted=%s)', async (restricted) => {
    const { api, session } = makeSession()
    const history = (seq: number) => ok({
      events: entries(plainTurn(seq, 1, 'question', 'answer')) as never[],
      hasMore: true,
      ...(restricted ? { executionRestriction: 'recovery-read-only' as const } : {}),
    })
    api.onHistory = () => Promise.resolve(history(0))
    await session.open()
    api.onHistory = () => Promise.resolve(history(20))
    await session.resync()
    const tail = session.captureWarmTail()
    expect(tail?.entries[0]?.event.seq).toBe(20)
    expect(tail?.executionRestriction).toBe(restricted ? 'recovery-read-only' : undefined)
    session.dispose()
  })

  it('uses the pending history read when it covers the new mux watermark', async () => {
    const original = plainTurn(0, 0, 'first question', 'first answer')
    const nextTurn = plainTurn(6, 1, 'missed question', 'missed answer')
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(original)
    await session.open()
    const readStarted = deferred<undefined>()
    const history = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => {
      readStarted.resolve(undefined)
      return history.promise
    }
    const reconnect = session.resync()
    await readStarted.promise
    session.handleMuxEnvelope('new-stream' as never, { type: 'session/subscribed', sessionId: SID, lastSeq: 11 })
    history.resolve(await histResponse([...original, ...nextTurn]))
    await reconnect
    expect(api.callsOf('session.history')).toHaveLength(2)
    expect(session.getSnapshot().nodes.map(node => node.seq)).toEqual([1, 3, 7, 9])
  })

  it('publishes a contiguous completed reply while the reconnect history read is still pending', async () => {
    const original = plainTurn(0, 0, 'first question', 'first answer')
    const nextTurn = plainTurn(6, 1, 'second question', 'completed reply')
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(original)
    await session.open()
    const readStarted = deferred<undefined>()
    const history = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => {
      readStarted.resolve(undefined)
      return history.promise
    }
    const reconnect = session.resync()
    try {
      await readStarted.promise
      for (const event of nextTurn) session.handleMuxEnvelope('live' as never, { type: 'session/event', sessionId: SID, event })
      expect(session.getSnapshot().nodes.map(node => node.seq)).toEqual([1, 3, 7, 9])
    } finally {
      history.resolve(await histResponse([...original, ...nextTurn]))
      await reconnect
    }
    expect(session.getSnapshot().nodes.map(node => node.seq)).toEqual([1, 3, 7, 9])
  })

  it('rebuilds the window and clears pending; cold instances no-op', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, 'a', 'b'))
    await session.open()
    session.handleMuxEnvelope('ra' as never, { type: 'approval/requested', sessionId: SID, approvalId: 'ap1' as never, toolName: 'rm' })
    api.onHistory = () => histResponse([...plainTurn(0, 0, 'a', 'b'), ...plainTurn(6, 1, 'c', 'd')])
    await session.resync()
    const snapshot = session.getSnapshot()
    expect(snapshot.openState).toBe('open')
    expect(snapshot.pending).toEqual([]) // baseline replay re-sends still-pending frames
    expect(snapshot.nodes).toHaveLength(4)

    const cold = makeSession()
    await cold.session.resync()
    expect(cold.api.calls).toEqual([]) // never opened: no traffic
  })

  it('re-mints a replayed requested frame as a fresh wait with the same key (old reference superseded)', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, 'a', 'b'))
    await session.open()
    session.handleMuxEnvelope('rq-replay' as never, { type: 'question/requested', sessionId: SID, questions: [] })
    const before = pendingWaitOf(session)
    await session.resync()
    session.handleMuxEnvelope('rq-replay' as never, { type: 'question/requested', sessionId: SID, questions: [] })
    const after = pendingWaitOf(session)
    expect(after).not.toBe(before)
    expect(after.key).toBe(before.key)
    // Superseded ≠ settled: an in-flight respond on the stale reference still reaches the host.
    await before.respond({ ok: false, error: { code: 'internal', message: 'x', details: {} } })
    expect(api.callsOf('respond')).toMatchObject([{ rpcId: 'rq-replay' }])
  })

  it('drops a stale in-flight open superseded by resync (generation guard)', async () => {
    const { api, session } = makeSession()
    const stale = deferred<Awaited<ReturnType<FakeApiClient['onHistory']>>>()
    api.onHistory = () => stale.promise
    const firstOpen = session.open()
    api.onHistory = () => histResponse(plainTurn(6, 1, '新', '代'))
    const resynced = session.resync()
    stale.reject(new Error('dead connection')) // the doomed pre-disconnect request fails late
    await firstOpen
    await resynced
    const snapshot = session.getSnapshot()
    expect(snapshot.openState).toBe('open') // stale failure did not settle the fresh generation into error
    expect(snapshot.nodes.map(n => n.seq)).toEqual([7, 9])
  })

})

describe('reference stability (the memo contract)', () => {
  it('keeps unchanged node references across an append and swaps the snapshot object', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, '稳', '定'))
    await session.open()
    const before = session.getSnapshot()
    const firstKey = before.chat.order[0]!
    const secondKey = before.chat.order[1]!
    const first = before.chat.nodes.get(firstKey)
    const second = before.chat.nodes.get(secondKey)
    session.handleMuxEnvelope('r' as never, { type: 'session/event', sessionId: SID, event: ev.user(6, '追加') })
    const after = session.getSnapshot()
    expect(after).not.toBe(before) // top-level swap on change
    expect(after.chat.nodes.get(firstKey)).toBe(first)
    expect(after.chat.nodes.get(secondKey)).toBe(second)
    expect(after.chat.order).toHaveLength(7)
    // No change → same snapshot reference.
    expect(session.getSnapshot()).toBe(after)
  })

  it('keeps unrelated Session arrays and settled Chat Nodes stable across Event updates', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, '底', '座'))
    await session.open()
    const feed = (event: SessionEvent) => { session.handleMuxEnvelope('r' as never, { type: 'session/event', sessionId: SID, event }) }
    feed(ev.turnStart(6, 1))
    feed(ev.stepStart(7, 1))
    feed(ev.toolCall(8, 1, 'c1', 'echo', '{}'))
    session.handleMuxEnvelope('ra' as never, { type: 'approval/requested', sessionId: SID, approvalId: 'ap1' as never, toolName: 'rm' })
    const before = session.getSnapshot()
    const settledKey = before.chat.order[0]!
    const settledNode = before.chat.nodes.get(settledKey)
    session.handleMuxEnvelope('s1' as never, {
      type: 'session/assistant-stream', sessionId: SID,
      frame: streamStart('att-9', 8, 1, 0),
    })
    session.handleMuxEnvelope('s2' as never, {
      type: 'session/assistant-stream', sessionId: SID,
      frame: streamChunk('att-9', 0, '与工具无关的流式'),
    })
    const after = session.getSnapshot()
    expect(after).not.toBe(before)
    expect(after.runningCalls).toBe(before.runningCalls)
    expect(after.pending).toBe(before.pending)
    expect(after.chat.nodes.get(settledKey)).toBe(settledNode)
    feed(ev.toolResult(9, 1, 'c1', 'ECHO'))
    const resolved = session.getSnapshot()
    expect(resolved.pending).toBe(after.pending)
    expect(resolved.chat.nodes.get(settledKey)).toBe(settledNode)
    feed(ev.assistant(10, 1, '完成'))
    session.handleMuxEnvelope('s3' as never, {
      type: 'session/assistant-stream', sessionId: SID,
      frame: streamEnd('att-9', 1, { kind: 'committed', eventType: 'assistant/message', seq: 10 }),
    })
    expect(session.getSnapshot()).not.toBe(resolved)
  })
})

describe('assistant stream', () => {
  const feed = (session: Session, event: SessionEvent) => {
    session.handleMuxEnvelope('r' as never, { type: 'session/event', sessionId: SID, event })
  }
  it.each(['streaming', 'staged', 'retained'] as const)('fills history detail while an answer is %s', async (phase) => {
    const { api, session } = makeSession()
    const first = [ev.user(1, '问'), ev.assistant(3, 0, '答')]
    const reply = ev.assistant(4, 1, '你好')
    api.onHistory = payload => payload.detail === 'full'
      ? histResponse([first[0]!, ev.attempt(2, 0), first[1]!, reply])
      : histResponse(first, false, [{ startSeq: 2, endSeq: 2 }])
    await session.open()
    feedStream(session, streamStart('live', 3, 1, 0))
    feedStream(session, streamChunk('live', 0, '你'))
    const end = streamEnd('live', 2, { kind: 'committed', eventType: 'assistant/message', seq: 4 })
    if (phase !== 'streaming') {
      feedStream(session, streamChunk('live', 1, '好'))
      feed(session, reply)
      if (phase === 'retained') feedStream(session, end)
    }
    const visible = () => session.eventSource.getSnapshot().entries.map(entry => entry.event.seq)
    const before = visible()
    expect(before).toContain(3.5)
    await session.ensureHistoryDetail()
    const detailed = [1, 2, ...before.slice(1)]
    expect(visible()).toEqual(detailed)
    expect(chatSeqs(session.getSnapshot())).toEqual(detailed)
    if (phase === 'streaming') {
      feedStream(session, streamChunk('live', 1, '好'))
      feed(session, reply)
    }
    if (phase !== 'retained') feedStream(session, end)
    expect(visible().at(-1)).toBe(4)
    feed(session, ev.stepEnd(5, 1, 0))
    expect(visible()).toEqual([1, 2, 3, 4, 5])
    expect(chatSeqs(session.getSnapshot())).toEqual(visible())
  })

  it('shows transient live chunks while streaming and settles them into the durable message on end', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, '底', '座'))
    await session.open()

    feedStream(session, streamStart('att-1', 5, 1, 0))
    feedStream(session, streamChunk('att-1', 0, '你'))
    feedStream(session, streamChunk('att-1', 1, '好'))
    const liveSeqs = chatSeqs(session.getSnapshot())
    expect(liveSeqs.slice(0, 6)).toEqual([0, 1, 2, 3, 4, 5])
    expect(liveSeqs[6]).toBeCloseTo(5.5)
    expect(liveSeqs[7]).toBeCloseTo(5.6667, 3)

    // The durable settlement lands first but stays invisible until its end frame.
    feed(session, ev.assistant(6, 1, '你好'))
    expect(chatSeqs(session.getSnapshot())).toEqual(liveSeqs)

    // The committed end publishes the message alongside its retained chunks;
    // the chunks retire only when the owning Step's boundary event lands.
    feedStream(session, streamEnd('att-1', 2, { kind: 'committed', eventType: 'assistant/message', seq: 6 }))
    const retained = chatSeqs(session.getSnapshot())
    expect(retained.slice(0, 6)).toEqual([0, 1, 2, 3, 4, 5])
    expect(retained[8]).toBe(6)
    feed(session, ev.stepEnd(7, 1, 0))
    expect(chatSeqs(session.getSnapshot())).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  })

  it('drops transients on abandonment without publishing a settlement', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, '底', '座'))
    await session.open()

    feedStream(session, streamStart('att-1', 5, 1, 0))
    feedStream(session, streamChunk('att-1', 0, '作废'))
    expect(chatSeqs(session.getSnapshot())).toHaveLength(7)

    feedStream(session, streamEnd('att-1', 1, { kind: 'abandoned' }))
    expect(chatSeqs(session.getSnapshot())).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('adopts the subscribed baseline when a resync reinstalls the window', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, '底', '座'))
    await session.open()

    api.onHistory = () => histResponse(plainTurn(8, 2, '远', '端'))
    session.handleMuxEnvelope('sub' as never, {
      type: 'session/subscribed',
      sessionId: SID,
      lastSeq: 13,
      assistantStream: {
        revision: 1,
        activeAttempt: {
          attemptId: LlmAttemptId('att-1'),
          startedAfterSeq: 12,
          turn: 3,
          step: 0,
          nextIndex: 2,
          stream: [
            { type: 'chunk', time: 1_700_100_000_000, chunk: { type: 'text-delta', index: 0, text: '续' } },
            { type: 'chunk', time: 1_700_100_000_010, chunk: { type: 'text-delta', index: 0, text: '传' } },
          ],
        },
      },
    })
    await vi.waitFor(() => {
      expect(chatSeqs(session.getSnapshot())).toHaveLength(8)
    })
    const seqs = chatSeqs(session.getSnapshot())
    expect(seqs.slice(0, 6)).toEqual([8, 9, 10, 11, 12, 13])
    expect(seqs[6]).toBeCloseTo(13.5)
    expect(seqs[7]).toBeCloseTo(13.6667, 3)
  })

  it('repairs the window when a live chunk index skips', async () => {
    const { api, session } = makeSession()
    api.onHistory = () => histResponse(plainTurn(0, 0, '底', '座'))
    await session.open()

    feedStream(session, streamStart('att-1', 5, 1, 0))
    feedStream(session, streamChunk('att-1', 0, '连'))
    feedStream(session, streamChunk('att-1', 4, '断'))
    await vi.waitFor(() => {
      expect(api.callsOf('session.history').length).toBeGreaterThan(1)
    })
    expect(chatSeqs(session.getSnapshot())).toEqual([0, 1, 2, 3, 4, 5])
  })
})


describe('independent Tool detail reads', () => {
  it('assembles the addressed turn without opening or replacing the chat window', async () => {
    const { api, session } = makeSession()
    const snapshot = session.getSnapshot()
    api.onHistory = () => histResponse([ev.turnStart(8, 2), ev.user(9, 'older call turn')])
    const chat = await session.readCallHistory(ToolCallId('older-call'))
    expect(chat.order.length).toBeGreaterThan(0)
    expect(api.calls.at(-1)).toMatchObject({ method: 'session.history', payload: { sessionId: SID, toolCallId: 'older-call', detail: 'full' } })
    expect(session.getSnapshot()).toBe(snapshot)
    session.dispose()
  })

  it('uses the parent-addressed transport for a cold child', async () => {
    const api = new FakeApiClient()
    api.onSubagentHistory = async () => ok({ events: [], hasMore: false })
    const session = new Session(SID, api, fakeRemote(api), {
      address: { parentSessionId: PARENT, childSessionId: SID, mode: 'continuable' }, conversation: TEST_CONVERSATION,
    })
    await session.readCallHistory(ToolCallId('child-call'))
    expect(api.calls.at(-1)).toMatchObject({ method: 'subagent.history', payload: {
      parentSessionId: PARENT, childSessionId: SID, mode: 'continuable', toolCallId: 'child-call', detail: 'full',
    } })
    session.dispose()
  })

  it.each(['reader', 'session'] as const)('rejects late results after %s cancellation', async (owner) => {
    const { api, session } = makeSession()
    const pending = deferred<ReturnType<typeof ok<{ events: never[]; hasMore: boolean }>>>()
    api.onHistory = () => pending.promise
    const controller = new AbortController()
    const read = session.readCallHistory(ToolCallId('cancelled-call'), controller.signal)
    const rejected = expect(read).rejects.toThrow()
    if (owner === 'reader') controller.abort()
    else session.dispose()
    expect(api.lastHistorySignal?.aborted).toBe(true)
    pending.resolve(ok({ events: [], hasMore: false }))
    await rejected
    session.dispose()
  })

  it('reports authorization errors without publishing an empty success', async () => {
    const { api, session } = makeSession()
    api.onHistory = async () => err({ code: 'collaboration-forbidden', message: 'Access revoked', details: { action: 'read', reason: 'forbidden', sessionId: SID } })
    await expect(session.readCallHistory(ToolCallId('private-call'))).rejects.toThrow('Access revoked')
    session.dispose()
  })
})
