// @vitest-environment jsdom
// ChatView behavior: flow derivation, streaming isolation (Profiler counts),
// Tool seat ownership and selection handoff — driven through a scripted
// ObservableSnapshot fake, no wire or Tool presentation plugin.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useEffect, useState, useSyncExternalStore } from 'react'
import type {
  AssistantMessageNode, CommandNode, CompactionSummaryNode, ContextMessageNode, ConversationNode,
  ConversationSnapshot, ModelRetryNode, RunningToolCall, SessionId, SessionListState, SteeringMessageNode,
  ToolCallBlock, ToolResultNode, TurnErrorNode, TurnMaxTokensNode, TurnNavigationItem, UserMessageNode,
  WorkspaceListState,
} from '@deepseek-ai/dsh-client-runtime/client'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import {
  createSnapshotStore, EMPTY_CONVERSATION_VIEWS, PendingWait,
} from '@deepseek-ai/dsh-client-runtime/client'
import type { TurnTiming } from '@deepseek-ai/dsh-agent/types'
import { RpcId } from '@deepseek-ai/dsh-client-connection/client'
import type {
  ChatNode, ChatNodeOwnerProps, ChatNodeViewProps, ChatViewSlotProps, SelectionTarget, UseChatNodeTurnData,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { createChatStore } from '../src/client/stores.ts'
import type { InputState } from '../src/client/input/contract.ts'
import { ChatSnapshotBuilder } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'
import { presentationPolicyFor } from '../src/client/presentation-policy.ts'
import { ChatView } from '../src/client/chat/ChatView.tsx'
import { en, zh } from '../src/client/locales.ts'
import { AssistantNodeView } from '../src/client/chat/AssistantNodeView.tsx'
import { CommandNodeView, ManualCompactionNodeView } from '../src/client/chat/CommandNodeView.tsx'
import { SystemPromptRow } from '../src/client/chat/SystemPromptRow.tsx'
import { TurnNavigator } from '../src/client/chat/TurnNavigator.tsx'
import { TurnProcessNodeView } from '../src/client/chat/TurnProcessNodeView.tsx'
import {
  CompactionNodeView, ContextMessageNodeView, RetryNodeView, TurnErrorNodeView,
  TurnMaxTokensNodeView, UnknownNodeView, UserMessageNodeView,
} from '../src/client/chat/MessageItem.tsx'
import { TurnTailNodeView } from '../src/client/chat/TurnTailNodeView.tsx'
import { TurnTriggerNodeView } from '../src/client/chat/TurnTriggerNodeView.tsx'
import { formatRunDuration as durationParts } from '../src/client/chat/message-chrome.ts'
import { chatSnapshotFixture } from './chat-snapshot-fixture.client.ts'

function formatRunDuration(ms: number, t: Parameters<typeof durationParts>[1]): string {
  return durationParts(ms, t).map(part => part.text).join('')
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
// Keyless create() persists under the bare declared key; clear between cases
// so one harness's selection cannot rehydrate into the next.
beforeEach(() => {
  localStorage.clear()
  performanceUsageMode = 'detailed'
})

const SID = 's1' as SessionId
type RoutedChatNodeOwner = ChatNodeOwnerProps & { readonly node: ChatNode }

/** Mutable detail level consumed by the harness's TurnTail dispatch. */
let performanceUsageMode: 'compact' | 'detailed' = 'detailed'

function timingSeat(timing: TurnTiming): ChatViewSlotProps['useProjection'] {
  return (key: string) => key === 'turnBoundary' ? timing : undefined
}

function snapshotBase(): ConversationSnapshot {
  return {
    sessionId: SID, views: EMPTY_CONVERSATION_VIEWS, chat: chatSnapshotFixture(), nodes: [],
    turnTimings: new Map(), turnEnds: new Map(), openTurn: undefined, partial: null, runningCalls: [],
    pending: [], queue: [], running: false, composerPhase: 'active', removed: false, openState: 'open', openError: null,
    hasMore: false, loadingOlder: false, historyWindowMode: 'tail', historyDetail: 'full', promptError: null, blank: false, subagent: null, lastAgentError: null,
  }
}

/** Scripted snapshot source: set() swaps the top-level object like the real Session. */
function makeSource(init?: Partial<ConversationSnapshot>) {
  const initial = { ...snapshotBase(), ...init }
  let snap: ConversationSnapshot = {
    ...initial,
    chat: init?.chat ?? chatSnapshotFixture(initial),
  }
  const subs = new Set<() => void>()
  return {
    set: (next: Partial<ConversationSnapshot>) => {
      const merged = { ...snap, ...next }
      snap = {
        ...merged,
        chat: Object.hasOwn(next, 'chat') && next.chat !== undefined
          ? next.chat
          : chatSnapshotFixture(merged, snap.chat),
      }
      for (const fn of [...subs]) fn()
    },
    source: {
      getSnapshot: () => snap,
      subscribe: (fn: () => void) => {
        subs.add(fn)
        return () => subs.delete(fn)
      },
    },
  }
}

const user = (seq: number, text: string, source: unknown = null): UserMessageNode => ({
  kind: 'user',
  seq,
  time: seq * 1000,
  content: [{ type: 'text', text }] as never,
  source,
})
const assistant = (seq: number, text: string, turn = 1): AssistantMessageNode => ({
  kind: 'assistant', seq, time: seq * 1_000, turn, step: 1, blocks: [{ kind: 'text', text }],
})
const steering = (seq: number, text: string, turn: number): SteeringMessageNode & { turn: number } => ({
  kind: 'steering',
  messageId: `steering-${String(seq)}` as SteeringMessageNode['messageId'],
  seq,
  time: seq * 1_000,
  turn,
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
})
const contextNotice = (seq: number, text: string, source: unknown): ContextMessageNode => ({
  kind: 'context',
  seq,
  time: seq * 1_000,
  content: [{ type: 'text', text }],
  source,
  producer: { role: 'inject', label: null },
  form: null,
})
const retry = (seq: number): ModelRetryNode => ({
  kind: 'model-retry', retryId: 'chat-view-retry' as ModelRetryNode['retryId'],
  seq, time: seq * 1_000, turn: 1, step: 0,
  retryState: 'scheduled',
  provider: 'mock', mode: 'normal', policyKey: 'mock-normal',
  retry: 1, maxRetries: 2, delayMs: 450,
  failure: { code: 'TRANSPORT', message: '连接被重置' },
})
const turnError = (seq: number, code?: string, message?: string): TurnErrorNode => ({
  kind: 'turn-error', seq, time: seq * 1_000, turn: 1, step: 0,
  message: message ?? (seq === 2 ? 'API key is invalid' : 'plugin exploded'),
  ...(code === undefined ? {} : { code }),
})
const turnMaxTokens = (seq: number): TurnMaxTokensNode => ({
  kind: 'turn-max-tokens', seq, time: seq * 1_000, turn: 1, step: 0,
})
const toolResult = (seq: number, callId: string, name = 'bash', turn?: number): ToolResultNode & { turn?: number } => ({
  kind: 'tool-result', seq, time: seq * 1_000, callId,
  call: { name, argsRaw: `{"command":"cmd-${callId}","description":"run ${callId}"}` },
  callTime: seq * 1_000 - 500,
  content: [], isError: false, callView: null, resultView: null, subCalls: [],
  ...(turn === undefined ? {} : { turn }),
})
const runningCall = (callId: string, name = 'bash'): RunningToolCall => ({
  phase: 'start', callId, name, argsRaw: `{"command":"cmd-${callId}"}`, turn: 2, step: 1, time: 1_000,
  callView: null, subCalls: [],
})
const command = (over: Partial<CommandNode> = {}): CommandNode => ({
  kind: 'command', seq: 5, time: 5_000, commandId: 'cmd-1' as CommandNode['commandId'],
  name: 'plan', args: '', outcome: { kind: 'success', text: '已进入 plan mode' },
  ...over,
})
const compaction = (over: Partial<CompactionSummaryNode> = {}): CompactionSummaryNode => ({
  kind: 'compaction', seq: 8, time: 8_000,
  summary: '## 压缩摘要\n\n保留的事实。',
  summaryEventSeq: 7,
  shadowedItemCount: 16,
  shadowedTokenCount: 11_309,
  ...over,
})

function sessionListStore(init: Partial<SessionListState> = {}) {
  return createSnapshotStore<SessionListState>(
    { ids: [], byId: {}, archivedById: {}, current: undefined, phase: 'ready',
      state: 'idle', error: null, subagentsByParent: {}, jobsBySession: {}, observedJobs: {}, currentAddress: undefined, ...init })
}

function emptyWorkspaces() {
  const store = createSnapshotStore<WorkspaceListState>({
    items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
    baselinesReady: true, recentWorkspaceId: undefined,
  })
  return bindSnapshotSelector(store)
}

/** Structural twin of the seat's fold-generation source (post-fix hookContext member). */
interface SpecResetSource {
  getSnapshot(): number
  subscribe(fn: () => void): () => void
}

/** HookContext shapes the dispatch tolerates: legacy bare nodeKey, or the reset-bearing object. */
type SpecHookContext = string | { nodeKey?: string; disclosureReset?: SpecResetSource } | undefined

type SpecDisclosure = () => {
  readonly expanded: boolean
  readonly setExpanded: (open: boolean) => void
  readonly toggle: () => void
}

const ZERO_DISCLOSURE_VERSION: () => number = () => 0

/** Mirror of the slot inject's disclosure binding: one disclosure per call site, reset-keyed. */
function bindSpecDisclosure(reset: SpecResetSource): SpecDisclosure {
  const subscribe = (listener: () => void) => reset.subscribe(listener)
  const getSnapshot = () => reset.getSnapshot()
  return function useSpecDisclosure() {
    const version = useSyncExternalStore(subscribe, getSnapshot)
    const [expandedVersion, setExpandedVersion] = useState<number | null>(null)
    return {
      expanded: expandedVersion === version,
      setExpanded: (open: boolean) => { setExpandedVersion(open ? version : null) },
      toggle: () => { setExpandedVersion(previous => previous === version ? null : version) },
    }
  }
}

/** Mirror of the slot inject's reset-generation binding used by the Tool seat. */
function bindSpecDisclosureReset(reset: SpecResetSource): () => number {
  const subscribe = (listener: () => void) => reset.subscribe(listener)
  const getSnapshot = () => reset.getSnapshot()
  return function useSpecDisclosureReset() {
    return useSyncExternalStore(subscribe, getSnapshot)
  }
}

/**
 * Tool seat probe mirroring the production cell encoding: the expanded state is
 * the seat generation the toggle recorded, so a generation bump collapses it
 * while the seat stays mounted for live updates.
 */
function ToolDisclosureProbe({ tool, useDisclosureReset }: {
  readonly tool: { callId: string; toolName: string }
  readonly useDisclosureReset?: (() => number) | undefined
}) {
  const resetVersion = (useDisclosureReset ?? ZERO_DISCLOSURE_VERSION)()
  const [expandedGeneration, setExpandedGeneration] = useState<number | null>(null)
  const expanded = expandedGeneration === resetVersion
  return (
    <div
      data-testid={`tool-seat-${tool.callId}`}
      data-chat-anchor-key={`call:${tool.callId}`}
      data-chat-call-id={tool.callId}
    >
      {tool.toolName || '(unnamed)'}:{tool.callId}
      <button
        type="button"
        data-tool-disclosure={tool.callId}
        aria-expanded={expanded}
        onClick={() => { setExpandedGeneration(previous => previous === resetVersion ? null : resetVersion) }}
      />
      {expanded && <span data-tool-body>tool body</span>}
    </div>
  )
}

function makeHarness(init?: Partial<ConversationSnapshot>, controls?: Partial<Pick<ChatViewSlotProps,
  'useSessions' | 'useInput' | 't'
>>) {
  const { set, source } = makeSource(init)
  const openDetails = vi.fn<(t: SelectionTarget) => void>()
  const openFile = vi.fn<(path: string) => Promise<void>>().mockResolvedValue(undefined)
  const loadOlder = vi.fn()
  const loadHistoryUntil = vi.fn<(targetSeq: number) => Promise<boolean>>().mockResolvedValue(true)
  const inspectCall = vi.fn<(callId: string) => void>()
  // In-memory scroll memory matching the apply.ts per-session map contract.
  let savedScroll: ReturnType<ChatViewSlotProps['chatScroll']['read']> = null
  const chatScroll: ChatViewSlotProps['chatScroll'] = {
    save: (position) => { savedScroll = position },
    read: () => savedScroll,
  }
  const forkAt = vi.fn()
  // Selection rides the REAL chat store (same construction path as
  // production; the view reads it through the PropsStore useStore share).
  const chat = createChatStore().create()
  const t = makeTranslate(zh, commonZh)
  const toolOwners: Array<{
    callId: string
    toolName: string
    block: ToolCallBlock
    selectedCallId: string | undefined
    openFile: ChatNodeOwnerProps['openFile']
    inspectCall: ChatNodeOwnerProps['inspectCall']
  }> = []
  const renderCommandSlot = ((_key: string, _owner: object, opts?: { fallback?: React.ReactNode }) =>
    opts?.fallback ?? null) as unknown as React.ComponentProps<typeof CommandNodeView>['renderSlot']
  const renderTurnTailSlot = (() => null) as unknown as
    React.ComponentProps<typeof TurnTailNodeView>['renderSlot']
  const renderSlot: ChatViewSlotProps['renderSlot'] = ((key: string, owner: object, opts?: {
    fallback?: React.ReactNode
    hookContext?: unknown
  }) => {
    if (key !== 'conversation.chat.node') return opts?.fallback ?? null
    const nodeOwner = owner as RoutedChatNodeOwner
    const context = opts?.hookContext as SpecHookContext
    const nodeKey = typeof context === 'string' ? context : context?.nodeKey
    const disclosureReset = typeof context === 'object' && context !== null ? context.disclosureReset : undefined
    const useDisclosure = disclosureReset === undefined ? undefined : bindSpecDisclosure(disclosureReset)
    const useDisclosureReset = disclosureReset === undefined ? undefined : bindSpecDisclosureReset(disclosureReset)
    const useTurnData: UseChatNodeTurnData = dataKey => props.useSession((snapshot) => {
      const location = nodeKey === undefined ? undefined : snapshot.chat.nodes.get(nodeKey)?.location
      return location?.kind === 'turn' || location?.kind === 'step'
        ? location.turn.data.get(dataKey)
        : undefined
    })
    // The inferred per-call result keeps the case-narrowed node type, which
    // the generic KeyPropsOf conditional cannot verify inside a typed body.
    // `__renders` rides the ChatView slot face, not the per-node dispatch set.
    const { __renders: _chatViewRenders, ...chatProps } = props
    const nodeProps = <N extends ChatNode>(node: N) => ({
      ...chatProps, ...nodeOwner, node, useTurnData,
      // ChatViewSlotProps carries the policy as a hook-backed union; the node
      // owner share wants the resolved value.
      presentation: nodeOwner.presentation,
      useDisclosure: useDisclosure ?? (() => { throw new Error('disclosure hook not mounted for this node') }),
      useDisclosureReset: useDisclosureReset ?? (() => 0),
    })
    switch (nodeOwner.node.kind) {
      case 'user':
        return <UserMessageNodeView {...nodeProps(nodeOwner.node)} />
      case 'steering':
        return <UserMessageNodeView {...nodeProps(nodeOwner.node)} />
      case 'context':
        return <ContextMessageNodeView {...nodeProps(nodeOwner.node)} />
      case 'turn-trigger':
        return <TurnTriggerNodeView {...nodeProps(nodeOwner.node)} />
      case 'assistant-step':
        return <AssistantNodeView {...nodeProps(nodeOwner.node)} />
      case 'command':
        return (
          <CommandNodeView
            {...nodeProps(nodeOwner.node)}
            renderSlot={renderCommandSlot}
            SessionProvider={props.SessionProvider}
          />
        )
      case 'manual-compaction':
        return <ManualCompactionNodeView {...nodeProps(nodeOwner.node)} />
      case 'compaction':
        return <CompactionNodeView {...nodeProps(nodeOwner.node)} />
      case 'model-retry':
        return <RetryNodeView {...nodeProps(nodeOwner.node)} />
      case 'turn-process':
        return <TurnProcessNodeView {...nodeProps(nodeOwner.node)} />
      case 'turn-error':
        return <TurnErrorNodeView {...nodeProps(nodeOwner.node)} />
      case 'turn-max-tokens':
        return <TurnMaxTokensNodeView {...nodeProps(nodeOwner.node)} />
      case 'turn-tail':
        return (
          <TurnTailNodeView
            {...nodeProps(nodeOwner.node)}
            renderSlot={renderTurnTailSlot}
            usePerformanceUsage={selector => selector(performanceUsageMode)}
            SessionProvider={props.SessionProvider}
          />
        )
      case 'unknown':
        return <UnknownNodeView {...nodeProps(nodeOwner.node)} />
      case 'tool-call': {
        const block = nodeOwner.node.data.root
        const toolName = 'kind' in block ? block.call?.name ?? '' : block.name
        const tool = {
          callId: block.callId,
          toolName,
          block,
          selectedCallId: nodeOwner.selectedCallId,
          openFile: nodeOwner.openFile,
          inspectCall: nodeOwner.inspectCall,
        }
        toolOwners.push(tool)
        return (
          <ToolDisclosureProbe
            tool={tool}
            useDisclosureReset={nodeProps(nodeOwner.node).useDisclosureReset}
          />
        )
      }
      default:
        return opts?.fallback ?? null
    }
  })
  // SessionProvider seat arrives with the session-scope child declaration;
  // ChatView never invokes it (render-prop pass-through stub).
  const SessionProviderStub: ChatViewSlotProps['SessionProvider'] = ({ children }) => <>{children(SID)}</>
  const props: ChatViewSlotProps = {
    sessionId: SID,
    useSession: bindSnapshotSelector(source),
    useSessions: bindSnapshotSelector(sessionListStore()),
    useWorkspaces: emptyWorkspaces(),
    usePanelInfo: (() => { throw new Error('unused') }),
    useRemoteAccess: () => true,
    useProjection: (() => undefined),
    useRevealTarget: (<S,>(selector: (value: undefined) => S) => selector(undefined)),
    ackReveal: () => {},
    useInput: (() => { throw new Error('unused') }),
    inputActions: {
      setDraft: () => {},
      addImages: () => true,
      removeImage: () => {},
      pruneImages: () => {},
      addDocuments: () => true,
      removeDocument: () => {},
      pruneDocuments: () => {},
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
      insertText: () => false,
      submit: () => {},
    },
    useStore: bindSnapshotSelector(chat),
    actions: chat.actions,
    renderSlot,
    SessionProvider: SessionProviderStub,
    openDetails,
    openFile,
    loadOlder,
    loadHistoryUntil,
    loadImage: vi.fn(() => Promise.reject(new Error('not used'))),
    inspectCall,
    chatScroll,
    forkAt,
    // Absent-service default; mention tests override with a real resolver.
    fileMentions: () => undefined,
    // Fixed 'detailed' policy; mode-dependent specs override per case.
    presentation: {
      getSnapshot: () => presentationPolicyFor('detailed'),
      subscribe: () => () => {},
    },
    // Mirrors the real lookup chain (conversation namespace, then common).
    t,
    ...controls,
  }
  const setSelection = (next: SelectionTarget | null): void => { chat.actions.select(next) }
  return {
    set, ChatView, props, openDetails, openFile, loadOlder, loadHistoryUntil, inspectCall,
    chatScroll, forkAt, setSelection, toolOwners,
  }
}

/** Simulate reader input (any device): a delivered position that deviates
 * from the observed-top ledger of programmatic writes. */
function readerScroll(element: HTMLElement, top: number): void {
  element.scrollTop = top
  fireEvent.scroll(element)
}

function installScrollMetrics(element: HTMLElement, initialHeight: number, clientHeight: number) {
  let scrollHeight = initialHeight
  let scrollTop = 0
  Object.defineProperty(element, 'scrollHeight', { configurable: true, get: () => scrollHeight })
  Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => clientHeight })
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => { scrollTop = Math.max(0, Math.min(value, scrollHeight - element.clientHeight)) },
  })
  return {
    setHeight: (value: number) => { scrollHeight = value },
    setLayout: (height: number, top: number) => {
      scrollHeight = height
      scrollTop = Math.max(0, Math.min(top, scrollHeight - element.clientHeight))
    },
  }
}

/** Keep the same message in flow as pages increase the content above it. */
function installPrependMetrics(container: HTMLElement, seq: number) {
  const scroller = container.querySelector('[class*="scroll"]') as HTMLDivElement
  const current = container.querySelector(`[data-chat-flow-key="fixture:user:${String(seq)}"]`) as HTMLDivElement
  const metrics = installScrollMetrics(scroller, 800, 200)
  let offset = 180
  vi.spyOn(current, 'getBoundingClientRect').mockImplementation(() => {
    const top = offset - scroller.scrollTop
    return { top, bottom: top + 40 } as DOMRect
  })
  return {
    scroller,
    prepend: (height: number) => {
      offset += height
      metrics.setHeight(scroller.scrollHeight + height)
    },
  }
}

describe('Focused Chat disclosures', () => {
  const t = makeTranslate(zh, commonZh)

  it('renders turn navigation marks, previews focused turns, and dispatches jumps', () => {
    const onNavigate = vi.fn()
    const items: TurnNavigationItem[] = [
      { turn: 1, anchorKey: 'turn-1', prompt: 'first question', response: 'first answer' },
      { turn: 2, anchorKey: 'turn-2', prompt: 'second question', response: '' },
      { turn: 3, anchorKey: 'turn-3', prompt: '', response: 'third answer' },
    ]
    const view = render(<TurnNavigator items={items} activeTurn={2} onNavigate={onNavigate} t={t} />)
    const marks = view.getAllByRole('button')
    expect(marks).toHaveLength(3)
    expect(marks[1]?.getAttribute('aria-current')).toBe('true')
    expect(marks[0]?.getAttribute('aria-label')).toBe('跳转到第 1 轮')

    fireEvent.click(marks[2]!)
    expect(onNavigate).toHaveBeenCalledWith(items[2])

    fireEvent.focus(marks[0]!)
    expect(view.getByRole('tooltip').textContent).toContain('first question')
    expect(view.getByRole('tooltip').textContent).toContain('first answer')
    fireEvent.blur(marks[0]!)
    expect(view.queryByRole('tooltip')).toBeNull()
  })

  it.each([
    { coarse: false, center: 16 },
    { coarse: true, center: 66 },
  ])('maps pointer jumps to the visible row after scrolling (coarse=$coarse)', ({ coarse, center }) => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      matches: coarse && media === '(pointer: coarse)', media, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    }))
    const onNavigate = vi.fn()
    const items = [1, 2, 3, 4].map(turn => ({
      turn, anchorKey: 'anchor-' + String(turn), prompt: String(turn), response: '',
    }))
    const view = render(<TurnNavigator items={items} activeTurn={1} onNavigate={onNavigate} t={t} />)
    const rail = view.getByRole('navigation')
    const scroller = rail.firstElementChild!
    scroller.scrollTop = coarse ? 44 : 10
    fireEvent.scroll(scroller)
    fireEvent.click(rail, { clientY: center })
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith(items[2])
    fireEvent.click(view.getAllByRole('button')[1]!)
    expect(onNavigate).toHaveBeenCalledTimes(2)
    expect(onNavigate).toHaveBeenLastCalledWith(items[1])
  })

  const markers = [
    { turn: 1, startSeq: 0, endSeq: 5 },
    { turn: 2, startSeq: 10, endSeq: 15 },
    { turn: 3, startSeq: 20, endSeq: 25 },
  ]
  const historyNavigation: ConversationSnapshot['historyNavigation'] = {
    state: 'ready', asOfSeq: 25, totalTurns: 3, items: markers, truncated: false, error: null,
  }

  function residentChat(...turns: number[]) {
    const resident = markers.filter(item => turns.includes(item.turn))
    const chat = chatSnapshotFixture({
      nodes: resident.map(({ turn, startSeq }) => ({ ...user(startSeq + 1, `Question ${turn}`), turn })),
      turnStarts: new Map(resident.map(item => [item.turn, item.startSeq])),
      turnEnds: new Map(resident.map(item => [item.turn, item.endSeq])),
    })
    return new ChatSnapshotBuilder().replace({ nodes: chat.nodes.values(), timeline: chat.timeline })
  }

  const clipped = {
    running: true,
    hasMore: true,
    historyStartSeq: 23,
    historyContext: {
      turn: 3, startSeq: 20,
      prompt: { seq: 21, text: 'Current question', rpcId: RpcId('recovering') },
      previous: {
        turn: 2, startSeq: 10, endSeq: 15,
        prompt: { seq: 11, text: 'Earlier question' },
        response: { seq: 14, text: 'Earlier answer' },
      },
    },
  } satisfies Partial<ConversationSnapshot>

  function clippedChat(ended: boolean) {
    const partial = chatSnapshotFixture({
      nodes: [toolResult(23, 'work', 'bash', 3)],
      turnEnds: new Map(ended ? [[3, 25]] : []),
    })
    return new ChatSnapshotBuilder().replace({ nodes: partial.nodes.values(), timeline: partial.timeline })
  }

  function clippedHarness() {
    const chat = clippedChat(false)
    const h = makeHarness({ ...clipped, chat })
    h.props.useProjection = timingSeat({ turn: 3, startSeq: 20 as TurnTiming['startSeq'], startedAt: 1_000, totalMs: 0 })
    return { ...h, chat }
  }

  it('replaces only the previews covered by each earlier page, without adding transcript actions', () => {
    const h = clippedHarness()
    const view = render(<h.ChatView {...h.props} />)
    const preview = view.container.querySelector('[data-history-context]')!
    expect(preview.querySelector('button')).toBeNull()
    expect(preview.textContent).toBe('上轮提问预览Earlier question上轮回复预览Earlier answer本轮提问预览Current question')
    const nodes = [assistant(14, 'Earlier answer', 2), user(21, 'Current question')]
    act(() => { h.set({ historyStartSeq: 14, nodes }) })
    expect(preview.textContent).toBe('上轮提问预览Earlier question')
    expect(view.getAllByText('Earlier answer')).toHaveLength(1)
    expect(view.getAllByText('Current question')).toHaveLength(1)
    act(() => { h.set({ historyStartSeq: 11, nodes: [user(11, 'Earlier question'), ...nodes] }) })
    expect(view.container.querySelector('[data-history-context]')).toBeNull()
    expect(view.getAllByText('Earlier question')).toHaveLength(1)
  })

  it('keeps the transcript echo until the durable prompt is resident and excludes stale context', () => {
    const h = clippedHarness()
    const requestId = clipped.historyContext.prompt.rpcId
    const echo = { requestId, placement: 'transcript' as const, time: 1, text: 'Current question', images: [] }
    act(() => { h.set({ pendingSubmissions: [echo] }) })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getAllByText('Current question')).toHaveLength(1)
    expect(view.queryByText('本轮提问预览')).toBeNull()
    expect(view.getByText('上轮回复预览')).toBeTruthy()
    const prompt = user(21, 'Current question', { kind: 'user', rpcId: requestId })
    act(() => { h.set({ historyStartSeq: 20, nodes: [prompt] }) })
    expect(view.getAllByText('Current question')).toHaveLength(1)
    act(() => { h.set({ historyContext: { ...clipped.historyContext, startSeq: 19 } }) })
    expect(view.container.querySelector('[data-history-context]')).toBeNull()
    act(() => { h.set({ ...clipped, running: false, pendingSubmissions: [], hasMore: false }) })
    expect(view.container.querySelector('[data-history-context]')).toBeNull()
  })

  it('keeps a clipped prompt alongside a different submission even when their text is identical', () => {
    const h = clippedHarness()
    const echo = { requestId: RpcId('follow-up'), placement: 'transcript' as const, time: 1, text: 'Current question', images: [] }
    h.set({ chat: h.chat, pendingSubmissions: [echo] })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText('本轮提问预览')).toBeTruthy()
    expect(view.getAllByText('Current question')).toHaveLength(2)
    act(() => { h.set({ chat: h.chat, pendingSubmissions: [] }) })
    expect(view.getAllByText('Current question')).toHaveLength(1)
  })

  it.each(['status', 'projection'])('retains the clipped exchange when %s settles first and a page is late', async (first) => {
    const h = clippedHarness()
    h.set({ chat: h.chat, loadingOlder: true })
    const view = render(<h.ChatView {...h.props} />)
    const close = () => { act(() => { h.set({ chat: clippedChat(true), running: false }) }) }
    const project = () => {
      h.props.useProjection = timingSeat({ turn: 3, startSeq: 20 as never, startedAt: 1, endedAt: 25, totalMs: 24 })
      view.rerender(<h.ChatView {...h.props} />)
    }
    const exchange = () => {
      for (const text of ['Current question', 'Earlier question', 'Earlier answer']) {
        expect(view.getAllByText(text)).toHaveLength(1)
      }
    }
    if (first === 'status') close()
    else project()
    exchange()
    if (first === 'status') project()
    else close()
    exchange()
    expect(view.container.querySelector('[data-running-elapsed]')).toBeNull()
    act(() => { h.set({ chat: clippedChat(true), loadingOlder: false }) })
    await act(async () => { fireEvent.click(view.getByRole('button', { name: '补齐本轮' })) })
    expect(h.loadHistoryUntil).toHaveBeenCalledExactlyOnceWith(20)
    act(() => { h.set({ historyStartSeq: 11, nodes: [
      user(11, 'Earlier question'), assistant(14, 'Earlier answer', 2), user(21, 'Current question'),
    ] }) })
    expect(view.container.querySelector('[data-history-context]')).toBeNull()
    exchange()
  })

  it('can recover the previous opening from the authorized excerpt when the turn index is absent', async () => {
    const h = clippedHarness()
    const view = render(<h.ChatView {...h.props} />)
    const previous = view.getByRole('button', { name: '跳转到第 2 轮' })
    fireEvent.focus(previous)
    expect(view.getByRole('tooltip').textContent).toBe('Earlier questionEarlier answer')
    await act(async () => { fireEvent.click(previous) })
    expect(h.loadHistoryUntil).toHaveBeenCalledExactlyOnceWith(10)
    h.props.useProjection = timingSeat({ turn: 4, startSeq: 26 as never, startedAt: 26, totalMs: 24 })
    view.rerender(<h.ChatView {...h.props} />)
    expect(view.container.querySelector('[data-history-context]')).toBeNull()
    expect(view.queryByRole('button', { name: '跳转到第 2 轮' })).toBeNull()
  })

  it('uses the supplied turn positions even when neither opening has a text preview', async () => {
    const h = clippedHarness()
    h.set({
      chat: h.chat,
      historyContext: { turn: 3, startSeq: 20, previous: { turn: 2, startSeq: 10, endSeq: 15 } },
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.container.querySelector('[data-history-context]')).toBeNull()
    await act(async () => { fireEvent.click(view.getByRole('button', { name: '跳转到第 3 轮' })) })
    expect(h.loadHistoryUntil).toHaveBeenCalledExactlyOnceWith(20)
  })

  it('retries an indexed partial turn and acknowledges the jump only at the actual prompt', async () => {
    const h = clippedHarness()
    h.loadHistoryUntil.mockResolvedValueOnce(false)
    const { ack, view } = openActivity(h, 22)
    expect(ack).not.toHaveBeenCalled()
    act(() => {
      h.set({
        chat: h.chat,
        historyNavigation: {
          ...historyNavigation,
          items: markers.map(item => item.turn === 3 ? { ...item, prompt: 'Indexed preview' } : item),
        },
      })
    })
    const marker = view.getByRole('button', { name: '跳转到第 3 轮' })
    fireEvent.focus(marker)
    expect(view.getByRole('tooltip').textContent).toBe('Indexed preview')
    expect(h.loadHistoryUntil).toHaveBeenCalledExactlyOnceWith(20)
    expect(ack).not.toHaveBeenCalled()
    act(() => { h.set({ chat: h.chat, historyLoadFailed: true }) })
    await act(async () => { fireEvent.click(view.getByRole('button', { name: '重试' })) })
    expect(h.loadHistoryUntil).toHaveBeenCalledTimes(2)
    expect(ack).not.toHaveBeenCalled()
    act(() => { h.set({ chat: residentChat(2, 3), historyStartSeq: 10, historyLoadFailed: false }) })
    await waitFor(() => { expect(ack).toHaveBeenCalledOnce() })
    expect(marker.getAttribute('aria-current')).toBe('true')
  })

  it('offers bounded turn recovery without an index and preserves the visible work on failure', async () => {
    const h = clippedHarness()
    h.loadHistoryUntil.mockResolvedValue(false)
    const view = render(<h.ChatView {...h.props} />)
    await act(async () => { fireEvent.click(view.getByRole('button', { name: '补齐本轮' })) })
    expect(h.loadHistoryUntil).toHaveBeenCalledExactlyOnceWith(20)
    expect(h.loadOlder).not.toHaveBeenCalled()
    act(() => { h.set({ chat: h.chat, historyLoadFailed: true }) })
    expect(view.getByText('未能加载更早的消息')).toBeTruthy()
    expect(view.getByTestId('tool-seat-work').closest('[hidden]')).toBeNull()
    await act(async () => { fireEvent.click(view.getByRole('button', { name: '重试' })) })
    expect(h.loadHistoryUntil).toHaveBeenCalledTimes(2)
    act(() => { h.set({ chat: h.chat, historyLoadFailed: false, historyStartSeq: 19 }) })
    fireEvent.click(view.getByRole('button', { name: '加载更早' }))
    expect(h.loadOlder).toHaveBeenCalledOnce()
  })

  it.each([
    { action: 'Back to bottom', expectedTop: 1_350 - 200 },
    { action: 'turn completion', expectedTop: 420 - 24 },
  ])('keeps the intended scroll destination after $action during turn recovery', async ({ action, expectedTop }) => {
    const h = clippedHarness()
    const page = Promise.withResolvers<boolean>()
    h.loadHistoryUntil.mockReturnValue(page.promise)
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    const metrics = installScrollMetrics(scroller, 900, 200)
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = this.dataset.chatAnchorKey === 'fixture:user:21' ? 420 - scroller.scrollTop : 0
      return { top, bottom: top + 40 } as DOMRect
    })
    try {
      readerScroll(scroller, 40)
      fireEvent.click(view.getByRole('button', { name: '补齐本轮' }))
      act(() => { h.set({ chat: h.chat, loadingOlder: true }) })
      if (action === 'Back to bottom') {
        fireEvent.click(view.getByLabelText('回到底部'))
        expect(scroller.scrollTop).toBe(700)
      } else {
        act(() => { h.set({ running: false, chat: clippedChat(true) }) })
        expect(scroller.scrollTop).toBe(40)
      }
      metrics.setHeight(1_350)
      await act(async () => {
        h.set({ chat: residentChat(2, 3), running: false, historyStartSeq: 10, loadingOlder: false })
        page.resolve(true)
      })
      expect(h.loadHistoryUntil).toHaveBeenCalledExactlyOnceWith(20)
      expect(scroller.scrollTop).toBe(expectedTop)
    } finally {
      rect.mockRestore()
    }
  })

  it('retries one page without turn seeking and keeps the reader on the same row', () => {
    const h = clippedHarness()
    delete h.props.loadHistoryUntil
    h.set({ nodes: [user(23, '当前')], historyLoadFailed: true })
    const view = render(<h.ChatView {...h.props} />)
    const { scroller, prepend } = installPrependMetrics(view.container, 23)
    readerScroll(scroller, 80)
    expect(h.loadOlder).not.toHaveBeenCalled()
    fireEvent.click(view.getByRole('button', { name: '重试' }))
    expect(h.loadOlder).toHaveBeenCalledOnce()
    prepend(300)
    act(() => {
      h.set({ nodes: [user(21, 'Current question'), user(23, '当前')], historyLoadFailed: false, historyStartSeq: 20 })
    })
    expect(scroller.scrollTop).toBe(380)
    expect(view.getAllByText('Current question')).toHaveLength(1)
  })

  it.each(['detailed', 'verbose', 'compact', 'standard'] as const)('keeps a clipped tool group reachable in %s mode', (mode) => {
    const h = clippedHarness()
    h.props.presentation = {
      getSnapshot: () => presentationPolicyFor(mode),
      subscribe: () => () => {},
    }
    const view = render(<h.ChatView {...h.props} />)
    expect(view.container.querySelector('[data-turn-process]')).toBeNull()
    const tool = view.getByTestId('tool-seat-work')
    if (mode === 'compact' || mode === 'standard') {
      const group = view.getByRole('button', { name: '执行了命令' })
      expect(tool.closest('[hidden]')).not.toBeNull()
      fireEvent.click(group)
      expect(group.getAttribute('aria-expanded')).toBe('true')
    }
    expect(tool.closest('[hidden]')).toBeNull()
  })

  function openActivity(h: ReturnType<typeof makeHarness>, seq: number) {
    const requests = createSnapshotStore<{ seq: number; nonce: number } | undefined>({ seq, nonce: 1 })
    const ack = vi.fn()
    const view = render(<h.ChatView {...h.props} useRevealTarget={bindSnapshotSelector(requests)} ackReveal={ack} />)
    return { requests, ack, view }
  }

  it.each([
    { initial: 'empty', turns: [], reached: true },
    { initial: 'recent', turns: [3], reached: true },
    { initial: 'incomplete', turns: [1, 3], reached: true },
    { initial: 'recent and the first load fails', turns: [3], reached: false },
  ])('waits for the requested activity row when the initial index is $initial', async ({ turns, reached }) => {
    const chat = residentChat(...turns)
    const h = makeHarness({ chat, hasMore: true })
    const page = Promise.resolve(reached)
    h.loadHistoryUntil.mockReturnValue(page)
    const { ack, view } = openActivity(h, 13)
    expect(ack).not.toHaveBeenCalled()
    expect(h.loadHistoryUntil).not.toHaveBeenCalled()
    act(() => { h.set({ chat, historyNavigation }) })
    await act(async () => { await page })
    expect(h.loadHistoryUntil).toHaveBeenCalledExactlyOnceWith(10)
    expect(ack).not.toHaveBeenCalled()
    act(() => { h.set({ chat: residentChat(1, 2, 3) }) })
    expect(view.getByRole('button', { name: '跳转到第 2 轮' }).getAttribute('aria-current')).toBe('true')
    expect(ack).toHaveBeenCalledOnce()
    act(() => { h.set({ chat: residentChat(1, 2, 3) }) })
    expect(ack).toHaveBeenCalledOnce()
  })

  it('keeps a failed activity jump pending until a newer request selects a resident turn', async () => {
    const h = makeHarness({ chat: residentChat(2, 3), historyNavigation })
    const failed = Promise.resolve(false)
    h.loadHistoryUntil.mockReturnValue(failed)
    const { requests, ack, view } = openActivity(h, 0)
    await act(async () => { await failed })
    expect(h.loadHistoryUntil).toHaveBeenCalledExactlyOnceWith(0)
    expect(ack).not.toHaveBeenCalled()
    act(() => { requests.set({ seq: 15, nonce: 2 }) })
    expect(ack).toHaveBeenCalledOnce()
    act(() => { h.set({ chat: residentChat(1, 2, 3) }) })
    expect(view.getByRole('button', { name: '跳转到第 2 轮' }).getAttribute('aria-current')).toBe('true')
    expect(ack).toHaveBeenCalledOnce()
  })

  it('lets a newer rail selection supersede a pending activity jump', () => {
    const h = makeHarness({ chat: residentChat(2, 3), historyNavigation })
    const { ack, view } = openActivity(h, 1)
    const second = view.getByRole('button', { name: '跳转到第 2 轮' })
    fireEvent.click(second)
    act(() => { h.set({ chat: residentChat(1, 2, 3) }) })
    expect(second.getAttribute('aria-current')).toBe('true')
    expect(ack).not.toHaveBeenCalled()
  })

  it('renders turn process counts and toggles the collapsed state', () => {
    const setOpen = vi.fn()
    const chat = chatSnapshotFixture({ turnEnds: new Map([[1, 9]]) })
    const turn = chat.timeline.turns.get(1)
    if (turn === undefined) throw new Error('chat fixture lacks turn 1')
    const node: ChatNode<'turn-process'> = {
      key: 'turn-process:1',
      id: '1',
      kind: 'turn-process',
      target: 'chat',
      anchorSeq: 1,
      location: { kind: 'turn', turn },
      visibility: 'visible',
      data: {
        turn: 1,
        controlAnchorSeq: 1,
        processStartSeq: 1,
        messageCount: 2,
        toolCallCount: 1,
        subagentCount: 1,
        answerAnchorSeq: 9,
        answerStep: 1,
        inlineReasoning: false,
      },
    }
    const turnProcess = { foldable: true, hasContent: true, open: false, setOpen }
    const props: ChatNodeViewProps<'turn-process'> = {
      node,
      turnProcess,
      t,
      sessionId: SID,
      useSession: () => { throw new Error('unused') },
      useSessions: bindSnapshotSelector(sessionListStore()),
      useWorkspaces: emptyWorkspaces(),
      useProjection: () => undefined,
      useInput: () => { throw new Error('unused') },
      usePanelInfo: () => { throw new Error('unused') },
      useRemoteAccess: () => true,
      inputActions: {
        setDraft: () => {},
        addImages: () => true,
        removeImage: () => {},
        pruneImages: () => {},
        addDocuments: () => true,
        removeDocument: () => {},
        pruneDocuments: () => {},
        captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
        insertText: () => false,
        submit: () => {},
      },
      useTurnData: () => undefined,
      useDisclosure: () => ({ expanded: false, setExpanded: () => {}, toggle: () => {} }),
      useDisclosureReset: () => 0,
      openFile: () => {},
      inspectCall: () => {},
      forkAt: () => {},
      renderMessageImages: () => null,
      fileMentions: () => undefined,
    }
    const view = render(<TurnProcessNodeView {...props} />)
    const button = view.getByRole('button')
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.getAttribute('data-turn-process-tool-calls')).toBe('1')
    expect(button.getAttribute('data-turn-process-messages')).toBe('2')
    expect(button.getAttribute('data-turn-process-subagents')).toBe('1')
    fireEvent.click(button)
    expect(setOpen).toHaveBeenCalledWith(true)
  })

  it('keeps system prompt content hidden until its disclosure is opened', () => {
    const view = render(<SystemPromptRow text="system instructions" t={t} />)
    expect(view.queryByText('system instructions')).toBeNull()
    const row = view.getByRole('button', { name: '系统提示词' })
    expect(row.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(row)
    expect(view.getByText('system instructions')).toBeTruthy()
    expect(row.getAttribute('aria-expanded')).toBe('true')
  })

  it('folds a completed turn behind its process row unless the policy keeps turns expanded', () => {
    const chat = chatSnapshotFixture({
      nodes: [user(1, 'do it'), toolResult(2, 'a', 'bash', 1)],
      turnEnds: new Map([[1, 3]]),
    })
    const detailed = makeHarness({ chat })
    const folded = render(<detailed.ChatView {...detailed.props} />)
    const member = folded.getByTestId('tool-seat-a').closest('[data-turn-process-member]')
    expect(member?.hasAttribute('hidden')).toBe(true)
    folded.unmount()

    const verbose = makeHarness({ chat })
    verbose.props.presentation = {
      getSnapshot: () => presentationPolicyFor('verbose'),
      subscribe: () => () => {},
    }
    const expanded = render(<verbose.ChatView {...verbose.props} />)
    const shown = expanded.getByTestId('tool-seat-a').closest('[data-turn-process-member]')
    expect(shown).toBeNull()
    expanded.unmount()
  })

  /**
   * One completed Turn whose process window owns a reasoning member, a context
   * row, and a Tool call between the control row and the visible answer.
   * `turnEnds` toggles the durable end event (open → closed fold transition).
   */
  function foldedTurnChat(input: { turnEnds?: ReadonlyMap<number, number> } = {}) {
    const context: ContextMessageNode & { turn: number } = {
      kind: 'context', seq: 3, time: 3_000, turn: 1, source: null,
      content: [{ type: 'tool-addition', toolName: 'search' }, { type: 'tool-removal', toolName: 'old_search' }],
      producer: { role: 'inject', label: null },
      form: null,
    }
    const nodes: ConversationNode[] = [
      user(1, 'do it'),
      { kind: 'assistant', seq: 2, time: 2_000, turn: 1, step: 1, blocks: [{ kind: 'reasoning', text: 'weighed options' }] },
      context,
      toolResult(4, 'a', 'bash', 1),
      assistant(5, 'answer', 1),
    ]
    return chatSnapshotFixture({ nodes, turnEnds: input.turnEnds ?? new Map([[1, 6]]) })
  }

  it('folds inline reasoning without hiding the answer when the turn has no other process evidence', () => {
    const h = makeHarness({
      nodes: [user(1, 'Question'), {
        ...assistant(2, 'Answer'),
        blocks: [{ kind: 'reasoning', text: 'Review' }, { kind: 'text', text: 'Answer' }],
      }],
      turnEnds: new Map([[1, 3]]),
    })
    const view = render(<h.ChatView {...h.props} />)
    const toggle = view.getByRole('button', { name: '已完成' })
    expect(view.queryByRole('button', { name: '已完成分析' })).toBeNull()
    expect(view.getByText('Answer').closest('[hidden]')).toBeNull()
    fireEvent.click(toggle)
    const group = view.getByRole('button', { name: '已完成分析' })
    expect(group.getAttribute('aria-expanded')).toBe('true')
    expect(view.getByRole('button', { name: /思考/ })).toBeTruthy()
    fireEvent.click(group)
    expect(group.getAttribute('aria-expanded')).toBe('false')
    expect(view.queryByRole('button', { name: /思考/ })).toBeNull()
    fireEvent.click(toggle)
    expect(view.queryByRole('button', { name: '已完成分析' })).toBeNull()
    expect(view.queryByRole('button', { name: /思考/ })).toBeNull()
    expect(view.getByText('Answer').closest('[hidden]')).toBeNull()
  })

  it('collapses mounted child disclosures when the process window folds and reopens', () => {
    const h = makeHarness({ chat: foldedTurnChat() })
    const view = render(<h.ChatView {...h.props} />)
    // The member wrapper keeps the node mounted; `data-turn-process-member`
    // and `hidden` only exist while the window is folded.
    const memberOf = (id: string): HTMLElement | null =>
      view.getByTestId(id).closest('[data-turn-process-member]')
    const processRow = view.getByRole('button', { name: /已完成/ })
    expect(memberOf('tool-seat-a')?.hasAttribute('hidden')).toBe(true)
    fireEvent.click(processRow)
    expect(memberOf('tool-seat-a')).toBeNull()

    const groupTitle = view.container.querySelector('[data-step-process] [data-process-activity]') as HTMLElement
    expect(groupTitle.getAttribute('aria-expanded')).toBe('true')
    const reasoningRow = view.getByRole('button', { name: /思考/ })
    const contextRow = view.getByRole('button', { name: /工具已更新/ })
    const toolToggle = view.container.querySelector('[data-tool-disclosure="a"]') as HTMLElement
    fireEvent.click(reasoningRow)
    fireEvent.click(contextRow)
    fireEvent.click(toolToggle)
    expect(reasoningRow.getAttribute('aria-expanded')).toBe('true')
    expect(contextRow.getAttribute('aria-expanded')).toBe('true')
    expect(toolToggle.getAttribute('aria-expanded')).toBe('true')
    expect(view.container.querySelector('[class*="thinkBody"]')).not.toBeNull()
    expect(view.container.querySelector('[data-context-injection-body]')).not.toBeNull()

    fireEvent.click(view.getByRole('button', { name: /已完成/ }))
    expect(memberOf('tool-seat-a')?.hasAttribute('hidden')).toBe(true)
    // Folded nodes stay mounted (live updates) — only the disclosure state resets.
    expect(view.getByTestId('tool-seat-a')).toBeTruthy()

    fireEvent.click(view.getByRole('button', { name: /已完成/ }))
    expect(memberOf('tool-seat-a')).toBeNull()
    expect(reasoningRow.getAttribute('aria-expanded')).toBe('false')
    expect(contextRow.getAttribute('aria-expanded')).toBe('false')
    expect(view.container.querySelector('[data-tool-disclosure="a"]')?.getAttribute('aria-expanded')).toBe('false')
    expect(view.container.querySelector('[class*="thinkBody"]')).toBeNull()
    expect(view.container.querySelector('[data-context-injection-body]')).toBeNull()
  })

  it('collapses mounted child disclosures on the automatic completion fold', () => {
    const h = makeHarness({ chat: foldedTurnChat({ turnEnds: new Map() }), running: true })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByTestId('tool-seat-a').closest('[data-turn-process-member]')).toBeNull()

    const reasoningRow = view.getByRole('button', { name: /思考/ })
    const toolToggle = view.container.querySelector('[data-tool-disclosure="a"]') as HTMLElement
    fireEvent.click(reasoningRow)
    fireEvent.click(toolToggle)
    expect(reasoningRow.getAttribute('aria-expanded')).toBe('true')
    expect(toolToggle.getAttribute('aria-expanded')).toBe('true')

    act(() => { h.set({ chat: foldedTurnChat(), running: false }) })
    const member = view.getByTestId('tool-seat-a').closest('[data-turn-process-member]')
    expect(member?.hasAttribute('hidden')).toBe(true)

    fireEvent.click(view.getByRole('button', { name: /已完成/ }))
    expect(view.getByTestId('tool-seat-a').closest('[data-turn-process-member]')).toBeNull()
    expect(reasoningRow.getAttribute('aria-expanded')).toBe('false')
    expect(view.container.querySelector('[data-tool-disclosure="a"]')?.getAttribute('aria-expanded')).toBe('false')
    expect(view.container.querySelector('[class*="thinkBody"]')).toBeNull()
  })

  it('shows the completed-turn usage panels in Detailed and drops them in Compact', () => {
    const base = chatSnapshotFixture({
      nodes: [user(1, 'hi'), assistant(2, 'done', 1)],
      turnEnds: new Map([[1, 3]]),
    })
    const tailKey = base.order.find(key => key.includes('turn-tail'))
    if (tailKey === undefined) throw new Error('fixture produced no turn-tail node')
    const tail = base.nodes.get(tailKey)
    if (tail === undefined) throw new Error('turn-tail missing from the node store')
    const patched = {
      ...tail,
      data: {
        ...tail.data as Record<string, unknown>,
        tokenUsage: { uncachedInputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 0 },
      },
    } as typeof tail
    const nodes = {
      get: (key: string) => key === tailKey ? patched : base.nodes.get(key),
      values: base.nodes.values.bind(base.nodes),
    }
    const chat = { ...base, nodes }

    const detailed = makeHarness({ chat })
    const detailedView = render(<detailed.ChatView {...detailed.props} />)
    expect(detailedView.queryByText(/用量 /)).not.toBeNull()
    detailedView.unmount()

    performanceUsageMode = 'compact'
    const compact = makeHarness({ chat })
    const compactView = render(<compact.ChatView {...compact.props} />)
    expect(compactView.queryByText(/用量 /)).toBeNull()
    compactView.unmount()
  })
})

describe('Chat node rendering', () => {

  it('threads the injected file-mention vocabulary into the closing prose only', () => {
    const wrote = (seq: number, callId: string, path: string): ToolResultNode => ({
      ...toolResult(seq, callId, 'write'),
      callView: {
        card: 'diff', title: 'Write', diffs: [{ path, oldText: null, newText: 'x' }], locations: [{ path }],
      },
    })
    const h = makeHarness({
      nodes: [
        user(1, 'build it'),
        assistant(2, 'writing `report.html` now', 1),
        wrote(3, 'w', 'site/report.html'),
        assistant(4, 'Wrote `report.html`; `notes.md` untouched.', 1),
      ],
      turnEnds: new Map([[1, 4]]),
      openTurn: undefined,
    })
    // Stub provider mirroring the real service: only produced files resolve.
    h.props.fileMentions = owner => ({
      resolve: (value) => {
        if (value !== 'report.html') return undefined
        return {
          open: () => { void h.openFile(`for-seq-${String(owner.seq)}/site/report.html`) },
          label: '打开 site/report.html',
          title: 'site/report.html',
        }
      },
    })
    const view = render(<h.ChatView {...h.props} />)
    // Exactly one live mention: the closing message links, the mid-turn
    // narration stays inert code, and the unknown file resolves to nothing.
    const mentions = view.container.querySelectorAll('code button')
    expect(mentions).toHaveLength(1)
    const mention = view.getByRole('button', { name: '打开 site/report.html' })
    expect(mention.getAttribute('title')).toBe('site/report.html')
    fireEvent.click(mention)
    // The vocabulary was built from the closing message's own owner currency.
    expect(h.openFile).toHaveBeenCalledWith('for-seq-4/site/report.html')
  })

  it('formatRunDuration localizes units and floors partial seconds', () => {
    const t = makeTranslate(zh, commonZh)
    expect(formatRunDuration(0, t)).toBe('0秒')
    expect(formatRunDuration(-500, t)).toBe('0秒')
    expect(formatRunDuration(15_999, t)).toBe('15秒')
    expect(formatRunDuration(125_000, t)).toBe('2分5秒')
    // The hour rolls at exactly 3600s, never at 60 displayed minutes.
    expect(formatRunDuration(3_599_999, t)).toBe('59分59秒')
    expect(formatRunDuration(3_600_000, t)).toBe('1小时0分0秒')
    expect(formatRunDuration(3_903_000, t)).toBe('1小时5分3秒')
    expect(formatRunDuration(7_261_000, t)).toBe('2小时1分1秒')
  })

  it('formatRunDuration uses the English hour units', () => {
    const t = makeTranslate(en, commonEn)
    expect(formatRunDuration(3_903_000, t)).toBe('1h 5m 3s')
  })

})

describe('Chat resource failures', () => {
  const prompt = { ...user(2, '  原始请求\n  第二行', { kind: 'user' }), turn: 1 }
  const entry = { id: SID, displayTitle: 'Session', running: false, blank: false, updatedAt: 1 }
  const empty: InputState = { draft: '', draftRev: 7, phase: 'plain', imageIds: [], documentIds: [], occurrences: [], queue: [] }
  const failure = (code = 'RESOURCE_SESSION_BUSY') => ({ ...turnError(8, code, 'private coordinator details'), step: 1 })

  function showFailure(code?: string, init?: Partial<ConversationSnapshot>) {
    const sessions = sessionListStore({ ids: [SID], byId: { [SID]: entry }, current: SID })
    const input = createSnapshotStore(empty)
    const h = makeHarness({
      nodes: [prompt, failure(code)],
      turnTimings: new Map([[1, { startTime: 1_000 }]]),
      turnEnds: new Map([[1, 8]]),
      ...init,
    }, { useSessions: bindSnapshotSelector(sessions), useInput: bindSnapshotSelector(input) })
    const insert = vi.spyOn(h.props.inputActions, 'insertText').mockReturnValue(true)
    const submit = vi.spyOn(h.props.inputActions, 'submit')
    const view = render(<h.ChatView {...h.props} />)
    return { ...view, ...h, sessions, input, insert, submit }
  }

  it.each([
    ['RESOURCE_SESSION_BUSY', '上级会话仍有模型调用', true],
    ['RESOURCE_PREVIOUS_UNCERTAIN', '上级会话中有模型调用尚未确认结束', false],
    ['RESOURCE_HOST_PRESSURE', '服务器资源紧张', true],
    ['RESOURCE_QUEUE_FULL', '服务器的资源队列', true],
    ['RESOURCE_USER_QUEUE_FULL', '你的资源队列', true],
    ['RESOURCE_PROJECT_QUEUE_FULL', '当前项目的资源队列', true],
    ['RESOURCE_QUEUE_BYTES_FULL', '排队请求的总大小', true],
    ['RESOURCE_RUNTIME_QUEUE_FULL', '当前运行环境的资源队列', true],
    ['RESOURCE_AUTHORITY_UNAVAILABLE', '重新登录', false],
    ['RESOURCE_ADMISSION_TIMEOUT', '等待分配资源超时', true],
    ['RESOURCE_DATABASE_BUSY', '数据库连接池', true],
    ['RESOURCE_ACCOUNTING_UNCONFIRMED', '自动核对', false],
    ['RESOURCE_ACCOUNTING_FAILED', '核对失败', false],
    ['RESOURCE_ADMISSION_UNCERTAIN', '本次资源申请的结果尚未确认', false],
    ['RESOURCE_ADMISSION_EXPIRED', '时间已超过上限', true],
    ['RESOURCE_BUDGET_UNAVAILABLE', '运行环境可能正在重启', true],
    ['RESOURCE_ADMISSION_REFUSED', '资源申请被拒绝', false],
    ['RESOURCE_METADATA_TOO_LARGE', '请求大小限制', false],
  ] as const)('shows localized guidance and a safe action for %s', (code, guidance, restore) => {
    const view = showFailure(code)
    expect(view.container.textContent).toContain(guidance)
    expect(view.container.textContent).not.toContain('private coordinator details')
    expect(view.getByText(code)).toBeTruthy()
    expect(view.getByRole('button', { name: '复制诊断信息' })).toBeTruthy()
    expect(view.queryByRole('button', { name: '填回原消息' }) !== null).toBe(restore)
  })

  it('only inserts the original text at the observed empty draft revision', () => {
    const h = showFailure()
    fireEvent.click(h.getByRole('button', { name: '填回原消息' }))
    expect(h.insert).toHaveBeenCalledWith('  原始请求\n  第二行', { draftRev: 7, start: 0, end: 0 }, { onlyIfEmpty: true })
    expect(h.submit).not.toHaveBeenCalled()
    for (const draft of [
      { ...empty, draft: 'existing' }, { ...empty, phase: 'submitting' as const },
      { ...empty, imageIds: ['image' as InputState['imageIds'][number]] },
      { ...empty, documentIds: ['doc' as InputState['documentIds'][number]] },
    ]) {
      act(() => { h.input.set(draft) })
      expect(h.queryByText('填回原消息')).toBeNull()
    }
    act(() => { h.input.set({ ...empty, draftRev: 10 }) })
    expect(h.getByText('填回原消息')).toBeTruthy()
    act(() => { h.sessions.update((state) => { state.current = undefined }) })
    expect(h.queryByText('填回原消息')).toBeNull()
    act(() => { h.sessions.update((state) => {
      state.current = SID
      state.byId[SID] = { ...entry, executionRestriction: 'recovery-read-only' }
    }) })
    expect(h.queryByText('填回原消息')).toBeNull()
  })

  it('reports an intervening edit without falling back to replacement or submission', () => {
    const h = showFailure()
    h.insert.mockReturnValue(false)
    fireEvent.click(h.getByText('填回原消息'))
    expect(h.getByRole('alert').textContent).toContain('已保留当前草稿')
    expect(h.submit).not.toHaveBeenCalled()
  })

  it('keeps diagnostics available without replaying busy or historical turns', () => {
    const h = showFailure()
    act(() => { h.set({ nodes: [] }) })
    expect(h.queryByText('填回原消息')).toBeNull()
    act(() => { h.set({ nodes: [prompt, failure()], running: true }) })
    expect(h.queryByText('填回原消息')).toBeNull()
    act(() => { h.set({ running: false, nodes: [prompt, failure(), command({ seq: 10 })] }) })
    expect(h.queryByText('填回原消息')).toBeNull()
    act(() => { h.set({
      running: false, nodes: [prompt, failure(), assistant(12, 'next', 2)], turnEnds: new Map([[1, 8], [2, 13]]),
    }) })
    expect(h.queryByText('填回原消息')).toBeNull()
    expect(h.getByText('复制诊断信息')).toBeTruthy()
  })

  it('asks the user to review actions for incomplete history, multiple steps, tools or non-plain messages', () => {
    const h = showFailure()
    for (const nodes of [
      [failure()],
      [prompt, { ...failure(), step: 2 }],
      [prompt, toolResult(5, 'call', 'bash', 1), failure()],
      [prompt, assistant(4, 'sent'), failure()],
      [prompt, { ...prompt, seq: 3 }, failure()],
      [{ ...prompt, source: { kind: 'user', participant: { displayName: 'Alex' } } }, failure()],
      [{ ...prompt, source: { kind: 'user', documents: [{ docId: 'document' }] } }, failure()],
      [{ ...prompt, content: [...prompt.content, { type: 'text' as const, text: 'document' }] }, failure()],
      ...['/plan now', 'inspect @file', 'sk-' + 'abc123'.repeat(7)].map(text =>
        [{ ...prompt, ...user(2, text, { kind: 'user' }) }, failure()]),
    ]) {
      act(() => { h.set({ nodes }) })
      expect(h.queryByText('填回原消息')).toBeNull()
      expect(h.getByText(/避免重复执行/)).toBeTruthy()
    }
  })

  it('copies only the stable code, UTC time and turn coordinates and reports denied clipboard writes', async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const h = showFailure()
    const copy = h.getByRole('button', { name: '复制诊断信息' })
    await act(async () => { fireEvent.click(copy) })
    expect(h.getByText('复制失败')).toBeTruthy()
    vi.useFakeTimers()
    try {
      await act(async () => { fireEvent.click(copy) })
      expect(h.getByText('复制成功')).toBeTruthy()
      act(() => { vi.advanceTimersByTime(4_000) })
      expect(h.queryByText('复制成功')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
    expect(writeText).toHaveBeenCalledWith(JSON.stringify({
      code: 'RESOURCE_SESSION_BUSY', time: '1970-01-01T00:00:08.000Z', turn: 1, step: 1,
    }))
  })

  it('uses the same guidance in the automatic retry disclosure without manual retry controls', () => {
    const attempt = { ...retry(3), failure: { code: 'RESOURCE_DATABASE_BUSY', message: 'private coordinator details' } }
    const h = makeHarness({ nodes: [prompt, attempt] }, { t: makeTranslate(en, commonEn) })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.container.textContent).toContain('The resource database is busy')
    expect(view.container.textContent).not.toContain(attempt.failure.message)
    expect(view.queryByText('Restore message')).toBeNull()
  })
})

describe('ChatView', () => {
  it('hands a windowless tool result to the Tool seat with an empty tool name', () => {
    const h = makeHarness({
      nodes: [{ ...toolResult(3, 'w1'), call: null }],
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByTestId('tool-seat-w1')).toBeTruthy()
    expect(h.toolOwners[0]).toMatchObject({ callId: 'w1', toolName: '' })
  })

  it('prepend keeps the reader\'s latest pending-request scroll position anchored', () => {
    const h = makeHarness({ nodes: [user(9, 'first visible'), user(10, 'next visible')], hasMore: true })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    const first = view.container.querySelector('[data-chat-flow-key="fixture:user:9"]') as HTMLDivElement
    const next = view.container.querySelector('[data-chat-flow-key="fixture:user:10"]') as HTMLDivElement
    let firstTop = 100
    let nextTop = 300
    vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(
      () => ({ top: 0, bottom: 200 } as DOMRect),
    )
    vi.spyOn(first, 'getBoundingClientRect').mockImplementation(
      () => ({ top: firstTop, bottom: firstTop + 40 } as DOMRect),
    )
    vi.spyOn(next, 'getBoundingClientRect').mockImplementation(
      () => ({ top: nextTop, bottom: nextTop + 40 } as DOMRect),
    )
    Object.defineProperty(scroller, 'scrollHeight', { value: 800, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 200, writable: true })
    readerScroll(scroller, 50)
    fireEvent.click(view.getByText('加载更早'))
    // The reader moves after the request starts; this, not the click-time
    // row, is the intent the arriving page must preserve.
    firstTop = -200
    nextTop = 60
    readerScroll(scroller, 90)
    Object.defineProperty(scroller, 'scrollHeight', { value: 1300, writable: true })
    nextTop = 560
    act(() => { h.set({ nodes: [assistant(2, 'older'), user(9, 'first visible'), user(10, 'next visible')] }) })
    expect(scroller.scrollTop).toBe(590) // latest 90 + the anchored row's 500px prepend shift
  })

  it('preserves the same reader anchor across successive live-history prepends', () => {
    const h = makeHarness({ nodes: [user(9, '当前')], hasMore: true })
    const view = render(<h.ChatView {...h.props} />)
    const { scroller, prepend } = installPrependMetrics(view.container, 9)
    readerScroll(scroller, 80)
    act(() => { h.set({ loadingOlder: true, historyWindowMode: 'expanding' }) })
    prepend(300)
    act(() => { h.set({ nodes: [user(5, '较早'), user(9, '当前')] }) })
    expect(scroller.scrollTop).toBe(380)
    prepend(300)
    act(() => { h.set({ nodes: [user(1, '更早'), user(5, '较早'), user(9, '当前')], loadingOlder: false }) })
    expect(scroller.scrollTop).toBe(680)
  })

  it('renders the fixture main line as independently keyed business nodes', () => {
    const h = makeHarness({
      nodes: [user(1, 'do the thing'), assistant(2, 'running tools'), toolResult(3, 'a'), toolResult(4, 'b')],
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText('do the thing')).toBeTruthy()
    expect(view.getByText('running tools')).toBeTruthy()
    expect(view.getByTestId('tool-seat-a').textContent).toBe('bash:a')
    expect(view.getByTestId('tool-seat-b').textContent).toBe('bash:b')
    expect([...view.container.querySelectorAll('[data-chat-flow-key]')].map(row => ({
      key: row.getAttribute('data-chat-flow-key'),
      kind: row.getAttribute('data-chat-flow-kind'),
    }))).toEqual([
      { key: 'fixture:user:1', kind: 'user' },
      { key: 'fixture:turn-process:1', kind: 'turn-process' },
      { key: 'fixture:assistant:2', kind: 'assistant-step' },
      { key: 'process:fixture:tool:a:', kind: null },
      { key: 'fixture:tool:a', kind: 'tool-call' },
      { key: 'fixture:tool:b', kind: 'tool-call' },
    ])
    expect([...view.container.querySelectorAll('[data-chat-call-id]')].map(row => row.getAttribute('data-chat-call-id')))
      .toEqual(['a', 'b'])
    expect([...view.container.querySelectorAll('[data-chat-anchor-key]')].map(row => row.getAttribute('data-chat-anchor-key')))
      .toEqual([
        'fixture:user:1', 'fixture:turn-process:1', 'fixture:assistant:2',
        'group:process:fixture:tool:a:', 'fixture:tool:a', 'call:a', 'fixture:tool:b', 'call:b',
      ])
  })

  it('renders Host-pending steering at the flow tail and hands off to the durable node', () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    const pending = {
      id: 'steer-occurrence' as never,
      messageId: 'steer-message' as never,
      placement: 'steering' as const,
      content: [{ type: 'text' as const, text: 'interrupt now' }],
      preview: 'interrupt now',
      text: 'interrupt now',
    }
    const queued = {
      id: 'queued-occurrence' as never,
      messageId: 'queued-message' as never,
      placement: 'queued' as const,
      content: [{ type: 'text' as const, text: 'later' }],
      preview: 'later',
      text: 'later',
    }
    const h = makeHarness({ nodes: [assistant(1, 'working')], queue: [queued, pending], running: true })
    const view = render(<h.ChatView {...h.props} />)

    expect(view.getByText('interrupt now').closest('[data-pending-steering]')).not.toBeNull()
    expect(view.queryByText('later')).toBeNull()
    const pendingBubble = view.getByText('interrupt now').closest('[data-pending-steering]')
    expect(pendingBubble).not.toBeNull()
    fireEvent.click(within(pendingBubble as HTMLElement).getByRole('button', { name: '复制' }))
    expect(writeText).toHaveBeenCalledWith('interrupt now')
    expect(within(pendingBubble as HTMLElement).queryByRole('button', { name: '在新对话中分支' })).toBeNull()
    expect(view.getByRole('status').compareDocumentPosition(view.getByText('interrupt now'))
      & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)

    act(() => {
      h.set({
        queue: [queued],
        nodes: [
          assistant(1, 'working'),
          {
            kind: 'steering', messageId: pending.messageId,
            seq: 2, time: 2_000,
            content: [{ type: 'text', text: 'interrupt now' }], source: null,
          },
        ],
      })
    })
    expect(view.getAllByText('interrupt now')).toHaveLength(1)
    expect(view.container.querySelector('[data-pending-steering]')).toBeNull()
    // Only the durable steering bubble: the turn is still running, so its
    // assistant narration owns no footer yet, and a steering bubble never
    // carries a branch action.
    expect(view.getAllByRole('button', { name: '复制' })).toHaveLength(1)
    const durableBubble = view.getByText('interrupt now').closest('[class*="userRow"]') as HTMLElement
    expect(within(durableBubble).queryByRole('button', { name: '在新对话中分支' })).toBeNull()

    act(() => {
      h.set({ running: false, turnEnds: new Map([[1, 3]]) })
    })
    // The Turn Tail belongs to the closed Turn, independently of a later
    // steering bubble's placement in the Chat list, and the branch action
    // hands the Host the recorded turn/end seq it cuts at.
    const branchButtons = view.getAllByRole('button', { name: '在新对话中分支' })
    expect(branchButtons).toHaveLength(1)
    expect(branchButtons[0]!.getAttribute('aria-disabled')).toBeNull()
    fireEvent.click(branchButtons[0]!)
    expect(h.forkAt).toHaveBeenCalledWith(3)
  })

  it.each(['MESSAGE', 'NEW_TASK'] as const)('shows only the %s body in pending and loaded messages and turn previews', (kind) => {
    const rpcId = RpcId(`thread-message-${kind}-delivery`)
    const header = '【来自其他对话】Message'
    const text = 'Check the build'
    const content = [{ type: 'text', text: header }, { type: 'text', text }] as const
    const label = kind === 'MESSAGE' ? zh['message.fromAgent'] : zh['message.fromChat']
    const h = makeHarness({ queue: [{
      id: 'pending' as never, messageId: 'message' as never, placement: 'steering', content, rpcId, preview: text, text: null,
    }] })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText(label)).toBeTruthy()
    expect(view.getByText(text)).toBeTruthy()
    expect(view.container.textContent).not.toContain(header)

    const first = { ...user(1, 'First'), turn: 1 }
    const next = { ...user(11, text, { kind: 'user', rpcId }), turn: 2, content }
    const chat = chatSnapshotFixture({ nodes: [first, next], turnStarts: new Map([[1, 0], [2, 10]]) })
    act(() => { h.set({ queue: [], chat: new ChatSnapshotBuilder().replace({ nodes: chat.nodes.values(), timeline: chat.timeline }) }) })
    expect(view.getByText(label)).toBeTruthy()
    expect(view.getByText(text)).toBeTruthy()
    fireEvent.focus(view.getByRole('button', { name: '跳转到第 2 轮' }))
    expect(view.getByRole('tooltip').textContent).toBe(text)
    expect(view.container.textContent).not.toContain(header)
  })

  it('keeps a later pending occurrence visible when it reuses a durable MessageId', () => {
    const pending = {
      id: 'steer-occurrence-later' as never,
      messageId: 'shared-steer-message' as never,
      placement: 'steering' as const,
      content: [{ type: 'text' as const, text: 'same steering' }],
      preview: 'same steering',
      text: 'same steering',
    }
    const h = makeHarness({
      queue: [pending],
      nodes: [{
        kind: 'user', seq: 2, time: 2_000,
        content: pending.content, source: null,
      }],
      running: true,
    })
    const view = render(<h.ChatView {...h.props} />)

    expect(view.getAllByText('same steering')).toHaveLength(2)
    expect(view.container.querySelectorAll('[data-pending-steering]')).toHaveLength(1)
  })

  it('renders a pending submission once and hides it when the durable rpcId arrives', () => {
    const requestId = RpcId('pending-chat')
    const submission = {
      requestId, placement: 'transcript' as const, time: 1_700_000_000_000, text: 'pending prompt', images: [],
    }
    const h = makeHarness({ pendingSubmissions: [submission] })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getAllByText('pending prompt')).toHaveLength(1)
    expect(view.getByRole('status').textContent).toBe('发送中…')

    act(() => { h.set({ pendingSubmissions: [{ ...submission, received: true }] }) })
    expect(view.getByRole('status').textContent).toBe('电脑已收到')
    expect(view.getAllByText('pending prompt')).toHaveLength(1)

    act(() => {
      h.set({ nodes: [user(1, 'pending prompt', { kind: 'user', rpcId: requestId })] })
    })
    expect(view.getAllByText('pending prompt')).toHaveLength(1)
    expect(view.queryByText('电脑已收到')).toBeNull()
  })

  it('keeps queued submission echoes out of Chat while retaining transcript and steering placements', () => {
    const h = makeHarness({
      pendingSubmissions: [
        { requestId: RpcId('queued-echo'), placement: 'queued', time: 1, text: 'queued echo', images: [] },
        { requestId: RpcId('steering-echo'), placement: 'steering', time: 2, text: 'steering echo', images: [] },
        { requestId: RpcId('transcript-echo'), placement: 'transcript', time: 3, text: 'transcript echo', images: [] },
      ],
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.queryByText('queued echo')).toBeNull()
    expect(view.getByText('steering echo')).toBeTruthy()
    expect(view.getByText('transcript echo')).toBeTruthy()
    expect(view.container.querySelectorAll('[data-pending-steering]')).toHaveLength(1)
  })

  it('keeps a transcript echo mounted while the Host queue still holds its row', () => {
    const requestId = RpcId('queued-transcript')
    const h = makeHarness({
      queue: [{
        id: 'occ-q' as never, messageId: 'msg-q' as never,
        placement: 'queued' as const, rpcId: requestId,
        content: [{ type: 'text' as const, text: '排在队列里' }],
        preview: '排在队列里', text: '排在队列里',
      }],
      pendingSubmissions: [{
        requestId, placement: 'transcript', time: 1, text: '排在队列里', images: [],
      }],
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getAllByText('排在队列里')).toHaveLength(1)
  })

  it('suppresses a Host steering row while the local echo for its rpcId still renders', () => {
    const requestId = RpcId('steer-echo-held')
    const h = makeHarness({
      queue: [{
        id: 'occ-s' as never, messageId: 'msg-s' as never,
        placement: 'steering' as const, rpcId: requestId,
        content: [{ type: 'text' as const, text: '插队一句' }],
        preview: '插队一句', text: '插队一句',
      }],
      pendingSubmissions: [{
        requestId, placement: 'steering', time: 1, text: '插队一句', images: [],
      }],
      running: true,
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getAllByText('插队一句')).toHaveLength(1)
    expect(view.container.querySelectorAll('[data-pending-steering]')).toHaveLength(1)
  })

  it('animates only the latest unresolved model retry', () => {
    const retryNode = retry(2)
    const nextRetry = { ...retry(3), turn: 2, retry: 2 }
    const context = {
      kind: 'context', seq: 4, time: 4_000, content: [], source: null,
      producer: { role: 'inject', label: null },
      form: null,
    } as const satisfies ConversationNode
    const h = makeHarness({ nodes: [user(1, 'try'), retryNode], running: true })
    const view = render(<h.ChatView {...h.props} />)
    const disclosure = view.container.querySelector('details') as HTMLDetailsElement
    expect(disclosure.dataset.active).toBe('true')
    expect(within(disclosure).getByRole('status').textContent).toBe('正在重试模型请求（1/2） · 1s')

    act(() => {
      h.set({ nodes: [user(1, 'try'), nextRetry] })
    })
    expect(within(disclosure).getAllByRole('status')).toHaveLength(1)
    expect(view.container.querySelector('details')).toBe(disclosure)
    expect(within(disclosure).getByRole('status').textContent).toBe('正在重试模型请求（2/2） · 1s')

    act(() => {
      h.set({
        nodes: [
          user(1, 'try'),
          { ...nextRetry, retryState: 'started' },
          context,
          assistant(5, 'done'),
        ],
        running: false,
      })
    })
    expect(disclosure.dataset.active).toBeUndefined()
    expect(within(disclosure).getByRole('status').textContent).toBe('已重试模型请求（2/2） · 1s')

    act(() => {
      h.set({ nodes: [user(1, 'try'), { ...retry(6), retryState: 'cancelled' }], running: true })
    })
    const cancelledDisclosure = view.container.querySelector('details') as HTMLDetailsElement
    expect(cancelledDisclosure.dataset.active).toBeUndefined()
    expect(within(cancelledDisclosure).getByRole('status').textContent).toContain('重试已取消')
  })

  it('renders terminal turn failures inline with their durable message and optional code', () => {
    const h = makeHarness({ nodes: [user(1, 'try'), turnError(2, 'AUTH'), turnError(3)] })
    const view = render(<h.ChatView {...h.props} />)
    const statuses = view.getAllByRole('status')
    expect(statuses.map(status => status.textContent)).toEqual([
      '本轮运行失败 API key is invalidAUTH',
      '本轮运行失败 plugin exploded',
    ])
  })

  it('localizes Gateway permission stops without losing the queued input notice or rewriting other failures', () => {
    const stop = 'Gateway execution authority was revoked or could not be verified.'
    const h = makeHarness({ nodes: [
      turnError(2, undefined, stop),
      turnError(3, undefined, stop + ' Remaining queued input is kept. Send a new message to continue.'),
      turnError(4, 'OTHER', stop),
    ] })
    const view = render(<h.ChatView {...h.props} />)
    const statuses = view.getAllByRole('status')
    expect(statuses[0]?.textContent).toContain('操作权限已撤销或暂时无法核实，请先检查权限和任务进度')
    expect(statuses[1]?.textContent).toContain('排队中的消息已保留')
    expect(statuses[2]?.textContent).toContain(stop)
  })

  it('replaces persistence internals with retry guidance and hides UNKNOWN', () => {
    const h = makeHarness({ nodes: [turnError(
      2,
      'UNKNOWN',
      'Gateway session persistence returned invalid JSON: Unexpected token in "internal error"',
    )] })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getAllByRole('status').map(status => status.textContent)).toEqual([
      '本轮运行失败 会话暂时无法保存，请稍后重试；如果问题持续，请联系管理员。',
    ])
    expect(view.queryByText('UNKNOWN')).toBeNull()
  })

  it('renders the max-tokens notice with localized guidance, distinct from turn errors', () => {
    const h = makeHarness({ nodes: [user(1, 'try'), assistant(2, 'truncated'), turnMaxTokens(3)] })
    const view = render(<h.ChatView {...h.props} />)
    const statuses = view.getAllByRole('status')
    expect(statuses.map(status => status.textContent)).toEqual([
      '已达到输出 token 上限回答被截断，已有输出保留在对话中。发送“继续”可让模型接着输出。',
    ])
    expect(view.queryByText('本轮运行失败')).toBeNull()
  })

  it('hands the trajectory callback to the Tool seat', () => {
    const h = makeHarness({
      nodes: [toolResult(3, 'a')],
    })
    render(<h.ChatView {...h.props} />)
    expect(h.toolOwners[0]?.inspectCall).toBe(h.inspectCall)
  })

  it('shows assistant IconActions only on the last content message of each turn', () => {
    const h = makeHarness({
      nodes: [
        user(1, 'hi'),
        assistant(2, 'mid-turn text'),
        toolResult(3, 'a'),
        assistant(4, 'final answer'),
        user(5, 'next'),
        assistant(6, 'second turn', 2),
      ],
      turnEnds: new Map([[1, 4], [2, 6]]),
      openTurn: undefined,
    })
    const view = render(<h.ChatView {...h.props} />)
    // Branch renders only under assistant answers; user bubbles keep copy alone.
    expect(view.getAllByRole('button', { name: '复制' })).toHaveLength(4)
    const branchButtons = view.getAllByRole('button', { name: '在新对话中分支' })
    expect(branchButtons).toHaveLength(2)
    expect(branchButtons.map(button => button.getAttribute('aria-disabled'))).toEqual([null, null])
  })

  it('withholds assistant IconActions while the turn is still running', () => {
    const h = makeHarness({
      running: true,
      runningCalls: [runningCall('a')],
      nodes: [
        user(1, 'first'),
        assistant(2, 'previous answer', 1),
        user(4, 'second'),
        assistant(5, 'mid-turn text', 2),
      ],
      // Boundary seqs follow the log: a turn/end is strictly after its own nodes.
      turnEnds: new Map([[1, 3]]),
      openTurn: undefined,
    })
    const view = render(<h.ChatView {...h.props} />)
    // 2 user + the settled turn-1 tail, which keeps its seat while a later
    // turn runs; turn 2's narration stays chrome-free while its tool runs, so
    // the footer never appears and then moves.
    expect(view.getAllByRole('button', { name: '复制' })).toHaveLength(3)
    expect(view.getByText('mid-turn text')).toBeTruthy()
    // turn/end lands: the same node becomes the settled answer and takes the seat.
    act(() => { h.set({ running: false, runningCalls: [], turnEnds: new Map([[1, 3], [2, 6]]) }) })
    expect(view.getAllByRole('button', { name: '复制' })).toHaveLength(4)
  })

  it('the actions-owning assistant footer shows the turn run time', () => {
    const h = makeHarness({
      nodes: [
        user(1, 'hi'), // time 1_000
        assistant(2, 'mid-turn text'),
        assistant(16, 'final answer'),
        toolResult(18, 'trailing'),
      ],
      turnTimings: new Map([[1, { startTime: 1_000, endTime: 20_000 }]]),
      turnEnds: new Map([[1, 20]]),
      openTurn: undefined,
    })
    const view = render(<h.ChatView {...h.props} />)
    // The exact turn/end includes trailing tool activity after the final text.
    expect(view.getAllByText(/用时 19秒/)).toHaveLength(1)
  })

  it('the settled footer appends first-step ttft and turn decode throughput', () => {
    const first: AssistantMessageNode = {
      kind: 'assistant', seq: 2, time: 2_000, turn: 1, step: 1, blocks: [{ kind: 'text', text: 'mid' }],
      timing: { stepStartTime: 1_000, firstTokenTime: 2_200, completedTime: 5_200 },
      usage: { outputTokens: 40 },
    }
    const second: AssistantMessageNode = {
      kind: 'assistant', seq: 16, time: 16_000, turn: 1, step: 2, blocks: [{ kind: 'text', text: 'final' }],
      timing: { stepStartTime: 10_000, firstTokenTime: 10_200, completedTime: 12_200 },
      usage: { outputTokens: 60 },
    }
    const h = makeHarness({
      nodes: [user(1, 'hi'), first, second],
      turnTimings: new Map([[1, { startTime: 1_000, endTime: 20_000 }]]),
      turnEnds: new Map([[1, 20]]),
      openTurn: undefined,
    })
    const view = render(<h.ChatView {...h.props} />)
    // First-step ttft (1.2s) plus 100 tokens over 5s of decode.
    expect(view.getByRole('button', { name: '用时 19秒' })).toBeTruthy()
    const time = view.getByRole('button', { name: '用时 19秒' })
    fireEvent.click(time)
    const dialog = view.getByRole('dialog', { name: '本轮用时和速度' })
    expect(dialog.textContent).toContain('首 token 用时（TTFT）1.2秒')
    expect(dialog.textContent).toContain('20 tok/s')
  })

  it('withholds ttft and throughput while the turn is still running', () => {
    const settled: AssistantMessageNode = {
      kind: 'assistant', seq: 2, time: 2_000, turn: 1, step: 1, blocks: [{ kind: 'text', text: 'answer' }],
      timing: { stepStartTime: 1_000, firstTokenTime: 1_500, completedTime: 2_000 },
      usage: { outputTokens: 10 },
    }
    const h = makeHarness({
      nodes: [user(1, 'hi'), settled],
      turnTimings: new Map([[1, { startTime: 1_000 }]]),
      turnEnds: new Map(),
      openTurn: undefined,
      running: true,
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.queryByText(/首 token|tok\/s/)).toBeNull()
  })

  it('opens sent file references and offers a dismissible skill preview', async () => {
    const message: UserMessageNode & Pick<ChatNode<'user'>['data'], 'skillNames'> = {
      ...user(1, '@"notes a.md" /review'), skillNames: ['review'],
    }
    const h = makeHarness({ nodes: [message] })
    const view = render(<h.ChatView {...h.props} />)
    await act(async () => { fireEvent.click(view.getByRole('button', { name: 'notes a.md' })) })
    expect(h.openFile).toHaveBeenCalledWith('notes a.md')
    fireEvent.click(view.getByRole('button', { name: '/review' }))
    const preview = screen.getByRole('dialog', { name: '/review' })
    expect(preview.textContent).toContain('技能预览不可用。')
    fireEvent.click(within(preview).getByRole('button', { name: '关闭' }))
    expect(screen.queryByRole('dialog', { name: '/review' })).toBeNull()
  })

  it('labels a project user bubble with the participant display name', () => {
    const h = makeHarness({
      nodes: [user(1, 'hello from lin', {
        kind: 'user',
        participant: {
          userId: 7, username: 'lin', displayName: 'Lin', role: 'user',
          scope: { kind: 'project', projectId: 9, projectName: 'Payments', mode: 'rw' },
        },
      })],
    })
    const view = render(<h.ChatView {...h.props} />)
    const sender = view.getByText('Lin').closest('[data-message-sender]')
    expect(sender).not.toBeNull()
    expect(sender!.textContent).toBe('Lin')
    expect(view.getByText('hello from lin')).toBeTruthy()
  })

  it('appends the admin role to an administrator sender', () => {
    const h = makeHarness({
      nodes: [user(1, 'approve this', {
        kind: 'user',
        participant: {
          userId: 1, username: 'root', displayName: 'Root', role: 'admin',
          scope: { kind: 'project', projectId: 9, projectName: 'Payments', mode: 'rw' },
        },
      })],
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText('Root').closest('[data-message-sender]')!.textContent).toBe('Root管理员')
  })

  it('omits a sender label when the source has no participant', () => {
    const h = makeHarness({ nodes: [user(1, 'personal prompt')] })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.container.querySelector('[data-message-sender]')).toBeNull()
    expect(view.getByText('personal prompt')).toBeTruthy()
  })

  it('labels a durable steering bubble from the same participant source', () => {
    const h = makeHarness({
      nodes: [{
        kind: 'steering',
        messageId: 'steer-1' as never,
        seq: 2,
        time: 2_000,
        content: [{ type: 'text', text: 'change course' }],
        source: {
          kind: 'user',
          participant: {
            userId: 8, username: 'zhou', displayName: 'Zhou', role: 'user',
            scope: { kind: 'project', projectId: 9, projectName: 'Payments', mode: 'rw' },
          },
        },
      }],
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText('Zhou').closest('[data-message-sender]')).not.toBeNull()
    expect(view.getByText('change course')).toBeTruthy()
  })

  it('user and assistant message containers scope the hover-revealed time chrome', () => {
    const h = makeHarness({
      nodes: [user(1, 'hi'), assistant(2, 'answer')],
      turnTimings: new Map([[1, { startTime: 1_000, endTime: 2_000 }]]),
      turnEnds: new Map([[1, 2]]),
      openTurn: undefined,
    })
    const view = render(<h.ChatView {...h.props} />)
    // The user row keeps its time hover scope; the settled assistant tail now
    // owns the upstream recency reveal attribute for its action row.
    expect(view.container.querySelectorAll('[data-time-hover-root]')).toHaveLength(1)
    expect(view.container.querySelectorAll('[data-actions-reveal]')).toHaveLength(1)
  })

  it('the run-time label is withheld when the turn start is outside the window', () => {
    const h = makeHarness({
      nodes: [assistant(16, 'tail without trigger')],
      turnEnds: new Map([[1, 16]]),
      openTurn: undefined,
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.queryByText(/用时/)).toBeNull()
  })

  it('enables fork only on the finalized assistant at the completed transcript tail', () => {
    const h = makeHarness({
      nodes: [user(1, 'question'), assistant(2, 'answer')],
      turnEnds: new Map([[1, 3]]),
      openTurn: undefined,
    })
    const view = render(<h.ChatView {...h.props} />)
    // The user bubble offers no branch; the settled answer's is live, and the
    // action hands the Host the recorded turn/end seq it cuts at.
    const buttons = view.getAllByRole('button', { name: '在新对话中分支' })
    expect(buttons).toHaveLength(1)
    expect(buttons[0]!.getAttribute('aria-disabled')).toBeNull()
    fireEvent.click(buttons[0]!)
    expect(h.forkAt.mock.calls).toEqual([[3]])
  })

  it('anchors the completed-Turn footer after a later steering Node, actions hover-only', () => {
    const h = makeHarness({
      nodes: [user(1, 'question'), assistant(2, 'answer'), steering(3, 'change direction', 1)],
      turnEnds: new Map([[1, 4]]),
      openTurn: undefined,
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText('change direction')).toBeTruthy()
    // The footer stays anchored at the recorded turn/end: the claimed
    // steering row renders above it, not below the closing response.
    const tail = view.container.querySelector<HTMLElement>('[data-turn-tail="1"]')
    expect(tail).not.toBeNull()
    const flow = [...view.container.querySelectorAll('[data-chat-flow-key]')]
      .map(element => element.getAttribute('data-chat-flow-key'))
    expect(flow.at(-1)).toBe(tail?.closest('[data-chat-flow-key]')?.getAttribute('data-chat-flow-key'))
    // The turn's final meaningful content is steering, not the response, so
    // the action row reveals on hover only and branch stays unavailable.
    expect(tail?.getAttribute('data-actions-reveal')).toBe('hover')
    const branch = view.getByRole('button', { name: '在新对话中分支' })
    expect(branch.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(branch)
    expect(h.forkAt).not.toHaveBeenCalled()
  })

  it('keeps a non-human Turn trigger visible through the completed-Turn fold', () => {
    const chat = chatSnapshotFixture({
      nodes: [
        contextNotice(1, 'scheduled work', { kind: 'schedule' }),
        {
          kind: 'assistant', seq: 2, time: 2_000, turn: 1, step: 1,
          blocks: [{ kind: 'reasoning', text: 'weighed options' }],
        },
        toolResult(3, 'a', 'bash', 1),
        assistant(4, 'answer', 1),
      ],
      turnStarts: new Map([[1, 0]]),
      turnTriggerSeqs: [1],
      turnEnds: new Map([[1, 5]]),
    })
    const h = makeHarness({ chat })
    const view = render(<h.ChatView {...h.props} />)
    // Process evidence folds behind the turn's process row.
    expect(view.getByTestId('tool-seat-a').closest('[data-turn-process-member]')?.hasAttribute('hidden')).toBe(true)
    // The non-human opener is the Turn's input, not foldable evidence.
    const trigger = view.container.querySelector<HTMLElement>('[data-turn-trigger]')
    expect(trigger).not.toBeNull()
    expect(trigger?.closest('[data-turn-process-member]')).toBeNull()
    const header = view.getByRole('button', { name: /自动化任务/ })
    expect(header.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(header)
    expect(view.container.querySelector('[data-context-text]')?.textContent).toContain('scheduled work')
  })

  it('keeps final content actions but disables branch when Tool and interrupted Think follow it', () => {
    const interruptedThink: AssistantMessageNode = {
      kind: 'assistant', seq: 4.1, time: 4_100, turn: 1, step: 2,
      blocks: [{ kind: 'reasoning', text: 'bad path' }], interrupted: true,
    }
    const h = makeHarness({
      nodes: [user(1, 'question'), assistant(2, 'answer'), toolResult(3, 'a'), interruptedThink],
      turnEnds: new Map([[1, 5]]),
      openTurn: undefined,
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getAllByRole('button', { name: '复制' })).toHaveLength(2)
    const buttons = view.getAllByRole('button', { name: '在新对话中分支' })
    expect(buttons).toHaveLength(1)
    expect(buttons[0]!.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(buttons[0]!)
    expect(h.forkAt).not.toHaveBeenCalled()
  })

  it('renders assistant Markdown across history, streaming, final, and interrupted states while user text stays literal', () => {
    const markdown = '# Rendered\n\n- **one**\n- `two`'
    const h = makeHarness({ nodes: [user(1, markdown), assistant(2, markdown)] })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.container.querySelectorAll('h1')).toHaveLength(1)
    const literal = view.getByText((_content, element) => (
      element?.tagName === 'SPAN' && element.childElementCount === 0 && element.textContent === markdown
    ))
    expect(literal.querySelector('h1')).toBeNull()

    act(() => {
      h.set({ partial: { turn: 2, step: 1, blocks: [{ kind: 'text', text: markdown }] } })
    })
    expect(view.container.querySelectorAll('h1')).toHaveLength(2)
    expect(view.container.querySelector('[data-streaming="true"] h1')?.textContent).toBe('Rendered')

    act(() => {
      h.set({
        nodes: [user(1, markdown), assistant(2, markdown), assistant(3, markdown)],
        partial: null,
      })
    })
    expect(view.container.querySelectorAll('h1')).toHaveLength(2)
    expect(view.container.querySelector('[data-streaming="true"]')).toBeNull()

    act(() => {
      h.set({
        nodes: [
          user(1, markdown),
          assistant(2, markdown),
          { ...assistant(3, markdown), interrupted: true },
        ],
      })
    })
    expect(view.getByText('已停止')).toBeTruthy()
    expect(view.container.querySelectorAll('h1')).toHaveLength(2)
  })

  it('streaming partial frames update the tail without replacing a sibling Tool row', () => {
    const h = makeHarness({
      nodes: [user(1, 'q'), assistant(2, 'old answer'), toolResult(3, 'a')],
    })
    const view = render(<h.ChatView {...h.props} />)
    const tool = view.getByTestId('tool-seat-a')
    const beforeHtml = tool.innerHTML
    act(() => {
      h.set({ partial: { turn: 2, step: 1, blocks: [{ kind: 'text', text: 'streaming…' }] } })
    })
    act(() => {
      h.set({ partial: { turn: 2, step: 1, blocks: [{ kind: 'text', text: 'streaming… more' }] } })
    })
    expect(view.getByText('streaming… more')).toBeTruthy()
    expect(view.getByTestId('tool-seat-a')).toBe(tool)
    expect(tool.innerHTML).toBe(beforeHtml)
  })

  it('streaming leaves neighbor tool rows and history items at zero re-renders', () => {
    const h = makeHarness({
      nodes: [user(1, 'q'), assistant(2, 'old'), toolResult(3, 'a')],
    })
    // Count renderSlot invocations: the memo boundary holds when CallRow does
    // not re-render, so the row's renderSlot call count freezes during chunks.
    let rowRenders = 0
    h.props.renderSlot = ((key: string, owner: object) => {
      if (key !== 'conversation.chat.node'
        || (owner as RoutedChatNodeOwner).node.kind !== 'tool-call') return null
      rowRenders += 1
      return <div data-testid="counting-row" />
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByTestId('counting-row')).toBeTruthy()
    const afterMount = rowRenders
    act(() => {
      h.set({ partial: { turn: 2, step: 1, blocks: [{ kind: 'text', text: 'chunk1' }] } })
    })
    act(() => {
      h.set({ partial: { turn: 2, step: 1, blocks: [{ kind: 'text', text: 'chunk1 chunk2' }] } })
    })
    expect(rowRenders).toBe(afterMount)
  })

  it('updates the selected call id handed to the Tool seat', () => {
    const h = makeHarness({ nodes: [toolResult(3, 'a')] })
    render(<h.ChatView {...h.props} />)
    expect(h.toolOwners.at(-1)?.selectedCallId).toBeUndefined()
    act(() => { h.setSelection({ turnSeq: 3, callId: 'a', toolName: 'bash' }) })
    expect(h.toolOwners.at(-1)?.selectedCallId).toBe('a')
  })

  it('hands running calls to a live Tool group', () => {
    const h = makeHarness({ runningCalls: [runningCall('r1')], running: true })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByTestId('tool-seat-r1')).toBeTruthy()
    expect(h.toolOwners[0]?.block).toMatchObject({ callId: 'r1', argsRaw: '{"command":"cmd-r1"}' })
    const status = view.getByRole('status')
    expect(status.textContent).toContain('深度求索中...')
    expect(status.querySelector('svg[data-brand="coharness-mascot"]')).not.toBeNull()
    expect(status.textContent).toContain('COHARNESS')
  })

  it('keeps the Tool renderer mounted when a running call settles into log order', () => {
    const mounted = vi.fn()
    const unmounted = vi.fn()
    function StatefulToolNode({ node }: { readonly node: ChatNode<'tool-call'> }) {
      useEffect(() => {
        mounted()
        return () => { unmounted() }
      }, [])
      const root = node.data.root
      return (
        <div data-testid="stateful-tool" data-state={'kind' in root ? 'settled' : 'running'}>
          {root.callId}
        </div>
      )
    }

    const h = makeHarness({
      nodes: [user(1, 'q'), assistant(4, 'later')],
      runningCalls: [runningCall('r1')],
      running: true,
    })
    h.props.renderSlot = ((key: string, owner: object, opts?: { fallback?: React.ReactNode }) => {
      const routed = owner as RoutedChatNodeOwner
      return key === 'conversation.chat.node' && routed.node.kind === 'tool-call'
        ? <StatefulToolNode node={routed.node} />
        : opts?.fallback ?? null
    }) as ChatViewSlotProps['renderSlot']
    const view = render(<h.ChatView {...h.props} />)
    const tool = view.getByTestId('stateful-tool')
    const row = view.container.querySelector('[data-chat-flow-key="fixture:tool:r1"]')
    expect(tool.dataset.state).toBe('running')
    expect(mounted).toHaveBeenCalledTimes(1)
    act(() => {
      h.set({
        nodes: [user(1, 'q'), toolResult(3, 'r1'), assistant(4, 'later')],
        runningCalls: [],
        running: false,
      })
    })

    expect(view.getByTestId('stateful-tool')).toBe(tool)
    expect(view.container.querySelector('[data-chat-flow-key="fixture:tool:r1"]')).toBe(row)
    expect(tool.dataset.state).toBe('settled')
    expect(mounted).toHaveBeenCalledTimes(1)
    expect(unmounted).not.toHaveBeenCalled()
  })

  it('shows elapsed time from the first whole second of the turn', () => {
    vi.useFakeTimers()
    try {
      const startTime = 1_000
      vi.setSystemTime(startTime + 600)
      const h = makeHarness({
        nodes: [user(1, 'go')], turnTimings: new Map([[1, { startTime }]]), running: true,
      })
      const view = render(<h.ChatView {...h.props} />)
      act(() => { vi.advanceTimersByTime(399) })
      expect(view.queryByText(/^用时 /)).toBeNull()
      act(() => { vi.advanceTimersByTime(1) })
      expect(view.getByText('用时 1秒')).toBeTruthy()
      act(() => { vi.advanceTimersByTime(1_000) })
      expect(view.getByText('用时 2秒')).toBeTruthy()
      act(() => { h.set({ running: false }) })
      expect(view.queryByText('用时 2秒')).toBeNull()
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })

  it('does not count from mount while the open turn is outside the window', () => {
    vi.useFakeTimers()
    try {
      const h = makeHarness({ nodes: [assistant(300, 'working')], running: true })
      const view = render(<h.ChatView {...h.props} />)
      act(() => { vi.advanceTimersByTime(4_000) })
      expect(view.queryByText(/^用时 /)).toBeNull()
      expect(view.getByRole('status').textContent).toContain('深度求索中')
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })

  it.each([-300_000, 300_000])('keeps elapsed time across remount, sleep and resync with device skew %s', (skew) => {
    vi.useFakeTimers()
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    try {
      const startedAt = new Date(2026, 11, 20, 14, 32, 16).getTime()
      const serverNow = startedAt + 42_000
      vi.setSystemTime(serverNow + skew)
      const hostClock = { serverNow, monotonicNow: performance.now(), wallNow: Date.now() }
      const h = makeHarness({ nodes: [assistant(302, 'working')], hostClock, running: true })
      h.props.useProjection = timingSeat({ turn: 1, startSeq: 0 as never, startedAt, totalMs: 20_000 })
      const first = render(<h.ChatView {...h.props} />)
      const label = first.getByText('用时 42秒')
      fireEvent.click(label)
      expect(first.getByText('开始执行 14:32:16 · 已执行 42秒')).toBeTruthy()
      first.unmount()
      act(() => { vi.advanceTimersByTime(3_000) })
      const beforeSleep = render(<h.ChatView {...h.props} />)
      expect(beforeSleep.getByText('用时 45秒')).toBeTruthy()
      hidden.mockReturnValue(true)
      fireEvent(document, new Event('visibilitychange'))
      act(() => { vi.advanceTimersByTime(20_000) })
      expect(beforeSleep.getByText('用时 45秒')).toBeTruthy()
      hidden.mockReturnValue(false)
      fireEvent(document, new Event('visibilitychange'))
      expect(beforeSleep.getByText('用时 1分5秒')).toBeTruthy()
      vi.setSystemTime(Date.now() + 30_000)
      fireEvent(window, new Event('pageshow'))
      expect(beforeSleep.getByText('用时 1分35秒')).toBeTruthy()
      beforeSleep.unmount()
      const view = render(<h.ChatView {...h.props} />)
      act(() => { vi.advanceTimersByTime(500) })
      expect(view.getByText('用时 1分35秒')).toBeTruthy()
      act(() => { h.set({ hostClock: {
        serverNow: startedAt + 96_000, monotonicNow: performance.now(), wallNow: Date.now(),
      } }) })
      expect(view.getByText('用时 1分36秒')).toBeTruthy()
      h.props.useProjection = timingSeat({ turn: 1, startSeq: 0 as never, startedAt, endedAt: startedAt + 97_000, totalMs: 117_000 })
      view.rerender(<h.ChatView {...h.props} />)
      expect(view.container.querySelector('[data-running-elapsed]')).toBeNull()
      h.props.useProjection = timingSeat({ turn: 2, startSeq: 304 as never, startedAt: startedAt + 96_000, totalMs: 117_000 })
      view.rerender(<h.ChatView {...h.props} />)
      act(() => { vi.advanceTimersByTime(1_000) })
      expect(view.getByText('用时 1秒')).toBeTruthy()
    } finally {
      cleanup()
      hidden.mockRestore()
      vi.useRealTimers()
    }
  })

  it.each([
    ['aborted', '已停止'],
    ['interrupted', '已停止'],
    ['error', '处理失败'],
  ] as const)('keeps the %s status and describes the final duration', (reason, label) => {
    const chat = chatSnapshotFixture({
      nodes: [user(1, 'do it'), toolResult(2, 'a', 'bash', 1)],
      turnTimings: new Map([[1, { startTime: 1_000, endTime: 21_500 }]]),
      turnEnds: new Map([[1, 3]]),
      turnEndReasons: new Map([[1, reason]]),
    })
    const h = makeHarness({ chat })
    const view = render(<h.ChatView {...h.props} />)
    const status = view.getByRole('button', { name: label })
    expect(status.textContent).toBe(`${label} · 20秒`)
    expect(status.getAttribute('aria-description')).toBe('用时 20秒')
  })

  it('recovers the latest settled time with only the final message in view', () => {
    const h = makeHarness({ nodes: [assistant(16, 'tail without trigger')], turnEnds: new Map([[1, 21_000]]) })
    h.props.useProjection = timingSeat({ turn: 1, startSeq: 0 as never, startedAt: 1_000, endedAt: 21_000, totalMs: 20_000 })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByRole('button', { name: '用时 20秒' })).toBeTruthy()
  })

  it('resumes the running clock from turn/start and keeps steering out of its elapsed time', () => {
    const startTime = Date.now() - 125_000
    const trigger: UserMessageNode = { ...user(1, 'go'), time: startTime + 1 }
    const h = makeHarness({
      nodes: [trigger], turnTimings: new Map([[1, { startTime }]]), running: true,
    })
    const view = render(<h.ChatView {...h.props} />)
    const status = view.getByRole('status')
    expect(status.textContent).toContain('深度求索中...')
    const clock = view.getByText(/^用时 2分\d秒$/)
    expect(clock.getAttribute('aria-hidden')).toBe('true')
    act(() => {
      h.set({ queue: [{
        id: 'steering-occurrence' as never,
        messageId: 'steering-message' as never,
        placement: 'steering',
        content: [{ type: 'text', text: 'also' }],
        preview: 'also',
        text: 'also',
      }] })
    })
    expect(view.getByText(/^用时 2分\d秒$/)).toBe(clock)
  })

  it('hands each ordered root call to the keyed business-node slot', () => {
    const block = toolResult(3, 'a')
    const h = makeHarness({ nodes: [block] })
    const calls: { key: string; owner: object; entryKey?: string }[] = []
    h.props.renderSlot = ((key: string, owner: object, opts?: { entryKey?: string; fallback?: React.ReactNode }) => {
      calls.push({ key, owner, ...(opts?.entryKey !== undefined ? { entryKey: opts.entryKey } : {}) })
      return opts?.fallback ?? null
    })
    render(<h.ChatView {...h.props} />)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      key: 'conversation.chat.node',
      owner: { node: { kind: 'tool-call' }, selectedCallId: undefined },
      entryKey: 'tool-call',
    })
    const owner = calls[0]?.owner as RoutedChatNodeOwner
    expect((owner.node.data as { readonly root: ToolCallBlock }).root).toBe(block)
    expect(owner.openFile).not.toBe(h.openFile)
    owner.openFile('src/a.ts')
    expect(h.openFile).toHaveBeenCalledWith('src/a.ts')
    expect(owner.inspectCall).toBe(h.inspectCall)
  })

  it('shows a Host open refusal with the reason and retries the same path', async () => {
    const openFile = vi.fn<(path: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('xdg-open is not available'))
      .mockResolvedValueOnce(undefined)
    const h = makeHarness({ nodes: [toolResult(3, 'a')] })
    h.props.openFile = openFile
    render(<h.ChatView {...h.props} />)
    await act(async () => { h.toolOwners[0]!.openFile('src/a.ts') })
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: '无法打开文件' })).toBeTruthy()
    })
    expect(screen.getByRole('dialog', { name: '无法打开文件' }).textContent).toContain('xdg-open is not available')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试' })) })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(openFile).toHaveBeenCalledTimes(2)
    expect(openFile).toHaveBeenNthCalledWith(1, 'src/a.ts')
    expect(openFile).toHaveBeenNthCalledWith(2, 'src/a.ts')
  })

  it('keeps a non-Error Host refusal visible and dismisses it on cancel', async () => {
    const openFile = vi.fn<(path: string) => Promise<void>>()
      .mockRejectedValueOnce('permission denied')
    const h = makeHarness({ nodes: [toolResult(3, 'a')] })
    h.props.openFile = openFile
    render(<h.ChatView {...h.props} />)
    await act(async () => { h.toolOwners[0]!.openFile('notes.md') })
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: '无法打开文件' }).textContent).toContain('permission denied')
    })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(openFile).toHaveBeenCalledTimes(1)
  })

  it('substitutes the unknown-open copy when the Host refusal has no text', async () => {
    const openFile = vi.fn<(path: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error(''))
    const h = makeHarness({ nodes: [toolResult(3, 'a')] })
    h.props.openFile = openFile
    render(<h.ChatView {...h.props} />)
    await act(async () => { h.toolOwners[0]!.openFile('empty.ts') })
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: '无法打开文件' }).textContent).toContain('无法打开此文件')
    })
  })

  it('names a workspace-folder Host refusal as a folder', async () => {
    const openFile = vi.fn<(path: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error(''))
    const h = makeHarness({ nodes: [toolResult(3, 'a')] })
    h.props.openFile = openFile
    render(<h.ChatView {...h.props} />)
    await act(async () => { h.toolOwners[0]!.openFile('.') })
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: '无法打开文件夹' }).textContent).toContain('无法打开此文件夹')
    })
  })

  it('ignores a Host refusal that settles after the dialog is dismissed', async () => {
    let rejectRetry!: (error: unknown) => void
    const openFile = vi.fn<(path: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('first refusal'))
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
        rejectRetry = reject
      }))
    const h = makeHarness({ nodes: [toolResult(3, 'a')] })
    h.props.openFile = openFile
    render(<h.ChatView {...h.props} />)
    await act(async () => { h.toolOwners[0]!.openFile('src/a.ts') })
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: '无法打开文件' }).textContent).toContain('first refusal')
    })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试' })) })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => { rejectRetry(new Error('late refusal')) })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('ignores a Host open that succeeds after the dialog is dismissed', async () => {
    let resolveRetry!: () => void
    const openFile = vi.fn<(path: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('first refusal'))
      .mockImplementationOnce(() => new Promise<void>((resolve) => {
        resolveRetry = () => { resolve() }
      }))
    const h = makeHarness({ nodes: [toolResult(3, 'a')] })
    h.props.openFile = openFile
    render(<h.ChatView {...h.props} />)
    await act(async () => { h.toolOwners[0]!.openFile('src/a.ts') })
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: '无法打开文件' }).textContent).toContain('first refusal')
    })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试' })) })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await act(async () => { resolveRetry() })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('prepend preserves a semantic row; a trailing user node force-scrolls', () => {
    const h = makeHarness({ nodes: [user(5, 'later'), assistant(6, 'a')], hasMore: true })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    // jsdom has no layout: fake the metrics the anchor math reads.
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 400, writable: true })
    const anchored = view.container.querySelector('[data-chat-flow-key="fixture:user:5"]') as HTMLDivElement
    let anchoredTop = 100
    vi.spyOn(anchored, 'getBoundingClientRect').mockImplementation(
      () => ({ top: anchoredTop, bottom: anchoredTop + 40 } as DOMRect),
    )
    readerScroll(scroller, 80)
    // Arm the paging anchor, then deliver an older page (head seq decreases).
    fireEvent.click(view.getByText('加载更早'))
    Object.defineProperty(scroller, 'scrollHeight', { value: 1600, writable: true })
    anchoredTop = 700
    act(() => { h.set({ nodes: [user(1, 'old'), assistant(2, 'b'), user(5, 'later'), assistant(6, 'a')] }) })
    expect(scroller.scrollTop).toBe(680) // reader offset 80 + the anchored row's 600px shift
    // A new trailing user bubble (own words) force-scrolls to the bottom.
    act(() => { h.set({ nodes: [user(1, 'old'), assistant(2, 'b'), user(5, 'later'), assistant(6, 'a'), user(9, 'mine')] }) })
    expect(scroller.scrollTop).toBe(1600)
  })

  it('back-to-bottom cancels an in-flight paging anchor', () => {
    const h = makeHarness({ nodes: [user(9, 'late')], hasMore: true })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 800, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 200, writable: true })
    readerScroll(scroller, 50)
    fireEvent.click(view.getByText('加载更早'))
    fireEvent.click(view.getByLabelText('回到底部'))
    Object.defineProperty(scroller, 'scrollHeight', { value: 1_300, writable: true })
    act(() => { h.set({ nodes: [assistant(2, 'older'), user(9, 'late')] }) })
    expect(scroller.scrollTop).toBe(1_300)
    expect(h.chatScroll.read()).toBeNull()
  })

  it('scrolling away disables follow and shows the back-to-bottom button; clicking returns', () => {
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 300, writable: true })
    readerScroll(scroller, 100) // far from bottom
    const backButton = view.getByLabelText('回到底部')
    expect(backButton).toBeTruthy()
    // Streaming growth must NOT drag a scrolled-away reader down.
    act(() => { h.set({ partial: { turn: 1, step: 1, blocks: [{ kind: 'text', text: 'grow' }] } }) })
    expect(scroller.scrollTop).toBe(100)
    fireEvent.click(backButton)
    expect(scroller.scrollTop).toBe(1000)
    // At the bottom again: follow re-arms and the button unmounts.
    expect(view.queryByLabelText('回到底部')).toBeNull()
  })

  it('re-pins when a browser clamp lands on the floor after an un-ledgered scroll', () => {
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    const metrics = installScrollMetrics(scroller, 1_000, 300)
    // Browser scroll anchoring during a reflow writes scrollTop off the ledger:
    // same delivered-position deviation as reader input, so follow disarms and
    // the back-to-bottom button mounts.
    readerScroll(scroller, 500)
    expect(view.getByLabelText('回到底部')).toBeTruthy()
    expect(h.chatScroll.read()).not.toBeNull()
    // The shrink-clamp then lands exactly on the floor — still off the ledger
    // (floor < observedTop), so ownership must come from geometry: pinned
    // again, button gone, saved position cleared.
    metrics.setLayout(700, 500)
    fireEvent.scroll(scroller)
    expect(scroller.scrollTop).toBe(400)
    expect(view.queryByLabelText('回到底部')).toBeNull()
    expect(h.chatScroll.read()).toBeNull()
    // Follow re-armed: streaming growth reaches the tail again.
    metrics.setHeight(900)
    act(() => { h.set({ running: true }) })
    expect(scroller.scrollTop).toBe(600)
  })

  it('keeps following when a stream-finalization shrink clamp delivers its scroll', () => {
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    const metrics = installScrollMetrics(scroller, 1_000, 300)
    scroller.scrollTop = 700
    fireEvent.scroll(scroller)

    // Stream finalization shrinks the column: the browser clamps the pinned
    // position onto the new floor and delivers a scroll event. The clamp
    // lands exactly on the ledger's floor min, so it is not reader input.
    metrics.setLayout(800, 700)
    fireEvent.scroll(scroller)
    expect(scroller.scrollTop).toBe(500)
    expect(view.queryByLabelText('回到底部')).toBeNull()
    expect(h.chatScroll.read()).toBeNull()

    metrics.setHeight(1_200)
    act(() => { h.set({ running: true }) })
    expect(scroller.scrollTop).toBe(900)
  })

  it('uses the last delivered top when compositor scrolling precedes scroll delivery', () => {
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    installScrollMetrics(scroller, 1_000, 300)
    scroller.scrollTop = 700
    fireEvent.scroll(scroller)

    // Chromium advances compositor geometry before delivering the event:
    // attribution must compare against the observed-top ledger, never a
    // baseline sampled from already-moved raw geometry.
    scroller.scrollTop = 500
    fireEvent.scroll(scroller)
    expect(view.getByLabelText('回到底部')).toBeTruthy()
  })

  it('samples reader geometry at most once per interval and never for a follow write', () => {
    vi.useFakeTimers()
    const hitTest = vi.fn(() => [] as Element[])
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: hitTest })
    try {
      const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
      const view = render(<h.ChatView {...h.props} />)
      const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
      installScrollMetrics(scroller, 1_000, 300)
      vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 300, left: 0, right: 400 } as DOMRect)
      scroller.scrollTop = 700
      fireEvent.scroll(scroller) // settles the ledger at the floor
      act(() => { vi.advanceTimersByTime(600) }) // the sampling interval elapses
      hitTest.mockClear()
      // Stream growth while pinned: the follow write delivers a scroll event, no hit-test.
      act(() => { h.set({ partial: { turn: 1, step: 1, blocks: [{ kind: 'text', text: 'grow' }] } }) })
      fireEvent.scroll(scroller)
      expect(hitTest).not.toHaveBeenCalled()

      readerScroll(scroller, 100) // reader input: one sample (four probe points)
      expect(hitTest).toHaveBeenCalledTimes(4)
      readerScroll(scroller, 120)
      readerScroll(scroller, 140) // within the interval: deferred to one trailing sample
      expect(hitTest).toHaveBeenCalledTimes(4)
      act(() => { vi.advanceTimersByTime(500) })
      expect(hitTest).toHaveBeenCalledTimes(8)
      view.unmount()
    } finally {
      delete (document as { elementsFromPoint?: unknown }).elementsFromPoint
      vi.useRealTimers()
    }
  })

  it('unmounting inside the sampling interval flushes the deferred reader sample', () => {
    vi.useFakeTimers()
    const hitTest = vi.fn(() => [] as Element[])
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: hitTest })
    try {
      const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
      const view = render(<h.ChatView {...h.props} />)
      const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
      installScrollMetrics(scroller, 1_000, 300)
      vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 300, left: 0, right: 400 } as DOMRect)
      scroller.scrollTop = 700
      fireEvent.scroll(scroller)
      act(() => { vi.advanceTimersByTime(600) })
      hitTest.mockClear()

      readerScroll(scroller, 100) // immediate sample
      readerScroll(scroller, 120) // deferred to the trailing sample
      expect(hitTest).toHaveBeenCalledTimes(4)
      // A tab or session switch inside the interval must not lose the newest
      // position: the pending sample runs at unmount while the node is laid out.
      view.unmount()
      expect(hitTest).toHaveBeenCalledTimes(8)
      act(() => { vi.advanceTimersByTime(1_000) })
      expect(hitTest).toHaveBeenCalledTimes(8)
    } finally {
      delete (document as { elementsFromPoint?: unknown }).elementsFromPoint
      vi.useRealTimers()
    }
  })

  it('observes content and viewport size to follow the pinned tail while retaining an unpinned reader', () => {
    let notify: (() => void) | undefined
    const observe = vi.fn()
    class ResizeObserverStub {
      constructor(callback: ResizeObserverCallback) {
        notify = () => { callback([], this as unknown as ResizeObserver) }
      }

      observe = observe
      disconnect = vi.fn()
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 1_000, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 300, writable: true })
    scroller.scrollTop = 700
    fireEvent.scroll(scroller)
    Object.defineProperty(scroller, 'scrollHeight', { value: 1_200, writable: true })
    act(() => { notify?.() })
    expect(scroller.scrollTop).toBe(1_200)
    Object.defineProperty(scroller, 'clientHeight', { value: 240, writable: true })
    act(() => { notify?.() })
    expect(scroller.scrollTop).toBe(1_200)
    readerScroll(scroller, 200)
    Object.defineProperty(scroller, 'scrollHeight', { value: 1_400, writable: true })
    act(() => { notify?.() })
    expect(scroller.scrollTop).toBe(200)
    expect(observe).toHaveBeenCalledTimes(2)
    expect(observe).toHaveBeenCalledWith(scroller)
  })

  it('entering the at-bottom threshold does not snap the remaining scroll distance', () => {
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000, writable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 300, writable: true })
    // Inside FOLLOW_THRESHOLD (24) but not flush with the floor — the chrome
    // re-render from setAtBottom must not force scrollTop to scrollHeight.
    readerScroll(scroller, 690) // distance-to-bottom = 10
    expect(view.queryByLabelText('回到底部')).toBeNull()
    expect(scroller.scrollTop).toBe(690)
  })

  it('opens and follows the start of an oversized composer through viewport and content resizing', () => {
    let notify: (() => void) | undefined
    class ResizeObserverStub {
      constructor(callback: ResizeObserverCallback) {
        notify = () => { callback([], this) }
      }

      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    const mount = document.createElement('div')
    const composer = document.createElement('div')
    composer.setAttribute('data-composer-seat', '')
    Object.defineProperty(composer, 'offsetHeight', { value: 180, configurable: true })
    host.append(mount, composer)
    document.body.appendChild(host)
    const metrics = installScrollMetrics(host, 1_000, 100)
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />, { container: mount })
    try {
      // The first follow precedes the shell's deferred data-composer-flow update.
      expect(host.hasAttribute('data-composer-flow')).toBe(false)
      expect(host.scrollTop).toBe(820)
      fireEvent.scroll(host)
      expect(host.scrollTop).toBe(820)
      expect(view.queryByLabelText('回到底部')).toBeNull()
      metrics.setHeight(1_200)
      fireEvent.scroll(host)
      expect(host.scrollTop).toBe(1_020)
      act(() => { notify?.() })
      expect(host.scrollTop).toBe(1_020)
      // Opening and dismissing the keyboard changes the available height.
      Object.defineProperty(host, 'clientHeight', { value: 76, configurable: true })
      act(() => { notify?.() })
      expect(host.scrollTop).toBe(1_020)
      Object.defineProperty(host, 'clientHeight', { value: 140, configurable: true })
      act(() => { notify?.() })
      expect(host.scrollTop).toBe(1_020)
      expect(h.chatScroll.read()).toBeNull()
      Object.defineProperty(composer, 'offsetHeight', { value: 80, configurable: true })
      act(() => { notify?.() })
      expect(host.scrollTop).toBe(1_060)
    } finally {
      view.unmount()
      host.remove()
    }
  })

  it('reveals the focused draft when following a short pane without capturing manual history or control scrolling', () => {
    vi.useFakeTimers()
    let notify: (() => void) | undefined
    class ResizeObserverStub {
      constructor(callback: ResizeObserverCallback) {
        notify = () => { callback([], this) }
      }

      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    const mount = document.createElement('div')
    const composer = document.createElement('div')
    composer.setAttribute('data-composer-seat', '')
    Object.defineProperty(composer, 'offsetHeight', { value: 180 })
    const draft = document.createElement('textarea')
    const reveal = vi.fn(() => { host.scrollTop += 16 })
    draft.scrollIntoView = reveal
    composer.appendChild(draft)
    host.append(mount, composer)
    document.body.appendChild(host)
    installScrollMetrics(host, 1_000, 100)
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />, { container: mount })
    try {
      expect(reveal).not.toHaveBeenCalled()
      draft.focus()
      Object.defineProperty(host, 'clientHeight', { value: 44, configurable: true })
      act(() => { notify?.() })
      expect(reveal).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
      expect(host.scrollTop).toBe(836)
      fireEvent.scroll(host)
      expect(host.scrollTop).toBe(836)
      expect(h.chatScroll.read()).toBeNull()
      readerScroll(host, 900)
      fireEvent.scroll(host)
      expect(host.scrollTop).toBe(900)
      expect(reveal).toHaveBeenCalledTimes(1)
      readerScroll(host, 400)
      act(() => { vi.runOnlyPendingTimers() })
      act(() => { notify?.() })
      expect(host.scrollTop).toBe(400)
      expect(h.chatScroll.read()?.scrollTop).toBe(400)
      expect(reveal).toHaveBeenCalledTimes(1)
      fireEvent.click(view.getByLabelText('回到底部'))
      expect(host.scrollTop).toBe(836)
      expect(reveal).toHaveBeenCalledTimes(2)
      draft.blur()
      Object.defineProperty(host, 'clientHeight', { value: 140, configurable: true })
      act(() => { notify?.() })
      expect(host.scrollTop).toBe(820)
      expect(reveal).toHaveBeenCalledTimes(2)
      Object.defineProperty(host, 'clientHeight', { value: 300, configurable: true })
      draft.focus()
      act(() => { notify?.() })
      expect(host.scrollTop).toBe(700)
      expect(reveal).toHaveBeenCalledTimes(2)
    } finally {
      view.unmount()
      host.remove()
      vi.useRealTimers()
    }
  })

  it('lets a reader reach the lower composer controls, leave the tail, and explicitly return to its start', () => {
    vi.useFakeTimers()
    let notify: (() => void) | undefined
    class ResizeObserverStub {
      constructor(callback: ResizeObserverCallback) {
        notify = () => { callback([], this as unknown as ResizeObserver) }
      }

      observe = vi.fn()
      disconnect = vi.fn()
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    const mount = document.createElement('div')
    const composer = document.createElement('div')
    composer.setAttribute('data-composer-seat', '')
    Object.defineProperty(composer, 'offsetHeight', { value: 180 })
    host.append(mount, composer)
    document.body.appendChild(host)
    const metrics = installScrollMetrics(host, 1_000, 100)
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />, { container: mount })
    try {
      readerScroll(host, 890)
      fireEvent.scroll(host)
      expect(host.scrollTop).toBe(890)
      expect(view.queryByLabelText('回到底部')).toBeNull()
      expect(h.chatScroll.read()).toBeNull()
      readerScroll(host, 400)
      act(() => { vi.runOnlyPendingTimers() })
      metrics.setHeight(1_200)
      act(() => { notify?.() })
      expect(host.scrollTop).toBe(400)
      expect(h.chatScroll.read()?.scrollTop).toBe(400)
      view.rerender(<div />)
      host.scrollTop = 0
      view.rerender(<h.ChatView {...h.props} />)
      expect(host.scrollTop).toBe(400)
      fireEvent.click(view.getByLabelText('回到底部'))
      expect(host.scrollTop).toBe(1_020)
      expect(h.chatScroll.read()).toBeNull()
    } finally {
      view.unmount()
      host.remove()
      vi.useRealTimers()
    }
  })

  it('under data-conversation-scroll, bottom-follow targets the host scrollport', () => {
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    Object.defineProperty(host, 'scrollHeight', { value: 2000, writable: true, configurable: true })
    Object.defineProperty(host, 'clientHeight', { value: 500, writable: true, configurable: true })
    Object.defineProperty(host, 'scrollTop', { value: 0, writable: true, configurable: true })
    document.body.appendChild(host)
    try {
      const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
      const view = render(<h.ChatView {...h.props} />, { container: host })
      // Open jump uses the host, not the local .scroll node.
      expect(host.scrollTop).toBe(2000)
      readerScroll(host, 100)
      expect(view.getByLabelText('回到底部')).toBeTruthy()
      fireEvent.click(view.getByLabelText('回到底部'))
      expect(host.scrollTop).toBe(2000)
    } finally {
      host.remove()
    }
  })

  it('a remount restores the saved semantic row after width reflow', () => {
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    Object.defineProperty(host, 'scrollHeight', { value: 2000, writable: true, configurable: true })
    Object.defineProperty(host, 'clientHeight', { value: 500, writable: true, configurable: true })
    Object.defineProperty(host, 'scrollTop', { value: 0, writable: true, configurable: true })
    document.body.appendChild(host)
    let anchorTop = 80
    vi.spyOn(host, 'getBoundingClientRect').mockImplementation(
      () => ({ top: 0, bottom: 500 } as DOMRect),
    )
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.chatAnchorKey === 'fixture:user:1') {
        return { top: anchorTop, bottom: anchorTop + 40 } as DOMRect
      }
      return { top: 0, bottom: 40 } as DOMRect
    })
    try {
      const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
      // Fresh open (nothing saved): the bottom jump stands.
      const view = render(<h.ChatView {...h.props} />, { container: host })
      expect(host.scrollTop).toBe(2000)
      // Reader scrolls up; the position is recorded continuously.
      readerScroll(host, 100)
      // View-tab switch away and back: the view unmounts, then remounts.
      view.rerender(<div />)
      anchorTop = 560
      host.scrollTop = 0
      view.rerender(<h.ChatView {...h.props} />)
      expect(host.scrollTop).toBe(580) // approximate 100 + the row's 480px reflow shift
      // The restored position is above the floor: follow stays disarmed.
      expect(view.getByLabelText('回到底部')).toBeTruthy()
    } finally {
      rect.mockRestore()
      host.remove()
    }
  })

  it('preserves a restored row through later reflow until the reader scrolls', () => {
    let notify: (() => void) | undefined
    const disconnect = vi.fn()
    class ResizeObserverStub {
      constructor(callback: ResizeObserverCallback) {
        notify = () => { callback([], this) }
      }

      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = disconnect
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    Object.defineProperty(host, 'scrollHeight', { value: 2_000, configurable: true })
    Object.defineProperty(host, 'clientHeight', { value: 500, configurable: true })
    document.body.appendChild(host)
    let documentTop = 180
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.chatAnchorKey === 'fixture:user:1') {
        const top = documentTop - host.scrollTop
        return { top, bottom: top + 40 } as DOMRect
      }
      return { top: 0, bottom: 500 } as DOMRect
    })
    try {
      const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
      h.chatScroll.save({ anchorKey: 'fixture:user:1', anchorTop: 80, scrollTop: 100 })
      const view = render(<h.ChatView {...h.props} />, { container: host })
      expect(host.scrollTop).toBe(100)
      documentTop += 84
      act(() => { notify?.() })
      expect(host.scrollTop).toBe(184)
      expect(h.chatScroll.read()).toEqual({ anchorKey: 'fixture:user:1', anchorTop: 80, scrollTop: 184 })
      fireEvent.scroll(host)
      documentTop += 21
      act(() => { notify?.() })
      expect(host.scrollTop).toBe(205)
      readerScroll(host, 340)
      documentTop += 42
      act(() => { notify?.() })
      expect(host.scrollTop).toBe(340)
      view.unmount()
      expect(disconnect).toHaveBeenCalledOnce()
    } finally {
      rect.mockRestore()
      host.remove()
    }
  })

  it('normalizes a semantic restore clamped to the bottom before an immediate remount', () => {
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    Object.defineProperty(host, 'scrollHeight', { value: 2_000, writable: true, configurable: true })
    Object.defineProperty(host, 'clientHeight', { value: 500, writable: true, configurable: true })
    let scrollTop = 0
    Object.defineProperty(host, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = Math.min(value, 1_500) },
    })
    document.body.appendChild(host)
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.chatAnchorKey === 'fixture:user:1') return { top: 300, bottom: 340 } as DOMRect
      return { top: 0, bottom: 500 } as DOMRect
    })
    try {
      const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
      h.chatScroll.save({ anchorKey: 'fixture:user:1', anchorTop: 80, scrollTop: 1_400 })
      const view = render(<h.ChatView {...h.props} />, { container: host })
      expect(host.scrollTop).toBe(1_500)
      expect(h.chatScroll.read()).toBeNull()
      view.rerender(<div />)
      host.scrollTop = 0
      view.rerender(<h.ChatView {...h.props} />)
      expect(host.scrollTop).toBe(1_500)
    } finally {
      rect.mockRestore()
      host.remove()
    }
  })

  it('a remount while pinned to the bottom keeps the bottom jump', () => {
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    Object.defineProperty(host, 'scrollHeight', { value: 2000, writable: true, configurable: true })
    Object.defineProperty(host, 'clientHeight', { value: 500, writable: true, configurable: true })
    Object.defineProperty(host, 'scrollTop', { value: 0, writable: true, configurable: true })
    document.body.appendChild(host)
    try {
      const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
      const view = render(<h.ChatView {...h.props} />, { container: host })
      // At the bottom: the scroll event records the pinned state (null).
      fireEvent.scroll(host)
      expect(h.chatScroll.read()).toBeNull()
      view.rerender(<div />)
      host.scrollTop = 0
      view.rerender(<h.ChatView {...h.props} />)
      expect(host.scrollTop).toBe(2000)
    } finally {
      host.remove()
    }
  })

  it('keeps the bottom landing anchored while late content grows the flow', () => {
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    const metrics = installScrollMetrics(host, 1_000, 300)
    document.body.appendChild(host)
    try {
      const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
      const view = render(<h.ChatView {...h.props} />, { container: host })
      // The opening landing writes the floor once — no reader input involved.
      expect(host.scrollTop).toBe(700)
      // Stream growth before any reader scroll: the landing keeps the floor.
      metrics.setHeight(1_400)
      act(() => { h.set({ nodes: [user(1, 'q'), assistant(2, 'a'), assistant(3, 'b')] }) })
      expect(host.scrollTop).toBe(1_100)
      // And again: a pinned landing never releases the floor on growth alone.
      metrics.setHeight(1_800)
      act(() => { h.set({ nodes: [user(1, 'q'), assistant(2, 'a'), assistant(3, 'b'), assistant(4, 'c')] }) })
      expect(host.scrollTop).toBe(1_500)
      view.unmount()
    } finally {
      host.remove()
    }
  })

  it('restores the raw saved top when the saved anchor row folded before remount', () => {
    const host = document.createElement('div')
    host.setAttribute('data-conversation-scroll', '')
    installScrollMetrics(host, 2_000, 500)
    document.body.appendChild(host)
    vi.spyOn(host, 'getBoundingClientRect').mockImplementation(
      () => ({ top: 0, bottom: 500 } as DOMRect),
    )
    try {
      const chat = chatSnapshotFixture({
        nodes: [user(1, 'do it'), toolResult(2, 'a', 'bash', 1), assistant(5, 'answer', 1)],
        turnEnds: new Map([[1, 6]]),
      })
      const h = makeHarness({ chat })
      // The saved anchor is the tool row, which the completed-Turn fold hides
      // (display:none → a zero box). Restoring its "position" would subtract
      // anchorTop from nothing; only the raw saved top survives honestly.
      h.chatScroll.save({ anchorKey: 'fixture:tool:a', anchorTop: 80, scrollTop: 1_400 })
      const member = render(<h.ChatView {...h.props} />, { container: host })
        .getByTestId('tool-seat-a').closest('[data-turn-process-member]')
      expect(member?.hasAttribute('hidden')).toBe(true)
      expect(host.scrollTop).toBe(1_400)
      member?.remove()
    } finally {
      host.remove()
    }
  })

  it('samples a visible row past folded members and turn controls', () => {
    const chat = chatSnapshotFixture({
      nodes: [user(1, 'do it'), toolResult(2, 'a', 'bash', 1), assistant(5, 'answer', 1)],
      turnEnds: new Map([[1, 6]]),
    })
    const h = makeHarness({ chat })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    installScrollMetrics(scroller, 1_000, 300)
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 300, left: 0, right: 400 } as DOMRect)
    // Row geometry: the folded tool row would otherwise win (its stale box
    // overlaps the viewport) — hidden rows are out of the candidate set, and
    // the turn-process control is never an anchor.
    const boxes = new Map<string, { top: number; bottom: number }>([
      ['fixture:user:1', { top: -200, bottom: -160 }],
      ['fixture:tool:a', { top: 40, bottom: 140 }],
      ['fixture:turn-process:1', { top: 0, bottom: 30 }],
      ['fixture:assistant:5', { top: 60, bottom: 100 }],
      ['fixture:turn-tail:1', { top: 340, bottom: 380 }],
    ])
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const box = this.dataset.chatAnchorKey === undefined ? undefined : boxes.get(this.dataset.chatAnchorKey)
      if (box !== undefined) return { ...box } as DOMRect
      return this === scroller ? { top: 0, bottom: 300, left: 0, right: 400 } as DOMRect
        : { top: 0, bottom: 0, left: 0, right: 0 } as DOMRect
    })
    const member = view.getByTestId('tool-seat-a').closest('[data-turn-process-member]')
    expect(member?.hasAttribute('hidden')).toBe(true)
    try {
      readerScroll(scroller, 100)
      expect(h.chatScroll.read()?.anchorKey).toBe('fixture:assistant:5')
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('bounds fallback geometry reads to O(log n) rows', () => {
    const nodes = Array.from({ length: 48 }, (_, index) =>
      index % 2 === 0 ? user(index + 1, `q${index}`) : assistant(index + 1, `a${index}`))
    const h = makeHarness({ nodes })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    installScrollMetrics(scroller, 10_000, 300)
    let anchorRowReads = 0
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.chatAnchorKey !== undefined) anchorRowReads += 1
      return { top: 0, bottom: 0, left: 0, right: 0 } as DOMRect
    })
    try {
      readerScroll(scroller, 100)
      // 48 anchor rows: a linear visibility filter reads ~48 boxes; the binary
      // search reads ceil(log2 48) ≈ 6 plus the selected row's final box.
      expect(anchorRowReads).toBeGreaterThan(0)
      expect(anchorRowReads).toBeLessThanOrEqual(8)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('anchors on the tall row spanning the scrollport top', () => {
    const h = makeHarness({ nodes: [user(1, 'q1'), assistant(2, 'a1'), user(3, 'q2'), assistant(4, 'a2')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    installScrollMetrics(scroller, 5_000, 300)
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 300, left: 0, right: 400 } as DOMRect)
    // One row taller than the viewport spans the scrollport top: it IS the
    // reader's row, not the first row below it.
    const boxes = new Map<string, { top: number; bottom: number }>([
      ['fixture:user:1', { top: -900, bottom: -860 }],
      ['fixture:assistant:2', { top: -500, bottom: 900 }],
      ['fixture:user:3', { top: 900, bottom: 940 }],
      ['fixture:assistant:4', { top: 940, bottom: 980 }],
    ])
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const box = this.dataset.chatAnchorKey === undefined ? undefined : boxes.get(this.dataset.chatAnchorKey)
      if (box !== undefined) return { ...box } as DOMRect
      return this === scroller ? { top: 0, bottom: 300, left: 0, right: 400 } as DOMRect
        : { top: 0, bottom: 0, left: 0, right: 0 } as DOMRect
    })
    try {
      readerScroll(scroller, 100)
      expect(h.chatScroll.read()?.anchorKey).toBe('fixture:assistant:2')
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('selects the Turn of a reasoning segment while saving its distinct scroll anchor', () => {
    const firstQuestion = { ...user(1, 'First'), turn: 1 }
    const secondQuestion = { ...user(5, 'Second'), turn: 2 }
    const chat = chatSnapshotFixture({
      nodes: [firstQuestion, {
        ...assistant(2, 'Answer'),
        blocks: [{ kind: 'reasoning', text: 'Analysis' }, { kind: 'text', text: 'Answer' }],
      }, secondQuestion, assistant(6, 'Recent', 2)],
      turnStarts: new Map([[1, 0], [2, 4]]),
      turnEnds: new Map([[1, 3], [2, 7]]),
    })
    const h = makeHarness({ chat: new ChatSnapshotBuilder().replace({ nodes: chat.nodes.values(), timeline: chat.timeline }) })
    const view = render(<h.ChatView {...h.props} />)
    const [toggle] = view.getAllByRole('button', { name: /^已完成/ })
    if (!toggle) throw new Error('Expected a completed Turn')
    fireEvent.click(toggle)
    const second = view.getByRole('button', { name: '跳转到第 2 轮' })
    fireEvent.click(second)
    expect(second.getAttribute('aria-current')).toBe('true')
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    installScrollMetrics(scroller, 1_000, 300)
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 300, left: 0, right: 400 } as DOMRect)
    const row = view.container.querySelector<HTMLElement>('[data-chat-group-part]:not([data-chat-group-part="response"])')
    if (row === null) throw new Error('Missing reasoning row')
    expect(row.dataset.chatAnchorKey).not.toBe(row.dataset.chatNodeKey)
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [row] })
    try {
      readerScroll(scroller, 100)
      expect(h.chatScroll.read()?.anchorKey).toBe(row.dataset.chatAnchorKey)
      expect(view.getByRole('button', { name: '跳转到第 1 轮' }).getAttribute('aria-current')).toBe('true')
    } finally {
      delete (document as { elementsFromPoint?: unknown }).elementsFromPoint
    }
  })


  it('resolves a hit-tested point to its containing row, never a hidden one', () => {
    const h = makeHarness({ nodes: [user(1, 'q'), assistant(2, 'a')] })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    installScrollMetrics(scroller, 1_000, 300)
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 300, left: 0, right: 400 } as DOMRect)
    const targetRow = view.container.querySelector('[data-chat-anchor-key="fixture:assistant:2"]') as HTMLElement
    const inner = document.createElement('span')
    targetRow.appendChild(inner)
    const hitTest = vi.fn(() => [inner] as Element[])
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: hitTest })
    try {
      readerScroll(scroller, 100)
      expect(hitTest).toHaveBeenCalled()
      expect(h.chatScroll.read()?.anchorKey).toBe('fixture:assistant:2')
      inner.remove()
    } finally {
      delete (document as { elementsFromPoint?: unknown }).elementsFromPoint
    }
  })

  it('paging button loads older and shows its busy label', () => {
    const h = makeHarness({ nodes: [user(5, 'later')], hasMore: true })
    const view = render(<h.ChatView {...h.props} />)
    fireEvent.click(view.getByText('加载更早'))
    expect(h.loadOlder).toHaveBeenCalledTimes(1)
    act(() => { h.set({ loadingOlder: true }) })
    expect(view.getByText('加载中…')).toBeTruthy()
  })

  it('loads older history once when the reader scrolls up to the head', () => {
    const h = makeHarness({ nodes: [user(5, 'later')], hasMore: true })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    let scrollTop = 700
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1_000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value },
    })
    fireEvent.scroll(scroller)
    expect(h.loadOlder).not.toHaveBeenCalled()
    scrollTop = 100
    fireEvent.scroll(scroller)
    fireEvent.scroll(scroller)
    expect(h.loadOlder).toHaveBeenCalledOnce()
  })

  it('keeps a first page that fits the viewport intact until the reader requests older history', () => {
    const h = makeHarness({ nodes: [user(5, 'recent')], hasMore: true, openState: 'loading' })
    const view = render(<h.ChatView {...h.props} />)
    const scroller = view.container.querySelector('[class*="scroll"]') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 240 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 800 })
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => 0, set: () => {} })
    act(() => { h.set({ openState: 'open' }) })
    fireEvent.scroll(scroller)
    expect(h.loadOlder).not.toHaveBeenCalled()
    fireEvent.click(view.getByRole('button', { name: '加载更早' }))
    expect(h.loadOlder).toHaveBeenCalledOnce()
  })

  it('keeps indexed turns visible in the rail and asks the session to materialize an unloaded jump', async () => {
    const h = makeHarness({
      nodes: [user(5, '当前')],
      historyNavigation: {
        state: 'ready',
        asOfSeq: 17,
        totalTurns: 3,
        items: [
          { turn: 1, startSeq: 0, endSeq: 5, prompt: '旧一' },
          { turn: 2, startSeq: 6, endSeq: 11, prompt: '旧二' },
          { turn: 3, startSeq: 12, endSeq: 17, prompt: '当前' },
        ],
        truncated: false,
        error: null,
      },
    })
    const view = render(<h.ChatView {...h.props} />)
    const marks = view.getAllByRole('button').filter(button => button.getAttribute('aria-label')?.startsWith('跳转到第'))
    expect(marks).toHaveLength(3)
    fireEvent.click(marks[0]!)
    await waitFor(() => { expect(h.loadHistoryUntil).toHaveBeenCalledWith(0) })
  })

  it('offers manual paging after automatic recovery even while the turn runs', () => {
    const h = makeHarness({ nodes: [user(5, '当前')], hasMore: true, running: true, historyWindowMode: 'expanding' })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.queryByText('加载更早')).toBeNull()
    expect(view.getByText('正在加载更早的消息…')).toBeTruthy()
    act(() => { h.set({ historyWindowMode: 'tail' }) })
    fireEvent.click(view.getByRole('button', { name: '加载更早' }))
    expect(h.loadOlder).toHaveBeenCalledOnce()
    act(() => { h.set({ running: false, historyWindowMode: 'live' }) })
    expect(view.queryByText('加载更早')).toBeNull()
    act(() => { h.set({ historyWindowMode: 'tail' }) })
    expect(view.getByText('加载更早')).toBeTruthy()
  })

  it('shows open error and loading states', () => {
    const h = makeHarness({
      openState: 'error',
      openError: { code: 'internal', message: 'boom' } as never,
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText(/历史加载失败：boom/)).toBeTruthy()
    const loading = makeHarness({ openState: 'loading' })
    const lv = render(<loading.ChatView {...loading.props} />)
    expect(lv.getByText('载入历史…')).toBeTruthy()
  })

  it('pending waits leave the flow entirely — questions and approvals both take over the composer', () => {
    const h = makeHarness({
      pending: [
        new PendingWait('approval', RpcId('r1'), SID,
          { approvalId: 'ap1', toolName: 'bash' } as PendingWait<'approval'>['payload'], vi.fn()),
        new PendingWait('question', RpcId('r2'), SID,
          { questions: [{ id: 'q1', question: '选择' }] }, vi.fn()),
      ],
    })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.queryByText(/等待回答/)).toBeNull()
    expect(view.queryByText(/等待审批/)).toBeNull()
  })

  it('renders command nodes as durable rows: settled text, error state, executing spinner, run-less soft-fall', () => {
    // Settled success: the bare command name is the title, the outcome text
    // the summary — neither the dispatched `/` nor its arguments reach the row
    // (the settlement text already says what the command did).
    const settled = makeHarness({ nodes: [user(1, 'hi'), command({ args: ' now' })] })
    const view = render(<settled.ChatView {...settled.props} />)
    expect(view.getByText('plan')).toBeTruthy()
    expect(view.queryByText('/plan')).toBeNull()
    expect(view.queryByText('/plan now')).toBeNull()
    expect(view.getByText('已进入 plan mode')).toBeTruthy()

    // Error outcome flips the row state; a text-less error gets the default copy.
    const failed = makeHarness({
      nodes: [command({ seq: 6, commandId: 'cmd-2' as CommandNode['commandId'], outcome: { kind: 'error' } })],
    })
    const fv = render(<failed.ChatView {...failed.props} />)
    expect(fv.container.querySelector('[data-state="error"]')).not.toBeNull()
    expect(fv.getByText('命令失败')).toBeTruthy()
    expect(fv.getByText('失败')).toBeTruthy()

    // Still executing: running state with the executing copy.
    const executing = makeHarness({
      nodes: [command({ seq: 7, commandId: 'cmd-3' as CommandNode['commandId'], outcome: null })],
    })
    const xv = render(<executing.ChatView {...executing.props} />)
    expect(xv.container.querySelector('[data-state="running"]')).not.toBeNull()
    expect(xv.getByText('执行中…')).toBeTruthy()
    expect(xv.getByText('运行中')).toBeTruthy()

    // Cross-window soft-fall (run page truncated): generic title, outcome preserved.
    const orphan = makeHarness({
      nodes: [command({ seq: 8, commandId: 'cmd-4' as CommandNode['commandId'], name: null, args: null, outcome: { kind: 'success' } })],
    })
    const ov = render(<orphan.ChatView {...orphan.props} />)
    expect(ov.getByText('命令')).toBeTruthy()
    expect(ov.getByText('已完成')).toBeTruthy()
  })

  it('renders /compact as one stateful disclosure from running through completion', () => {
    const running = command({
      commandId: 'cmd-compact' as CommandNode['commandId'],
      name: 'compact',
      outcome: null,
    })
    const h = makeHarness({ nodes: [running] })
    const view = render(<h.ChatView {...h.props} />)
    expect(view.getByText('正在压缩…')).toBeTruthy()
    expect(view.container.querySelector('[data-state="running"]')).not.toBeNull()

    act(() => {
      h.set({
        nodes: [{
          ...running,
          outcome: {
            kind: 'success',
            text: 'Compacted 16 history items (~11309 tokens).',
            sourceEventSeq: 7,
          },
        }, compaction()],
      })
    })

    expect(view.queryByText('正在压缩…')).toBeNull()
    expect(view.queryByText('上下文已压缩')).toBeNull()
    expect(view.getByText('已压缩 16 条历史记录（约 11309 tokens）')).toBeTruthy()
    const row = view.getByRole('button', { name: /compact/ })
    expect(row.getAttribute('aria-expanded')).toBe('false')
    expect(row.querySelector('[data-compaction-icon="context"]')).not.toBeNull()
    expect(row.querySelector('[data-compaction-disclosure="collapsed"]')).not.toBeNull()
    expect(view.queryByText('保留的事实。')).toBeNull()
    fireEvent.click(row)
    expect(row.getAttribute('aria-expanded')).toBe('true')
    expect(row.querySelector('[data-compaction-disclosure="expanded"]')).not.toBeNull()
    expect(view.getByRole('heading', { name: '压缩摘要' })).toBeTruthy()
  })

  it('keeps /compact no-history and error settlements on the generic command row', () => {
    const noHistory = makeHarness({
      nodes: [command({
        name: 'compact',
        outcome: { kind: 'success', text: 'No compactable history yet.' },
      })],
    })
    const noHistoryView = render(<noHistory.ChatView {...noHistory.props} />)
    expect(noHistoryView.getByText('No compactable history yet.')).toBeTruthy()
    expect(noHistoryView.queryByRole('button')).toBeNull()

    const failed = makeHarness({
      nodes: [command({
        commandId: 'cmd-compact-failed' as CommandNode['commandId'],
        name: 'compact',
        outcome: { kind: 'error', text: 'Compaction cancelled.' },
      })],
    })
    const failedView = render(<failed.ChatView {...failed.props} />)
    expect(failedView.getByText('Compaction cancelled.')).toBeTruthy()
    expect(failedView.container.querySelector('[data-state="error"]')).not.toBeNull()
  })
})
