import { describe, expect, it, vi } from 'vitest'
import type {
  ChatConversationViewNode, ChatSnapshot, ConversationEventInput,
  ConversationMatch, ConversationNodeDefinition, ConversationViewDefinition,
} from '@deepseek-ai/dsh-client-runtime/client'
import { ConversationNodeAssembler } from '@deepseek-ai/dsh-client-runtime/client'
import { LlmAttemptId } from '@deepseek-ai/dsh-llm/brand'
import { assistantDefinition } from '../src/client/conversation-nodes/assistant.ts'
import { chatViewDefinition } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'
import { commandDefinition } from '../src/client/conversation-nodes/command.ts'
import { compactionDefinition } from '../src/client/conversation-nodes/compaction.ts'
import { unknownFallbackDefinition } from '../src/client/conversation-nodes/fallback.ts'
import { nextStepInboxDefinition, nextTurnInboxDefinition } from '../src/client/conversation-nodes/inbox.ts'
import { inheritedHistoryDefinition } from '../src/client/conversation-nodes/inherited-history.ts'
import { developerMessageDefinition, messageDefinition } from '../src/client/conversation-nodes/message.ts'
import { retryDefinition } from '../src/client/conversation-nodes/retry.ts'
import { systemPromptDefinition } from '../src/client/conversation-nodes/system-prompt.ts'
import { toolDefinition } from '../src/client/conversation-nodes/tool.ts'
import { turnErrorDefinition } from '../src/client/conversation-nodes/turn-error.ts'
import { turnMaxTokensDefinition } from '../src/client/conversation-nodes/turn-max-tokens.ts'
import { turnTailDefinition } from '../src/client/conversation-nodes/turn-tail.ts'
import { turnProcessDefinition } from '../src/client/conversation-nodes/turn-process.ts'
import type {
  AssistantChatData, ManualCompactionChatData, RetryChatData, ToolChatData, TurnTailChatData,
} from '../src/client/contract/chat-nodes.ts'

const DEFINITIONS: readonly ConversationNodeDefinition[] = [
  nextStepInboxDefinition,
  nextTurnInboxDefinition,
  messageDefinition,
  inheritedHistoryDefinition,
  developerMessageDefinition,
  assistantDefinition,
  toolDefinition,
  commandDefinition,
  compactionDefinition,
  retryDefinition,
  systemPromptDefinition,
  turnErrorDefinition,
  turnMaxTokensDefinition,
  turnTailDefinition,
  turnProcessDefinition,
]

class TestEventDefinitions {
  entries(): readonly ConversationNodeDefinition[] {
    return DEFINITIONS
  }

  fallbackEntry(): ConversationNodeDefinition {
    return unknownFallbackDefinition
  }
}

class TestViewDefinitions {
  entries(): readonly ConversationViewDefinition[] {
    return [chatViewDefinition]
  }
}

function at(
  seq: number,
  type: string,
  data: unknown,
  extra: Record<string, unknown> = {},
): ConversationEventInput {
  return {
    event: {
      seq,
      time: 1_700_000_000_000 + seq,
      type,
      data,
      ...extra,
    } as unknown as ConversationEventInput['event'],
    view: undefined,
  }
}

function match(input: ConversationEventInput): ConversationMatch {
  return {
    ...input,
    role: 'update',
    location: { kind: 'unresolved' },
  }
}

function assembler(entries: readonly ConversationEventInput[] = [], hasMore = false): ConversationNodeAssembler {
  const value = new ConversationNodeAssembler(new TestEventDefinitions(), new TestViewDefinitions())
  value.replaceWindow(entries, hasMore)
  value.flush()
  return value
}

function snapshot(value: ConversationNodeAssembler): ChatSnapshot {
  const current = value.snapshot('chat') as ChatSnapshot | undefined
  if (current === undefined) throw new Error('chat view was not registered')
  return current
}

function node(value: ChatSnapshot, kind: string): ChatConversationViewNode | undefined {
  return value.nodes.values().find(candidate => candidate.kind === kind)
}

function textMessage(id: string, text: string) {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

function assistantMessage(id: string, text: string) {
  return {
    id,
    role: 'assistant',
    content: [{ type: 'text', text }],
    source: { kind: 'model', provider: 'fake', model: 'fake' },
  }
}

function toolResult(callId: string, text: string) {
  return {
    id: `result-${callId}`,
    role: 'tool',
    source: { kind: 'tool', callId },
    toolCallId: callId,
    isError: false,
    content: [{
      type: 'tool-result',
      toolCallId: callId,
      content: [{ type: 'text', text }],
      isError: false,
    }],
  }
}

describe('built-in conversation node Definitions', () => {
  it('updates live navigation without reading completed turns', () => {
    const history: ConversationEventInput[] = []
    for (let turn = 1; turn <= 240; turn++) {
      const seq = history.length + 1
      history.push(
        at(seq, 'turn/start', { turn }),
        at(seq + 1, 'step/start', { turn, step: 1 }),
        at(seq + 2, 'user/message', textMessage(`user-${String(turn)}`, `Question ${String(turn)}`), { surfaceOp: 'append' }),
        at(seq + 3, 'assistant/message', {
          stream: [], turn, step: 1,
          message: assistantMessage(`assistant-${String(turn)}`, `Answer ${String(turn)}`),
        }, { surfaceOp: 'append' }),
        at(seq + 4, 'step/end', { turn, step: 1 }),
        at(seq + 5, 'turn/end', { turn, reason: { kind: 'completed' } }),
      )
    }
    const seq = history.length + 1
    const value = assembler([
      ...history,
      at(seq, 'turn/start', { turn: 241 }),
      at(seq + 1, 'step/start', { turn: 241, step: 1 }),
      at(seq + 2, 'assistant/live-chunk', {
        attemptId: 'live', turn: 241, step: 1,
        chunk: { type: 'text-delta', index: 0, text: 'Reply' },
      }),
    ])
    const before = snapshot(value)
    const markers = before.navigation.items().slice(0, 240)
    const historicalKeys = new Set(before.order.filter((key) => {
      const location = before.nodes.get(key)?.location
      return (location?.kind === 'turn' || location?.kind === 'step') && location.turn.turn <= 240
    }))
    const readTurn = vi.spyOn(before.locations, 'getTurn')
    const readNode = vi.spyOn(before.nodes, 'get')
    try {
      for (let chunk = 0; chunk < 20; chunk++) {
        value.append(at(seq + 3 + chunk, 'assistant/live-chunk', {
          attemptId: 'live', turn: 241, step: 1,
          chunk: { type: 'text-delta', index: 0, text: ' more' },
        }))
        value.flush()
      }
      const after = snapshot(value)
      expect(after.navigation.items().at(-1)?.response).toBe(`Reply${' more'.repeat(20)}`)
      expect(readTurn.mock.calls.filter(([turn]) => turn <= 240)).toHaveLength(0)
      expect(readNode.mock.calls.filter(([key]) => historicalKeys.has(key))).toHaveLength(0)
      expect(after.navigation.items().slice(0, 240).every((item, index) => item === markers[index])).toBe(true)
      expect(after.order).toBe(before.order)
    } finally {
      readTurn.mockRestore()
      readNode.mockRestore()
    }
  })

  it('frame-batches every assistant chunk while structural updates publish immediately', () => {
    for (const [seq, chunkType] of [
      [1, 'text-delta'],
      [2, 'block-start'],
      [3, 'block-end'],
    ] as const) {
      const chunk = match(at(seq, 'assistant/live-chunk', { chunk: { type: chunkType } }))
      expect(assistantDefinition.publication?.(chunk)).toBe('animation-frame')
      expect(turnProcessDefinition.publication?.(chunk)).toBe('animation-frame')
    }

    for (const [seq, chunkType] of [[4, 'usage'], [5, 'finish']] as const) {
      const chunk = match(at(seq, 'assistant/live-chunk', { chunk: { type: chunkType } }))
      expect(assistantDefinition.publication?.(chunk)).toBe('none')
      expect(turnProcessDefinition.publication?.(chunk)).toBe('none')
    }

    for (const [seq, type] of [
      [10, 'turn/start'],
      [11, 'turn/end'],
      [12, 'step/end'],
      [13, 'assistant/message'],
      [14, 'tool/call'],
      [15, 'tool/result'],
    ] as const) {
      const structural = match(at(seq, type, {}))
      expect(turnProcessDefinition.publication?.(structural)).toBe('immediate')
      if (type === 'assistant/message') expect(assistantDefinition.publication?.(structural)).toBe('immediate')
    }

    expect(assistantDefinition.publication?.(match(at(16, 'step/start', {})))).toBe('none')
  })

  it.each(['replay', 'settlement'])('keeps first-token timing across retry on %s', (path) => {
    const start = [at(1, 'turn/start', { turn: 1 }), at(100, 'step/start', { turn: 1, step: 1 })]
    const attemptId = LlmAttemptId('first')
    const step = { turn: 1, step: 1 }
    const chunk = { type: 'text-delta', index: 0, text: 'first' }
    const attempt = at(500, 'assistant/attempt', {
      ...step, stream: [{ type: 'chunk', time: 1_700_000_000_300, chunk }],
    })
    const end = [
      at(501, 'llm/retry', {
        ...step, retryId: 'timing', provider: 'fake', mode: 'normal', policyKey: 'fake-normal',
        retry: 1, maxRetries: 2, delayMs: 10, failure: { code: 'TRANSPORT', message: 'temporary' },
      }),
      at(3300, 'assistant/message', {
        ...step, message: assistantMessage('final', 'done'),
        stream: [{ type: 'chunk', time: 1_700_000_002_300, chunk: { ...chunk, text: 'done' } }],
        usage: { inputTokens: 1, outputTokens: 100, totalTokens: 101, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }, { surfaceOp: 'append' }),
      at(3301, 'step/end', step),
      at(3302, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]
    const value = path === 'replay' ? assembler([...start, attempt, ...end])
      : assembler([...start, at(300, 'assistant/live-chunk', { ...step, attemptId, chunk })])
    if (path === 'settlement') {
      value.settleAssistant(attemptId, attempt)
      for (const event of end) value.append(event)
      value.flush()
    }
    const chat = snapshot(value)
    expect(node(chat, 'turn-tail')?.data).toMatchObject({ ttftMs: 200, tokensPerSecond: 100 / 3 })
    expect((node(chat, 'assistant-step')?.data as AssistantChatData).finalNode?.blocks)
      .toMatchObject([{ kind: 'text', text: 'done' }])
  })

  it('keeps compact Assistant attempts in the turn tail so exact usage remains visible after replay', () => {
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'step/start', { turn: 1, step: 1 }),
      at(3, 'assistant/attempt', {
        turn: 1,
        step: 1,
        stream: [
          { type: 'chunk', time: 3_000, chunk: { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 17, cacheReadTokens: 5, cacheWriteTokens: 0 } } },
        ],
      }),
      at(4, 'step/end', { turn: 1, step: 1 }),
      at(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])
    const tail = node(snapshot(value), 'turn-tail')
    expect(tail?.data).toMatchObject({
      turn: 1,
      tokenUsage: {
        uncachedInputTokens: 10,
        cacheReadTokens: 5,
        cacheWriteTokens: 0,
        outputTokens: 2,
        totalTokens: 17,
      },
    })
  })

  it('projects turn process evidence, counts delegation tools precisely, and keeps answer anchors', () => {
    const empty = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'step/start', { turn: 1, step: 1 }),
      at(3, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'legacy' } } }),
    ])
    // A closed turn owns a process row even without assistant evidence, so
    // transcript members it leaves behind still fold under it.
    expect(node(snapshot(empty), 'turn-process')?.data).toMatchObject({
      turn: 1, messageCount: 0, toolCallCount: 0, subagentCount: 0, answerAnchorSeq: null,
    })

    const value = assembler([
      at(10, 'turn/start', { turn: 2 }),
      at(11, 'step/start', { turn: 2, step: 1 }),
      at(12, 'assistant/message', {
        stream: [],
        turn: 2,
        step: 1,
        message: assistantMessage('process-checking', 'checking'),
      }, { surfaceOp: 'append' }),
      at(13, 'tool/call', { turn: 2, step: 1, callId: 'ordinary', name: 'manage_agent', arguments: '{}' }),
      at(14, 'tool/call', { turn: 2, step: 1, callId: 'delegate', name: 'subagent', arguments: '{}' }),
      at(15, 'step/end', { turn: 2, step: 1 }),
      at(16, 'step/start', { turn: 2, step: 2 }),
      at(17, 'tool/call', { turn: 2, step: 2, callId: 'fork', name: 'subagent_fork', arguments: '{}' }),
      at(18, 'llm/retry', {
        retryId: 'retry-process', turn: 2, step: 2, provider: 'fake', mode: 'normal',
        policyKey: 'fake-normal', retry: 1, maxRetries: 2, delayMs: 10,
        failure: { code: 'TRANSPORT', message: 'temporary' },
      }),
      at(19, 'assistant/message', {
        stream: [],
        turn: 2,
        step: 2,
        message: assistantMessage('process-answer', 'done'),
      }, { surfaceOp: 'append' }),
      at(20, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ])
    const process = node(snapshot(value), 'turn-process')
    expect(process?.data).toMatchObject({
      turn: 2,
      messageCount: 1,
      toolCallCount: 1,
      subagentCount: 2,
      answerAnchorSeq: 19,
    })

    const interrupted = assembler([
      at(20, 'turn/start', { turn: 3 }),
      at(21, 'step/start', { turn: 3, step: 1 }),
      at(22, 'tool/call', { turn: 3, step: 1, callId: 'cancelled', name: 'read', arguments: '{}' }),
      at(23, 'turn/end', { turn: 3, reason: { kind: 'aborted', reason: { kind: 'legacy' } } }),
    ])
    expect(node(snapshot(interrupted), 'turn-process')?.data).toMatchObject({
      turn: 3,
      toolCallCount: 1,
      answerAnchorSeq: null,
    })
  })

  it('keeps system prompts empty-safe and recoverable across repeated messages and pagination', () => {
    const prompt = (id: string, text: string) => ({
      turn: 1,
      step: 1,
      message: {
        role: 'system',
        id,
        content: [{ type: 'text', text }],
        source: { kind: 'plugin', plugin: 'test' },
      },
    })
    const empty = assembler([
      at(1, 'system/message', prompt('system-1', ''), { surfaceOp: 'append' }),
      at(2, 'system/message', prompt('system-2', '   '), { surfaceOp: 'append' }),
    ])
    expect(snapshot(empty).nodes.values().filter(candidate => candidate.kind === 'system-prompt')).toHaveLength(0)

    const value = assembler([
      at(10, 'system/message', prompt('system-10', 'current system'), { surfaceOp: 'append' }),
      at(11, 'system/message', prompt('system-11', 'updated system'), { surfaceOp: 'append' }),
    ], true)
    const before = snapshot(value).order
      .map(key => snapshot(value).nodes.get(key))
      .filter((candidate): candidate is ChatConversationViewNode => candidate?.kind === 'system-prompt')
    expect(before.map(candidate => candidate.data)).toEqual([
      { text: 'current system' },
      { text: 'updated system' },
    ])

    value.prepend([
      at(1, 'system/message', prompt('system-1', 'cold-recovered system'), { surfaceOp: 'append' }),
    ], false)
    value.flush()
    const current = snapshot(value)
    const after = current.order
      .map(key => current.nodes.get(key))
      .filter((candidate): candidate is ChatConversationViewNode => candidate?.kind === 'system-prompt')
    expect(after.map(candidate => candidate.data)).toEqual([
      { text: 'cold-recovered system' },
      { text: 'current system' },
      { text: 'updated system' },
    ])
    expect(after.slice(1).map(candidate => candidate.key)).toEqual(before.map(candidate => candidate.key))
  })

  it('renders a surface system/message as the system-prompt row, skipping empty content', () => {
    const value = assembler([
      at(3, 'system/message', {
        turn: 1,
        step: 1,
        message: {
          role: 'system',
          content: [{ type: 'text', text: 'surface system prompt' }],
          source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' },
          id: 'system-1',
        },
      }, { surfaceOp: 'append' }),
    ])
    const nodes = [...snapshot(value).nodes.values()]
      .filter((candidate): candidate is ChatConversationViewNode => candidate?.kind === 'system-prompt')
    expect(nodes.map(candidate => candidate.data)).toEqual([{ text: 'surface system prompt' }])

    const empty = assembler([
      at(4, 'system/message', {
        turn: 1,
        step: 1,
        message: {
          role: 'system',
          content: [{ type: 'text', text: '   ' }],
          source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' },
          id: 'system-2',
        },
      }, { surfaceOp: 'append' }),
    ])
    expect([...snapshot(empty).nodes.values()].filter(candidate => candidate?.kind === 'system-prompt'))
      .toHaveLength(0)
  })

  it('keeps one keyed Assistant node while streaming settles and materializes interruption from Location', () => {
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'step/start', { turn: 1, step: 1 }),
      at(3, 'assistant/live-chunk', {
        attemptId: 'a1',
        turn: 1,
        step: 1,
        chunk: { type: 'text-delta', index: 0, text: 'streaming' },
      }),
    ])
    const runningSnapshot = snapshot(value)
    const running = node(runningSnapshot, 'assistant-step')
    expect(running?.data).toMatchObject({ status: 'running', blocks: [{ kind: 'text', text: 'streaming' }] })
    const order = runningSnapshot.order

    value.append(at(4, 'assistant/message', {
      stream: [],
      turn: 1,
      step: 1,
      message: assistantMessage('assistant-1', 'settled'),
    }, { surfaceOp: 'append' }))
    value.flush()

    const settledSnapshot = snapshot(value)
    const settled = node(settledSnapshot, 'assistant-step')
    expect(settled?.key).toBe(running?.key)
    expect(settledSnapshot.order).toBe(order)
    expect(settled?.data).toMatchObject({ status: 'settled', blocks: [{ kind: 'text', text: 'settled' }] })

    const interruptedValue = assembler([
      at(10, 'turn/start', { turn: 2 }),
      at(11, 'step/start', { turn: 2, step: 1 }),
      at(12, 'assistant/live-chunk', {
        attemptId: 'a1',
        turn: 2,
        step: 1,
        chunk: { type: 'text-delta', index: 0, text: 'partial' },
      }),
      at(13, 'step/end', { turn: 2, step: 1 }),
    ])
    const interrupted = node(snapshot(interruptedValue), 'assistant-step')
    expect(interrupted?.data).toMatchObject({ status: 'interrupted' })
    expect((interrupted?.data as AssistantChatData).finalNode?.interrupted).toBe(true)

    const markedValue = assembler([
      at(20, 'turn/start', { turn: 3 }),
      at(21, 'step/start', { turn: 3, step: 1 }),
      at(22, 'assistant/message', {
        stream: [],
        turn: 3,
        step: 1,
        message: assistantMessage('assistant-3', 'cut short'),
        interrupted: true,
      }, { surfaceOp: 'append' }),
    ])
    const marked = node(snapshot(markedValue), 'assistant-step')
    expect(marked?.data).toMatchObject({ status: 'interrupted', blocks: [{ kind: 'text', text: 'cut short' }] })
    expect((marked?.data as AssistantChatData).finalNode?.interrupted).toBe(true)

    const hiddenValue = assembler([
      at(20, 'turn/start', { turn: 3 }),
      at(21, 'step/start', { turn: 3, step: 1 }),
      at(22, 'llm/retry', {
        retryId: 'retry-hidden',
        turn: 3,
        step: 1,
        provider: 'fake',
        mode: 'normal',
        policyKey: 'fake-normal',
        retry: 1,
        maxRetries: 2,
        delayMs: 10,
        failure: { code: 'TRANSPORT', message: 'temporary' },
      }),
    ])
    expect(node(snapshot(hiddenValue), 'assistant-step')).toBeUndefined()

    const toolOnlyValue = assembler([
      at(30, 'turn/start', { turn: 4 }),
      at(31, 'step/start', { turn: 4, step: 1 }),
      at(32, 'assistant/live-chunk', {
        attemptId: 'a1',
        turn: 4,
        step: 1,
        chunk: { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'read', argumentsDelta: '' },
      }),
      at(33, 'assistant/message', {
        stream: [],
        turn: 4,
        step: 1,
        message: {
          ...assistantMessage('assistant-tool-only', ''),
          content: [{ type: 'tool-call', id: 'call-1', name: 'read', arguments: '{}' }],
        },
      }, { surfaceOp: 'append' }),
    ])
    const toolOnlySnapshot = snapshot(toolOnlyValue)
    expect(toolOnlySnapshot.order.map(key => toolOnlySnapshot.nodes.get(key)?.kind)).toEqual(['turn-process', 'tool-call'])
    expect(node(toolOnlySnapshot, 'tool-call')?.data).toMatchObject({ root: { phase: 'preparing' } })
    expect(node(toolOnlySnapshot, 'assistant-step')?.visibility).toBe('hidden')
    expect(toolOnlySnapshot.legacy.nodes).toMatchObject([{
      kind: 'assistant',
      seq: 33,
      timing: { firstTokenTime: 1_700_000_000_032 },
    }])

    const interruptedToolOnlyValue = assembler([
      at(35, 'turn/start', { turn: 5 }),
      at(36, 'step/start', { turn: 5, step: 1 }),
      at(37, 'assistant/live-chunk', {
        attemptId: 'a1',
        turn: 5,
        step: 1,
        chunk: { type: 'tool-call-delta', index: 0, id: 'call-2', name: 'read', argumentsDelta: '' },
      }),
      at(38, 'step/end', { turn: 5, step: 1 }),
    ])
    const interruptedToolOnly = node(snapshot(interruptedToolOnlyValue), 'assistant-step')
    expect(interruptedToolOnly?.visibility).toBe('visible')
    expect(interruptedToolOnly?.data).toMatchObject({ status: 'interrupted' })

    const retryTimingValue = assembler([
      at(50, 'turn/start', { turn: 6 }),
      at(51, 'step/start', { turn: 6, step: 1 }),
      at(52, 'assistant/live-chunk', {
        attemptId: 'a1',
        turn: 6,
        step: 1,
        chunk: { type: 'text-delta', index: 0, text: 'first attempt' },
      }),
      at(53, 'llm/retry', {
        retryId: 'retry-timing', turn: 6, step: 1, provider: 'fake', mode: 'normal',
        policyKey: 'fake-normal', retry: 1, maxRetries: 2, delayMs: 10,
        failure: { code: 'TRANSPORT', message: 'temporary' },
      }),
      at(54, 'assistant/live-chunk', {
        attemptId: 'a1',
        turn: 6,
        step: 1,
        chunk: { type: 'text-delta', index: 0, text: 'second attempt' },
      }),
      at(55, 'assistant/message', {
        stream: [],
        turn: 6,
        step: 1,
        message: assistantMessage('assistant-retried', 'done'),
      }, { surfaceOp: 'append' }),
    ])
    const retryTiming = (node(snapshot(retryTimingValue), 'assistant-step')?.data as AssistantChatData).finalNode
    expect(retryTiming?.timing?.firstTokenTime).toBe(1_700_000_000_052)

    const partialWindow = assembler([
      at(40, 'assistant/live-chunk', {
        attemptId: 'a1',
        turn: 5,
        step: 2,
        chunk: { type: 'text-delta', index: 0, text: 'loaded partial' },
      }),
      at(41, 'step/end', { turn: 5, step: 2 }),
    ], true)
    const recovered = node(snapshot(partialWindow), 'assistant-step')
    expect(recovered?.data).toMatchObject({
      status: 'interrupted',
      blocks: [{ kind: 'text', text: 'loaded partial' }],
    })
  })

  it('withholds tagged thinking while the chat Assistant node accumulates deltas', () => {
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'step/start', { turn: 1, step: 1 }),
      at(3, 'assistant/live-chunk', {
        attemptId: 'a1',
        turn: 1,
        step: 1,
        chunk: { type: 'block-start', index: 0, blockType: 'text' },
      }),
      at(4, 'assistant/live-chunk', {
        attemptId: 'a1',
        turn: 1,
        step: 1,
        chunk: { type: 'text-delta', index: 0, text: '<thi' },
      }),
    ])
    expect(node(snapshot(value), 'assistant-step')).toBeUndefined()

    value.append(at(5, 'assistant/live-chunk', {
      attemptId: 'a1',
      turn: 1,
      step: 1,
      chunk: { type: 'text-delta', index: 0, text: 'nking>private</thinking>answer' },
    }))
    value.flush()
    expect(node(snapshot(value), 'assistant-step')?.data).toMatchObject({ blocks: [{ kind: 'text', text: 'answer' }] })
  })

  it('keeps one keyed Tool node from running through settlement and replays nested dispatch after prepend', () => {
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'step/start', { turn: 1, step: 1 }),
      at(3, 'tool/call', { turn: 1, step: 1, callId: 'root', name: 'code', arguments: '{}' }),
    ])
    const runningSnapshot = snapshot(value)
    const running = node(runningSnapshot, 'tool-call')
    expect((running?.data as ToolChatData).root).toMatchObject({ callId: 'root', name: 'code' })
    const order = runningSnapshot.order

    value.append(at(4, 'tool/result', {
      turn: 1,
      step: 1,
      message: toolResult('root', 'done'),
    }, { surfaceOp: 'append' }))
    value.flush()

    const settledSnapshot = snapshot(value)
    const settled = node(settledSnapshot, 'tool-call')
    expect(settled?.key).toBe(running?.key)
    expect(settledSnapshot.order).toBe(order)
    expect((settled?.data as ToolChatData).root).toMatchObject({ kind: 'tool-result', callId: 'root' })

    const history = assembler([
      at(14, 'tool/ptc-dispatch-start', {
        rootCallId: 'history-root',
        parentCallId: 'history-root',
        subCallId: 'child',
        name: 'read',
        arguments: { path: 'README.md' },
      }),
      at(15, 'tool/ptc-dispatch', {
        rootCallId: 'history-root',
        parentCallId: 'history-root',
        subCallId: 'child',
        name: 'read',
        arguments: { path: 'README.md' },
        isError: true,
        error: { name: 'AutoReviewDeniedError', code: 'AUTO_REVIEW_DENIED', reason: 'blocked' },
        content: [{ type: 'text', text: 'contents' }],
        meta: { cwd: '/selected', path: '/selected/README.md' },
      }),
      at(16, 'tool/result', {
        turn: 2,
        step: 1,
        message: toolResult('history-root', 'root done'),
      }, { surfaceOp: 'append' }),
    ], true)
    const before = node(snapshot(history), 'tool-call')
    expect((before?.data as ToolChatData).root.subCalls).toMatchObject([
      {
        kind: 'tool-result', callId: 'child', parentCallId: 'history-root', call: { name: 'read' },
        error: { name: 'AutoReviewDeniedError', code: 'AUTO_REVIEW_DENIED', reason: 'blocked' },
        meta: { cwd: '/selected', path: '/selected/README.md' },
      },
    ])

    history.prepend([
      at(10, 'turn/start', { turn: 2 }),
      at(11, 'step/start', { turn: 2, step: 1 }),
      at(13, 'tool/call', {
        turn: 2,
        step: 1,
        callId: 'history-root',
        name: 'code',
        arguments: '{}',
      }),
    ], false)
    history.flush()

    const after = node(snapshot(history), 'tool-call')
    expect(after?.key).toBe(before?.key)
    expect((after?.data as ToolChatData).root.subCalls).toMatchObject([
      {
        kind: 'tool-result', callId: 'child', parentCallId: 'history-root', call: { name: 'read' },
        error: { name: 'AutoReviewDeniedError', code: 'AUTO_REVIEW_DENIED', reason: 'blocked' },
        meta: { cwd: '/selected', path: '/selected/README.md' },
      },
    ])

    const firstChild = (after?.data as ToolChatData).root.subCalls[0]
    history.append(at(17, 'tool/ptc-dispatch-start', {
      rootCallId: 'history-root',
      parentCallId: 'history-root',
      subCallId: 'second-child',
      name: 'write',
      arguments: { path: 'out.txt' },
    }))
    history.flush()
    const withSecondChild = node(snapshot(history), 'tool-call')
    expect((withSecondChild?.data as ToolChatData).root.subCalls[0]).toBe(firstChild)
  })

  it('anchors one inherited history separator at the most recent inherited seed, including after paging', () => {
    const value = assembler([
      at(6, 'session/end-seed', { inherited: true }),
      at(7, 'session/end-seed', {}),
      at(8, 'user/message', textMessage('own', 'own question'), { surfaceOp: 'append' }),
    ], true)
    value.prepend([
      at(1, 'user/message', textMessage('inherited', 'inherited question'), { surfaceOp: 'append' }),
      at(2, 'session/end-seed', { inherited: true }),
    ], false)
    value.flush()
    const { nodes, order } = snapshot(value)
    const separators = order.map(key => nodes.get(key)).filter(n => n?.kind === 'inherited-history')
    expect(separators.map(n => n?.anchorSeq)).toEqual([6])
  })

  it('prepends an older turn without replacing already materialized nodes', () => {
    const value = assembler([
      at(20, 'turn/start', { turn: 2 }),
      at(21, 'user/message', textMessage('newer-user', 'newer'), { surfaceOp: 'append' }),
      at(22, 'step/start', { turn: 2, step: 1 }),
      at(23, 'assistant/message', {
        stream: [],
        turn: 2,
        step: 1,
        message: assistantMessage('newer-assistant', 'newer answer'),
      }, { surfaceOp: 'append' }),
      at(24, 'step/end', { turn: 2, step: 1 }),
      at(25, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
    ], true)
    const before = snapshot(value)
    const existing = before.nodes.get(before.order.find(key => before.nodes.get(key)?.kind === 'assistant-step') ?? '')
    const store = before.nodes

    value.prepend([
      at(10, 'turn/start', { turn: 1 }),
      at(11, 'user/message', textMessage('older-user', 'older'), { surfaceOp: 'append' }),
      at(12, 'step/start', { turn: 1, step: 1 }),
      at(13, 'assistant/message', {
        stream: [],
        turn: 1,
        step: 1,
        message: assistantMessage('older-assistant', 'older answer'),
      }, { surfaceOp: 'append' }),
      at(14, 'step/end', { turn: 1, step: 1 }),
      at(15, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ], false)
    value.flush()

    const after = snapshot(value)
    expect(after.nodes).toBe(store)
    expect(after.nodes.get(existing?.key ?? '')).toBe(existing)
    expect(after.order).toHaveLength(before.order.length + 4)
    expect(after.order.map(key => after.nodes.get(key)?.kind)).toEqual([
      'user', 'turn-process', 'assistant-step', 'turn-tail',
      'user', 'turn-process', 'assistant-step', 'turn-tail',
    ])
  })

  it('appends a later turn without replacing nodes from the completed turn', () => {
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'user/message', textMessage('first-user', 'first'), { surfaceOp: 'append' }),
      at(3, 'step/start', { turn: 1, step: 1 }),
      at(4, 'assistant/message', {
        stream: [],
        turn: 1,
        step: 1,
        message: assistantMessage('first-assistant', 'first answer'),
      }, { surfaceOp: 'append' }),
      at(5, 'step/end', { turn: 1, step: 1 }),
      at(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])
    const before = snapshot(value)
    const oldOrder = before.order
    const oldNodes = oldOrder.map(key => before.nodes.get(key))

    value.append(at(7, 'turn/start', { turn: 2 }))
    value.append(at(8, 'user/message', textMessage('second-user', 'second'), { surfaceOp: 'append' }))
    value.flush()

    const after = snapshot(value)
    expect(after.nodes).toBe(before.nodes)
    expect(after.order.slice(0, oldOrder.length)).toEqual(oldOrder)
    expect(oldOrder.map(key => after.nodes.get(key))).toEqual(oldNodes)
    expect(after.order.map(key => after.nodes.get(key)?.kind)).toEqual([
      'user', 'turn-process', 'assistant-step', 'turn-tail', 'user', 'turn-process',
    ])
  })

  it('keeps branching unavailable when a tool result follows the closing Assistant', () => {
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'step/start', { turn: 1, step: 1 }),
      at(3, 'assistant/message', {
        stream: [],
        turn: 1,
        step: 1,
        message: assistantMessage('assistant-before-tool', 'running a tool'),
      }, { surfaceOp: 'append' }),
      at(4, 'tool/call', { turn: 1, step: 1, callId: 'late-tool', name: 'read', arguments: '{}' }),
      at(5, 'tool/result', {
        turn: 1,
        step: 1,
        message: toolResult('late-tool', 'done'),
      }, { surfaceOp: 'append' }),
      at(6, 'step/end', { turn: 1, step: 1 }),
      at(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])

    const tail = node(snapshot(value), 'turn-tail')?.data as TurnTailChatData
    expect(tail.closing?.finalNode.seq).toBe(3)
    expect(tail.branchUnavailable).toBe(true)
  })

  it('replays inbox predecessors after prepend and reclassifies the dependent message as steering', () => {
    const value = assembler([
      at(3, 'user/message', textMessage('steer-1', 'change direction'), { surfaceOp: 'append' }),
    ], true)
    const before = node(snapshot(value), 'user')
    expect(before).toBeDefined()

    value.prepend([
      at(1, 'agent/inbox/spliced', {
        target: 'next-step',
        start: 0,
        inserted: [textMessage('steer-1', 'change direction')],
      }),
      at(2, 'agent/inbox/spliced', {
        target: 'next-step',
        start: 0,
        removedCount: 1,
        inserted: [],
      }),
    ], false)
    value.flush()

    const after = node(snapshot(value), 'steering')
    expect(after?.key).toBe(before?.key)
    expect(after?.data).toMatchObject({ kind: 'steering', messageId: 'steer-1' })
    expect(node(snapshot(value), 'user')).toBeUndefined()
  })

  it('anchors the finalized Turn tail at the recorded turn/end, after claimed steering', () => {
    const steering = textMessage('steer-after-answer', 'change direction')
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'step/start', { turn: 1, step: 1 }),
      at(3, 'assistant/message', {
        stream: [],
        turn: 1,
        step: 1,
        message: assistantMessage('assistant-before-steering', 'initial answer'),
      }, { surfaceOp: 'append' }),
      at(4, 'agent/inbox/spliced', {
        target: 'next-step',
        start: 0,
        inserted: [steering],
      }),
      at(5, 'agent/inbox/spliced', {
        target: 'next-step',
        start: 0,
        removedCount: 1,
        inserted: [],
      }),
      at(6, 'user/message', steering, { surfaceOp: 'append' }),
      at(7, 'step/end', { turn: 1, step: 1 }),
      at(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])

    const current = snapshot(value)
    const steeringNode = node(current, 'steering')
    const tailNode = node(current, 'turn-tail')
    expect(steeringNode).toBeDefined()
    expect(tailNode?.data).toMatchObject({ seq: 8 })
    // The footer anchors at the recorded turn/end sequence: it must render
    // after the claimed steering row, not beside the closing Assistant.
    expect(tailNode?.anchorSeq).toBeGreaterThan(8)
    expect(current.locations.getTurn(1).at(-2)).toBe(steeringNode?.key)
    expect(current.locations.getTurn(1).at(-1)).toBe(tailNode?.key)
    expect(current.order.at(-1)).toBe(tailNode?.key)
  })

  it.each(['next-turn', 'idle-notice', 'idle-human'] as const)(
    'classifies the %s opening input from admission through first output', (route) => {
      const target = route === 'next-turn' ? 'next-turn' : 'next-step'
      const input = {
        ...textMessage('opening-input', 'start this work'),
        source: { kind: route === 'idle-human' ? 'user' : 'schedule' },
      }
      const kind = route === 'idle-human' ? 'steering' : 'turn-trigger'
      const value = assembler([
        at(1, 'agent/inbox/spliced', { target, start: 0, inserted: [input] }),
        at(2, 'turn/start', { turn: 1 }),
        at(3, 'agent/inbox/spliced', { target, start: 0, removedCount: 1, inserted: [] }),
        at(4, 'step/start', { turn: 1, step: 1 }),
        at(5, 'user/message', input, { surfaceOp: 'append' }),
      ])
      const opening = snapshot(value)
      // The eager turn-process row is projection noise for this concern: the
      // assertion targets the opening input's own kind and placement.
      const kinds = (snap: ReturnType<typeof snapshot>) => snap.order
        .map(key => snap.nodes.get(key)?.kind)
        .filter(nodeKind => nodeKind !== 'turn-process')
      expect(kinds(opening)).toEqual([kind])
      value.append(at(6, 'assistant/live-chunk', {
        turn: 1, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'thinking' },
      }))
      value.flush()
      const running = snapshot(value)
      expect(opening.order.every(key => running.order.includes(key))).toBe(true)
      expect(kinds(running)).toEqual([kind, 'assistant-step'])
    },
  )

  it.each(['replay', 'live', 'prepend'] as const)('classifies waking Inbox messages through %s', (mode) => {
    const notice = { ...textMessage('notice', 'scheduled work'), source: { kind: 'schedule' } }
    const human = textMessage('human', 'user task')
    const insertion = (target: 'next-step' | 'next-turn', messages = [notice]) =>
      at(1, 'agent/inbox/spliced', { target, start: 0, inserted: messages })
    const claim = (target: 'next-step' | 'next-turn', count = 1) =>
      at(3, 'agent/inbox/spliced', { target, start: 0, removedCount: count, inserted: [] })
    const start = at(2, 'turn/start', { turn: 1 })
    const step = at(8, 'step/start', { turn: 1, step: 1 })
    const cases: { name: string; before: ConversationEventInput[]; waking: boolean }[] = [
      { name: 'next-turn claim', before: [insertion('next-turn'), start, claim('next-turn'), step], waking: true },
      { name: 'idle non-human steer', before: [insertion('next-step'), start, claim('next-step'), step], waking: true },
      { name: 'unclaimed input', before: [insertion('next-turn'), start, step], waking: false },
      { name: 'canceled input', before: [insertion('next-turn'), start, at(3, 'agent/inbox/spliced', {
        target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled',
      }), step], waking: false },
      { name: 'requeued claim', before: [insertion('next-turn'), start, claim('next-turn'),
        at(4, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [notice] }), step], waking: false },
      { name: 'human steer in the same batch', before: [insertion('next-step', [notice, human]),
        start, claim('next-step', 2), step], waking: false },
      { name: 'a queued message starts this Turn', before: [insertion('next-step'), start, claim('next-step'),
        at(4, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [human] }),
        at(5, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }), step], waking: false },
      { name: 'later step', before: [insertion('next-step'), start, claim('next-step'), step,
        at(9, 'step/end', { turn: 1, step: 1 }), at(10, 'step/start', { turn: 1, step: 2 })], waking: false },
      { name: 'missing Turn start', before: [insertion('next-step'), claim('next-step'), step], waking: false },
      { name: 'missing Step', before: [insertion('next-step'), start, claim('next-step')], waking: false },
      { name: 'claim before the Turn', before: [insertion('next-step'), claim('next-step'),
        at(4, 'turn/start', { turn: 1 }), step], waking: false },
      { name: 'not a member of the claim', before: [insertion('next-step', [{ ...notice, id: 'other' }]),
        start, claim('next-step'), step], waking: false },
    ]
    for (const test of cases) {
      const message = at(11, 'user/message', notice, { surfaceOp: 'append' })
      const value = assembler(
        mode === 'replay' ? [...test.before, message] : mode === 'prepend' ? [message] : [],
        mode === 'prepend',
      )
      if (mode === 'live') for (const entry of [...test.before, message]) value.append(entry)
      if (mode === 'prepend') value.prepend(test.before, false)
      value.flush()
      const current = snapshot(value)
      const input = node(current, test.waking ? 'turn-trigger' : 'context')
      expect(input?.kind, test.name).toBe(test.waking ? 'turn-trigger' : 'context')
      expect(input?.data, test.name).toMatchObject({ waking: test.waking, source: { kind: 'schedule' } })
      expect(current.order.includes(input!.key), test.name).toBe(true)
    }
  })

  it('classifies appended producer context from durable source metadata', () => {
    const value = assembler([
      at(1, 'user/message', {
        ...textMessage('skill-context', 'follow these instructions'),
        source: { kind: 'skill-invocation', name: 'demo-skill', form: 'instructions' },
      }, { surfaceOp: 'append' }),
    ])

    expect(node(snapshot(value), 'context')?.data).toMatchObject({
      kind: 'context',
      producer: { role: 'inject', label: 'demo-skill' },
      form: 'instructions',
    })
  })

  it('associates each direct message with its immediately following session recall', () => {
    const value = assembler([
      at(1, 'user/message', textMessage('citing-research', '@Research notes what changed?'), { surfaceOp: 'append' }),
      at(2, 'user/message', {
        ...textMessage('research-context', 'snapshot'),
        source: {
          kind: 'session-reference',
          form: 'recall',
          version: 1,
          references: [{ sessionId: 'source-a', label: 'Research notes' }],
        },
      }, { surfaceOp: 'append' }),
      at(3, 'user/message', textMessage('citing-review', '@Review next'), { surfaceOp: 'append' }),
      at(4, 'user/message', {
        ...textMessage('review-context', 'snapshot'),
        source: {
          kind: 'session-reference',
          form: 'recall',
          version: 1,
          references: [{ sessionId: 'source-b', label: 'Review' }],
        },
      }, { surfaceOp: 'append' }),
      at(6, 'user/message', textMessage('later-user', 'unrelated'), { surfaceOp: 'append' }),
    ])

    const current = snapshot(value)
    const messages = [...current.nodes.values()]
      .filter(candidate => candidate.kind === 'user' || candidate.kind === 'context')
    const users = [...current.nodes.values()].filter(candidate => candidate.kind === 'user')
    expect(messages.map(candidate => candidate.kind)).toEqual(['user', 'context', 'user', 'context', 'user'])
    expect(users[0]?.data).toMatchObject({ referenceLabels: ['Research notes'] })
    expect(users[1]?.data).toMatchObject({ referenceLabels: ['Review'] })
    expect(users[2]?.data).not.toHaveProperty('referenceLabels')
  })

  it('updates an already published direct node when its following recall arrives', () => {
    const value = assembler([
      at(1, 'user/message', textMessage('citing-user', '@Research notes what changed?'), { surfaceOp: 'append' }),
    ])
    const before = node(snapshot(value), 'user')
    expect(before?.data).not.toHaveProperty('referenceLabels')

    value.append(at(2, 'user/message', {
      ...textMessage('reference-context', 'snapshot'),
      source: {
        kind: 'session-reference',
        form: 'recall',
        version: 1,
        references: [{ sessionId: 'source-a', label: 'Research notes' }],
      },
    }, { surfaceOp: 'append' }))
    value.flush()

    const current = snapshot(value)
    const nodes = [...current.nodes.values()]
      .filter(candidate => candidate.kind === 'user' || candidate.kind === 'context')
    expect(nodes.map(candidate => candidate.kind)).toEqual(['user', 'context'])
    expect(nodes[0]?.key).toBe(before?.key)
    expect(nodes[0]?.data).toMatchObject({ referenceLabels: ['Research notes'] })
    expect(current.legacy.nodes[0]).toMatchObject({ referenceLabels: ['Research notes'] })
  })

  it('associates a claimed steering message with its following recall', () => {
    const steering = textMessage('steering-reference', '@Research notes continue')
    const value = assembler([
      at(1, 'agent/inbox/spliced', {
        target: 'next-step',
        start: 0,
        inserted: [steering],
      }),
      at(2, 'agent/inbox/spliced', {
        target: 'next-step',
        start: 0,
        removedCount: 1,
        inserted: [],
      }),
      at(3, 'user/message', steering, { surfaceOp: 'append' }),
      at(4, 'user/message', {
        ...textMessage('steering-reference-context', 'snapshot'),
        source: {
          kind: 'session-reference',
          form: 'recall',
          version: 1,
          references: [{ sessionId: 'source-a', label: 'Research notes' }],
        },
      }, { surfaceOp: 'append' }),
    ])

    expect(node(snapshot(value), 'steering')?.data).toMatchObject({
      messageId: 'steering-reference',
      referenceLabels: ['Research notes'],
    })
  })

  it('associates a direct message with the skill invocations injected for its step', () => {
    const skillInvocation = (id: string) => ({
      ...textMessage(id, 'instructions'),
      source: { kind: 'skill-invocation', name: 'demo-skill', form: 'instructions' },
    })
    const instructions = (id: string) => ({
      ...textMessage(id, 'workspace rules'),
      source: { kind: 'agent-instructions', changes: [{ path: 'AGENTS.md' }] },
    })
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'user/message', textMessage('gesture', '/demo-skill go'), { surfaceOp: 'append' }),
      at(3, 'step/start', { turn: 1, step: 1 }),
      at(4, 'user/message', instructions('rules-1'), { surfaceOp: 'append' }),
      at(5, 'user/message', skillInvocation('skill-body'), { surfaceOp: 'append' }),
      at(6, 'assistant/message', {
        stream: [],
        turn: 1,
        step: 1,
        message: assistantMessage('answer-1', 'done'),
      }, { surfaceOp: 'append' }),
      at(7, 'step/end', { turn: 1, step: 1 }),
      at(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
      at(9, 'turn/start', { turn: 2 }),
      at(10, 'user/message', textMessage('later', '/demo-skill again?'), { surfaceOp: 'append' }),
      at(11, 'step/start', { turn: 2, step: 1 }),
      at(12, 'user/message', instructions('rules-2'), { surfaceOp: 'append' }),
    ])

    const users = [...snapshot(value).nodes.values()].filter(candidate => candidate.kind === 'user')
    expect(users).toHaveLength(2)
    expect(users[0]?.data).toMatchObject({ skillNames: ['demo-skill'] })
    expect(users[1]?.data).not.toHaveProperty('skillNames')
  })

  it('updates an already published direct node when its skill injection arrives', () => {
    const value = assembler([
      at(1, 'user/message', textMessage('gesture', '/demo-skill go'), { surfaceOp: 'append' }),
    ])
    const before = node(snapshot(value), 'user')
    expect(before?.data).not.toHaveProperty('skillNames')

    value.append(at(2, 'user/message', {
      ...textMessage('skill-body', 'instructions'),
      source: { kind: 'skill-invocation', name: 'demo-skill', form: 'instructions' },
    }, { surfaceOp: 'append' }))
    value.flush()

    const after = node(snapshot(value), 'user')
    expect(after?.key).toBe(before?.key)
    expect(after?.data).toMatchObject({ skillNames: ['demo-skill'] })
  })

  it('keeps replacement copies out of Chat business nodes', () => {
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'step/start', { turn: 1, step: 1 }),
      at(3, 'user/message', {
        ...textMessage('replacement-user', 'model-only context'),
        source: { kind: 'plugin', plugin: 'foreign' },
      }, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } }),
      at(4, 'assistant/message', {
        stream: [],
        turn: 1,
        step: 1,
        message: assistantMessage('replacement-assistant', 'rewritten answer'),
      }, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 } }),
      at(5, 'tool/call', { turn: 1, step: 1, callId: 'root', name: 'read', arguments: '{}' }),
      at(6, 'tool/result', {
        turn: 1,
        step: 1,
        message: toolResult('root', 'pruned result'),
      }, { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 } }),
    ])

    const current = snapshot(value)
    expect(node(current, 'user')).toBeUndefined()
    expect(node(current, 'context')).toBeUndefined()
    expect(node(current, 'assistant-step')).toBeUndefined()
    expect((node(current, 'tool-call')?.data as ToolChatData).root).not.toHaveProperty('kind')
  })

  it('assembles retry chains and keeps manual and automatic compaction ownership separate', () => {
    const retry = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'step/start', { turn: 1, step: 1 }),
      at(3, 'llm/retry', {
        retryId: 'retry-1',
        turn: 1,
        step: 1,
        provider: 'fake',
        mode: 'normal',
        policyKey: 'fake-normal',
        retry: 1,
        maxRetries: 2,
        delayMs: 10,
        failure: { code: 'TRANSPORT', message: 'first' },
      }),
      at(4, 'llm/retry-started', { retryId: 'retry-1', turn: 1, step: 1, retry: 1 }),
      at(5, 'llm/retry', {
        retryId: 'retry-1',
        turn: 1,
        step: 1,
        provider: 'fake',
        mode: 'normal',
        policyKey: 'fake-normal',
        retry: 2,
        maxRetries: 2,
        delayMs: 20,
        failure: { code: 'TRANSPORT', message: 'second' },
      }),
      at(6, 'step/end', { turn: 1, step: 1 }),
      at(7, 'turn/end', {
        turn: 1,
        reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'failed' } },
      }),
    ])
    const retryNode = node(snapshot(retry), 'model-retry')
    const retryData = retryNode?.data as RetryChatData
    expect(retryData.attempts.map(attempt => attempt.retryState)).toEqual(['started', 'cancelled'])
    expect(node(snapshot(retry), 'turn-error')?.data).toMatchObject({
      kind: 'turn-error',
      turn: 1,
      message: 'failed',
      code: 'TRANSPORT',
    })

    const compactions = assembler([
      at(10, 'command/run', {
        commandId: 'command-1',
        name: 'compact',
        source: { kind: 'user' },
      }),
      at(11, 'compaction/start', {
        compactionId: 'manual-1',
        sourceCommandId: 'command-1',
        turn: null,
      }),
      at(12, 'compaction/summary', {
        compactionId: 'manual-1',
        sourceCommandId: 'command-1',
        summary: [{ type: 'text', text: 'manual summary' }],
        shadowedSeqs: [1, 2],
        shadowedTokenCount: 100,
      }),
      at(13, 'user/message', {
        ...textMessage('manual-checkpoint', 'checkpoint'),
        source: {
          kind: 'compact-checkpoint',
          compactionId: 'manual-1',
          sourceCommandId: 'command-1',
        },
      }, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } }),
      at(14, 'compaction/end', {
        compactionId: 'manual-1',
        sourceCommandId: 'command-1',
        turn: null,
      }),
      at(15, 'command/done', {
        commandId: 'command-1',
        kind: 'success',
        sourceEventSeq: 12,
      }),
      at(20, 'compaction/start', { compactionId: 'automatic-1', turn: null }),
      at(21, 'compaction/summary', {
        compactionId: 'automatic-1',
        summary: [{ type: 'text', text: 'automatic summary' }],
        shadowedSeqs: [3, 4],
        shadowedTokenCount: 200,
      }),
      at(22, 'user/message', {
        ...textMessage('automatic-checkpoint', 'checkpoint'),
        source: { kind: 'compact-checkpoint', compactionId: 'automatic-1' },
      }, { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 } }),
      at(23, 'compaction/end', { compactionId: 'automatic-1', turn: null }),
    ])

    const manual = node(snapshot(compactions), 'manual-compaction')
    expect((manual?.data as ManualCompactionChatData).compaction).toMatchObject({
      summary: 'manual summary',
      summaryEventSeq: 12,
    })
    const automatic = node(snapshot(compactions), 'compaction')
    expect(automatic?.data).toMatchObject({ summary: 'automatic summary', summaryEventSeq: 21 })
    expect(snapshot(compactions).nodes.values().filter(candidate => candidate.kind === 'compaction')).toHaveLength(1)
  })

  it('fills a landed compaction marker when an older page supplies its summary', () => {
    const value = assembler([
      at(13, 'user/message', {
        ...textMessage('checkpoint', 'checkpoint'),
        source: { kind: 'compact-checkpoint', compactionId: 'compact-1' },
      }, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 8 } }),
    ], true)
    const before = node(snapshot(value), 'compaction')
    expect(before?.data).toMatchObject({ summary: null, summaryEventSeq: null })

    value.prepend([
      at(9, 'compaction/start', { compactionId: 'compact-1', turn: null }),
      at(10, 'compaction/summary', {
        compactionId: 'compact-1',
        summary: [
          { type: 'text', text: 'older ' },
          { type: 'image', data: 'ignored' },
          { type: 'text', text: 'summary' },
        ],
        shadowedSeqs: [1, 2, 3],
        shadowedTokenCount: 42,
      }),
    ], false)
    value.flush()

    const after = node(snapshot(value), 'compaction')
    expect(after?.key).toBe(before?.key)
    expect(after?.data).toMatchObject({
      summary: 'older summary',
      summaryEventSeq: 10,
      shadowedItemCount: 3,
      shadowedTokenCount: 42,
    })
  })

  it('renders a historical compaction when its start remains outside the loaded window', () => {
    const value = assembler([
      at(10, 'compaction/summary', {
        compactionId: 'compact-windowed',
        summary: [{ type: 'text', text: 'loaded summary' }],
        shadowedSeqs: [1, 2, 3],
        shadowedTokenCount: 42,
      }),
      at(11, 'user/message', {
        ...textMessage('checkpoint-windowed', 'checkpoint'),
        source: { kind: 'compact-checkpoint', compactionId: 'compact-windowed' },
      }, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 } }),
    ], true)

    expect(node(snapshot(value), 'compaction')?.data).toMatchObject({
      summary: 'loaded summary',
      summaryEventSeq: 10,
      shadowedItemCount: 3,
      shadowedTokenCount: 42,
    })
  })

  it('shows an automatic compaction while it runs, then only its checkpoint', () => {
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'compaction/start', { compactionId: 'auto', turn: 1 }),
    ])
    expect(node(snapshot(value), 'compaction-activity')).toMatchObject({ anchorSeq: 2, data: { status: 'running' } })

    for (const event of [
      at(3, 'compaction/summary', {
        compactionId: 'auto', summary: [{ type: 'text', text: 'facts' }], shadowedSeqs: [0], shadowedTokenCount: 9,
      }),
      at(4, 'user/message', {
        ...textMessage('auto-checkpoint', 'checkpoint'), source: { kind: 'compact-checkpoint', compactionId: 'auto' },
      }, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } }),
      at(5, 'compaction/end', { compactionId: 'auto', turn: 1 }),
    ]) value.append(event)
    value.flush()
    expect(node(snapshot(value), 'compaction-activity')).toBeUndefined()
    expect(node(snapshot(value), 'compaction')?.data).toMatchObject({ summary: 'facts' })
  })

  it.each([
    { outcome: 'retry', status: 'failed', kind: 'compaction-activity' },
    { outcome: 'paused', status: 'paused', kind: 'compaction-paused' },
    { outcome: undefined, status: 'failed', kind: 'compaction-activity' },
  ])('keeps a failed automatic compaction after its turn as $kind ($outcome)', ({ outcome, status, kind }) => {
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'compaction/start', { compactionId: 'auto', turn: 1 }),
      at(3, 'compaction/end', { compactionId: 'auto', turn: 1, error: '429 rate limited', outcome }),
      at(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])
    expect(node(snapshot(value), kind)?.data).toEqual({ status, error: '429 rate limited' })
  })

  it.each([
    { name: 'cancelled with its turn', events: [
      at(3, 'compaction/end', { compactionId: 'auto', turn: 1, error: 'stopped', outcome: 'cancelled' }),
    ] },
    { name: 'closed without a checkpoint or an error', events: [at(3, 'compaction/end', { compactionId: 'auto', turn: 1 })] },
    { name: 'left open by a stopped process', events: [at(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } })] },
  ])('shows nothing for a compaction $name', ({ events }) => {
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }), at(2, 'compaction/start', { compactionId: 'auto', turn: 1 }), ...events,
    ])
    expect(node(snapshot(value), 'compaction-activity')).toBeUndefined()
  })

  it('does not report activity from a window that starts inside the transaction', () => {
    const value = assembler([
      at(3, 'compaction/end', { compactionId: 'auto', turn: 1, error: '429 rate limited', outcome: 'retry' }),
    ], true)
    expect(node(snapshot(value), 'compaction-activity')).toBeUndefined()
  })

  it('ignores legacy compaction transactions without correlation ids', () => {
    const value = assembler([
      at(10, 'compaction/start', { turn: null }),
      at(11, 'compaction/end', { turn: null, error: 'This operation was aborted' }),
      at(20, 'compaction/start', { turn: null }),
      at(21, 'compaction/summary', {
        summary: [{ type: 'text', text: 'legacy summary' }],
        shadowedSeqs: [1, 2, 3],
        shadowedTokenCount: 42,
      }),
      at(22, 'user/message', {
        ...textMessage('legacy-checkpoint', 'checkpoint'),
        source: { kind: 'plugin', plugin: 'compact' },
      }, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 } }),
      at(23, 'compaction/end', { turn: null }),
    ], true)

    expect(node(snapshot(value), 'compaction')).toBeUndefined()
  })

  it('ignores legacy retry and ptc-dispatch events without correlation ids', () => {
    const value = assembler([
      at(10, 'llm/retry', {
        turn: 1,
        step: 1,
        provider: 'fake',
        mode: 'normal',
        policyKey: 'fake-normal',
        retry: 1,
        maxRetries: 2,
        delayMs: 10,
        failure: { code: 'TRANSPORT', message: 'first legacy retry' },
      }),
      at(11, 'llm/retry-started', { turn: 1, step: 1, retry: 1 }),
      at(20, 'llm/retry', {
        turn: 2,
        step: 1,
        provider: 'fake',
        mode: 'normal',
        policyKey: 'fake-normal',
        retry: 1,
        maxRetries: 2,
        delayMs: 10,
        failure: { code: 'TRANSPORT', message: 'second legacy retry' },
      }),
      at(30, 'tool/ptc-dispatch-start', {
        parentCallId: 'root',
        subCallId: 'child',
        name: 'legacy-subcall',
        arguments: {},
      }),
      at(31, 'tool/ptc-dispatch', {
        parentCallId: 'root',
        subCallId: 'child',
        name: 'legacy-subcall',
        arguments: {},
        content: [],
      }),
    ], true)

    expect(node(snapshot(value), 'model-retry')).toBeUndefined()
    expect(node(snapshot(value), 'tool-call')).toBeUndefined()
  })

  it('renders an explicit policy cancellation and preserves its recovery instructions', () => {
    const reason = 'Access was revoked. Remaining queued input is kept. Send a new message to continue.'
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason } } }),
    ])
    expect(node(snapshot(value), 'turn-error')?.data).toMatchObject({ message: reason, turn: 1 })
    const restored = assembler([at(2, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason } } })], true)
    expect(node(snapshot(restored), 'turn-error')?.data).toMatchObject({ message: reason })
    const stopped = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }),
    ])
    expect(node(snapshot(stopped), 'turn-error')).toBeUndefined()
  })

  it('renders the terminal turn error when the loaded tail contains only a later retry attempt', () => {
    const value = assembler([
      at(5, 'llm/retry', {
        retryId: 'retry-paged',
        turn: 1,
        step: 1,
        provider: 'fake',
        mode: 'normal',
        policyKey: 'fake-normal',
        retry: 2,
        maxRetries: 2,
        delayMs: 20,
        failure: { code: 'TRANSPORT', message: 'second' },
      }),
      at(6, 'step/end', { turn: 1, step: 1 }),
      at(7, 'turn/end', {
        turn: 1,
        reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'failed' } },
      }),
    ], true)

    expect(node(snapshot(value), 'model-retry')).toBeUndefined()
    expect(node(snapshot(value), 'turn-error')?.data).toMatchObject({
      kind: 'turn-error',
      seq: 7,
      turn: 1,
      message: 'failed',
      code: 'TRANSPORT',
    })

    value.prepend([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'step/start', { turn: 1, step: 1 }),
      at(3, 'llm/retry', {
        retryId: 'retry-paged',
        turn: 1,
        step: 1,
        provider: 'fake',
        mode: 'normal',
        policyKey: 'fake-normal',
        retry: 1,
        maxRetries: 2,
        delayMs: 10,
        failure: { code: 'TRANSPORT', message: 'first' },
      }),
      at(4, 'llm/retry-started', {
        retryId: 'retry-paged', turn: 1, step: 1, retry: 1,
      }),
    ], false)
    value.flush()

    const retry = node(snapshot(value), 'model-retry')
    expect((retry?.data as RetryChatData).attempts).toHaveLength(2)
    expect(node(snapshot(value), 'turn-error')?.data).toMatchObject({
      kind: 'turn-error',
      seq: 7,
      turn: 1,
      message: 'failed',
      code: 'TRANSPORT',
    })
  })

  it('materializes a max-tokens notice and keeps completed and error turns clean', () => {
    const value = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'step/start', { turn: 1, step: 1 }),
      at(3, 'assistant/message', {
        stream: [],
        turn: 1, step: 1, message: assistantMessage('a1', 'truncated answer'),
      }, { surfaceOp: 'append' }),
      at(4, 'step/end', { turn: 1, step: 1 }),
      at(5, 'turn/end', { turn: 1, reason: { kind: 'max-tokens' } }),
    ])
    const notice = node(snapshot(value), 'turn-max-tokens')
    expect(notice?.data).toMatchObject({ kind: 'turn-max-tokens', seq: 5, turn: 1, step: 1 })
    expect(node(snapshot(value), 'turn-error')).toBeUndefined()
    // The tail stays the turn's last node so its branch action survives; the
    // notice slots between the truncated closing Assistant and the tail.
    const tail = node(snapshot(value), 'turn-tail')
    expect(notice?.anchorSeq).toBeLessThan(tail?.anchorSeq ?? Number.NEGATIVE_INFINITY)
    expect(notice?.anchorSeq).toBeGreaterThan(3)

    const completed = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ])
    expect(node(snapshot(completed), 'turn-max-tokens')).toBeUndefined()

    const failed = assembler([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'turn/end', {
        turn: 1,
        reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'failed' } },
      }),
    ])
    expect(node(snapshot(failed), 'turn-max-tokens')).toBeUndefined()
    expect(node(snapshot(failed), 'turn-error')).toBeDefined()
  })

  it('keeps the max-tokens notice when the window starts after the owning turn/start', () => {
    const value = assembler([
      at(9, 'turn/end', { turn: 3, reason: { kind: 'max-tokens' } }),
    ], true)
    const notice = node(snapshot(value), 'turn-max-tokens')
    expect(notice?.data).toMatchObject({ kind: 'turn-max-tokens', seq: 9, turn: 3 })
  })

  it('pins the max-tokens Definition edges the engine cannot reach', () => {
    // The engine only hands start the single matched turn/end and never emits
    // update Matches for this kind; these direct calls pin the declared
    // behavior of both required Definition members anyway.
    const match = (seq: number, type: string, data: unknown) => ({
      event: { seq, time: seq * 1_000, type, data },
      view: undefined,
      role: 'start',
      location: undefined,
    }) as unknown as Parameters<typeof turnMaxTokensDefinition.start>[1]
    const context = (state: unknown, matches: unknown[] = []) => ({
      key: 'k', kind: 'turn-max-tokens', id: '1', matches, start: undefined, state, current: new Map(),
    }) as unknown as Parameters<NonNullable<typeof turnMaxTokensDefinition.buildViewNode>>[0]
    const reader = { previous: () => undefined }

    expect(() => turnMaxTokensDefinition.start(context(undefined), match(1, 'turn/start', { turn: 1 }), reader))
      .toThrow('turn-max-tokens start requires a max-tokens turn/end')
    const state = { turn: 1, seq: 5, time: 5_000 }
    expect(turnMaxTokensDefinition.update(
      context(state) as Parameters<typeof turnMaxTokensDefinition.update>[0],
      match(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    )).toBe(state)
    expect(turnMaxTokensDefinition.buildViewNode?.(context(undefined))).toBeNull()
  })

  it('preserves nested Tools and manual compaction evidence when their start events are outside the window', () => {
    const value = assembler([
      at(12, 'tool/ptc-dispatch-start', {
        rootCallId: 'root', parentCallId: 'root', subCallId: 'child', name: 'read_file', arguments: { path: 'a' },
      }),
      at(13, 'tool/ptc-dispatch', {
        rootCallId: 'root', parentCallId: 'root', subCallId: 'child', name: 'read_file', arguments: { path: 'a' },
        isError: false, content: [{ type: 'text', text: 'child result' }],
      }),
      at(14, 'tool/result', {
        turn: 1,
        step: 1,
        message: toolResult('root', 'root result'),
      }, { surfaceOp: 'append' }),
      at(20, 'compaction/summary', {
        compactionId: 'manual-1',
        sourceCommandId: 'command-1',
        summary: [{ type: 'text', text: 'manual summary' }],
        shadowedSeqs: [1, 2],
        shadowedTokenCount: 100,
      }),
      at(21, 'user/message', {
        ...textMessage('manual-checkpoint', 'checkpoint'),
        source: {
          kind: 'compact-checkpoint',
          compactionId: 'manual-1',
          sourceCommandId: 'command-1',
        },
      }, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } }),
      at(22, 'command/done', {
        commandId: 'command-1',
        kind: 'success',
        sourceEventSeq: 20,
      }),
    ], true)

    const tool = node(snapshot(value), 'tool-call')
    const root = (tool?.data as ToolChatData).root
    expect(root.subCalls).toHaveLength(1)
    expect(root.subCalls[0]).toMatchObject({ callId: 'child', kind: 'tool-result' })
    const manual = node(snapshot(value), 'manual-compaction')
    expect((manual?.data as ManualCompactionChatData)).toMatchObject({
      command: { commandId: 'command-1', name: 'compact', outcome: { kind: 'success' } },
      compaction: { summary: 'manual summary', summaryEventSeq: 20 },
    })
  })
})

describe('developer message presentation', () => {
  it.each(['replay', 'live', 'prepend'] as const)('presents developer tool changes as a context node (%s)', (mode) => {
    const entries = [
      at(0, 'request/header', { reason: 'initial', header: {
        config: { provider: 'test', model: 'test' },
        tools: ['search', 'read_file'].map(name => ({ name, description: '', parameters: {} })),
      } }),
      at(1, 'user/message', {
        ...textMessage('context', 'workspace context'),
        source: { kind: 'context' },
      }, { surfaceOp: 'append' }),
      at(2, 'developer/message', { turn: 1, step: 1, message: {
        id: 'developer', role: 'developer', source: { kind: 'tool-registry' },
        content: [{ type: 'tool-addition', toolName: 'search' }, { type: 'tool-removal', toolName: 'old_search' }],
      } }, { surfaceOp: 'append' }),
      at(3, 'request/header', { reason: 'change', header: { config: { provider: 'test', model: 'test' }, tools: [] } }),
    ]
    const value = assembler(mode === 'replay' ? entries : [])
    if (mode === 'live') {
      for (const entry of entries) {
        value.append(entry)
        value.flush()
      }
    } else if (mode === 'prepend') {
      value.replaceWindow(entries.slice(2), true)
      value.prepend(entries.slice(0, 2), false)
      value.flush()
    }
    const current = snapshot(value)
    const developer = current.order.map(key => current.nodes.get(key))
      .find(candidate => candidate?.kind === 'context'
        && (candidate.data as { content: readonly { type: string }[] })
          .content.some(block => block.type === 'tool-addition'))
    expect(developer?.data).toMatchObject({
      kind: 'context',
      content: [{ type: 'tool-addition', toolName: 'search' }, { type: 'tool-removal', toolName: 'old_search' }],
    })
  })

  it('preserves tool removals without a loaded header', () => {
    const value = assembler([at(1, 'developer/message', { turn: 1, step: 1, message: {
      id: 'developer', role: 'developer', source: { kind: 'tool-registry' },
      content: [{ type: 'tool-removal', toolName: 'old_search' }],
    } }, { surfaceOp: 'append' })])
    const removed = node(snapshot(value), 'context')
    expect(removed?.data).toMatchObject({
      kind: 'context',
      content: [{ type: 'tool-removal', toolName: 'old_search' }],
    })
  })
})
