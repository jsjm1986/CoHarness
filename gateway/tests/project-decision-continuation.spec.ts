/** Direct unit coverage for durable continuation classification in observeDecisionTurn. */
import type { PoolClient } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import type { ConversationEvent } from '../src/postgres/conversation-repository.ts'
import { observeDecisionTurn } from '../src/project-decision-continuation.ts'
import type { RuntimeId } from '../src/runtime-catalog.ts'

const scope = {
  organizationId: 'org-1',
  runtimeId: '10111111-1111-4111-8111-111111111111' as RuntimeId,
  projectId: 'proj-1',
}

function makeTx(
  linked: Array<{
    decision_id: string
    call_id: string
    opening_turn: number
    opening_step: number
    continuation_turn: number | null
  }>,
  events: ConversationEvent[],
) {
  const updates: Array<{ ids: string[]; status: string }> = []
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('SELECT decision_id,call_id,opening_turn,opening_step,continuation_turn')) {
      return { rowCount: linked.length, rows: linked }
    }
    if (sql.includes('SELECT event FROM')) {
      return { rowCount: events.length, rows: events.map(event => ({ event })) }
    }
    if (sql.includes('UPDATE harness.project_decisions SET continuation=')) {
      if (sql.includes("continuation='needs-review'")) {
        updates.push({ ids: ['*'], status: 'needs-review' })
      } else {
        updates.push({ ids: params?.[4] as string[], status: params?.[5] as string })
      }
      return { rowCount: 1, rows: [] }
    }
    throw new Error(`unexpected SQL: ${sql}`)
  })
  return { tx: Object.assign({} as PoolClient, { query }), updates }
}

describe('observeDecisionTurn', () => {
  it.each([
    { kind: 'interrupted' },
    { kind: 'blocked' },
    { kind: 'aborted', reason: { kind: 'user' } },
    { kind: 'error', error: { message: 'transient 503', code: 'UNKNOWN' } },
  ])('keeps continuation pending when a zero-tool continuation turn ends with $kind', async (reason) => {
    const { tx, updates } = makeTx(
      [{ decision_id: 'dec-1', call_id: 'ask-1', opening_turn: 1, opening_step: 1, continuation_turn: 2 }],
      [],
    )
    await observeDecisionTurn(tx, 'harness', scope, 'sess-1', {
      seq: 10,
      time: 1000,
      type: 'turn/end',
      data: { turn: 2, reason },
    })
    expect(updates).toEqual([])
  })

  it.each([
    { kind: 'blocked' },
    { kind: 'aborted', reason: { kind: 'user' } },
    { kind: 'error', error: { message: 'stream reset', code: 'UNKNOWN' } },
  ])('marks needs-review when a continuation turn ends with $kind while a dispatched tool call is unsettled', async (reason) => {
    const { tx, updates } = makeTx(
      [{ decision_id: 'dec-1', call_id: 'ask-1', opening_turn: 1, opening_step: 1, continuation_turn: 2 }],
      [{ seq: 9, time: 999, type: 'tool/call', data: { turn: 2, step: 1, callId: 'write-1' } }],
    )
    await observeDecisionTurn(tx, 'harness', scope, 'sess-1', {
      seq: 10,
      time: 1000,
      type: 'turn/end',
      data: { turn: 2, reason },
    })
    expect(updates).toEqual([{ ids: ['dec-1'], status: 'needs-review' }])
  })

  it('stops issuing an adopted answer after execution policy cancels its turn', async () => {
    const { tx, updates } = makeTx(
      [{ decision_id: 'dec-1', call_id: 'ask-1', opening_turn: 1, opening_step: 1, continuation_turn: 2 }],
      [],
    )
    await observeDecisionTurn(tx, 'harness', scope, 'sess-1', {
      seq: 10, time: 1000, type: 'turn/end',
      data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'Authority withdrawn' } } },
    })
    expect(updates).toEqual([{ ids: ['dec-1'], status: 'needs-review' }])
  })

  it('marks completed on a terminal answer and needs-review on completed without terminal evidence', async () => {
    const completeCase = makeTx(
      [{ decision_id: 'dec-1', call_id: 'ask-1', opening_turn: 1, opening_step: 1, continuation_turn: 2 }],
      [{
        seq: 9,
        time: 999,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'Done.' }] } },
      }],
    )
    await observeDecisionTurn(completeCase.tx, 'harness', scope, 'sess-1', {
      seq: 10,
      time: 1000,
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'completed' } },
    })
    expect(completeCase.updates).toEqual([{ ids: ['dec-1'], status: 'completed' }])

    const incompleteCase = makeTx(
      [{ decision_id: 'dec-2', call_id: 'ask-2', opening_turn: 1, opening_step: 1, continuation_turn: 2 }],
      [],
    )
    await observeDecisionTurn(incompleteCase.tx, 'harness', scope, 'sess-1', {
      seq: 10,
      time: 1000,
      type: 'turn/end',
      data: { turn: 2, reason: { kind: 'completed' } },
    })
    expect(incompleteCase.updates).toEqual([{ ids: ['dec-2'], status: 'needs-review' }])
  })

  it('marks needs-review on TOOL_OUTCOME_UNKNOWN', async () => {
    const { tx, updates } = makeTx([], [])
    await observeDecisionTurn(tx, 'harness', scope, 'sess-1', {
      seq: 10,
      time: 1000,
      type: 'tool/result',
      surfaceOp: 'append',
      data: { turn: 2, step: 1, message: { toolCallId: 'write-1', isError: true }, error: { code: 'TOOL_OUTCOME_UNKNOWN' } },
    })
    expect(updates).toEqual([{ ids: ['*'], status: 'needs-review' }])
  })
})
