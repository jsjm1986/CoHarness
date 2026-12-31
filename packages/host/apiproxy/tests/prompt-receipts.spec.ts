/** Receipt extraction from inbox events and the persisted prompt proof input. */
import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { admittedPrompts } from '@deepseek-ai/dsh-session/surface'
import { promptInputJson } from '../src/api/prompt-wire.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import type { UserDocIdType } from '@deepseek-ai/dsh-userdoc'
import { promptFingerprint, promptReceipt, promptReceiptProjection, unenteredGatewayClaim } from '../src/prompt-receipts.ts'

function splicedEvent(inserted: { source: Record<string, unknown> }[]): SessionEvent {
  return { type: 'agent/inbox/spliced', seq: 1, data: { target: 'next-turn', start: 0, removedCount: 0, inserted } } as SessionEvent
}

it('skips inserted sources whose admission fails the receipt schema', () => {
  const malformed = splicedEvent([
    { source: { kind: 'user', admission: { key: 'not-hex', digest: '0'.repeat(64) } } },
  ])
  expect(admittedPrompts(malformed)).toEqual([])
})

function accepted(seq: number, operation = seq): SessionEvent {
  const admission = { key: promptFingerprint('key-' + String(operation)), digest: promptFingerprint('input-' + String(seq)) }
  return { ...splicedEvent([{ source: { kind: 'user', admission } }]), seq: SessionSeq(seq) }
}

it('does not acknowledge input before the Session has a receipt projection', () => {
  expect(promptReceipt(undefined, promptFingerprint('pending'))).toBeUndefined()
})

it('only retries a single attested claim interrupted by a hook before the step entered history', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create()
    const insert = splicedEvent([{ source: { kind: 'user', gatewayExecutionInput: 'attested' } }])
    if (insert.type !== 'agent/inbox/spliced') throw new Error('inbox event required')
    for (const cause of ['user', 'hook'] as const) {
      const seq = session.append(insert.type, insert.data).seq
      session.append('turn/start', { turn: 1 })
      session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [], removedCount: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'aborted', reason: cause === 'user'
        ? { kind: 'user' } : { kind: 'hook', reason: 'lost watch' } } })
      expect(await unenteredGatewayClaim(session, seq)).toBe(cause === 'hook')
      const checking = unenteredGatewayClaim(session, seq)
      session.append('turn/start', { turn: 2 })
      expect(await checking).toBe(false)
      expect(await unenteredGatewayClaim(session, seq)).toBe(false)
      session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    }
  } finally { await ctx.fiber.dispose() }
})

it('reuses prior receipt batches and finds the latest acceptance without changing earlier snapshots', () => {
  let state = promptReceiptProjection.init()
  for (let seq = 0; seq < 128; seq++) state = promptReceiptProjection.apply(state, accepted(seq))
  const next = promptReceiptProjection.apply(state, accepted(128, 0))
  expect(next.at(-1)).toBe(state.at(-1))
  expect(promptReceipt(next, promptFingerprint('key-0'))?.seq).toBe(128)
  expect(promptReceipt(state, promptFingerprint('key-0'))?.seq).toBe(0)
  expect(promptReceiptProjection.apply(next, splicedEvent([]))).toBe(next)
  for (let seq = 1; seq < 128; seq++) expect(promptReceipt(next, promptFingerprint('key-' + String(seq)))?.seq).toBe(seq)
})

it('rebuilds version 1 receipt checkpoints and restores the next suffix from the saved batches', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const header = ctx.sessions.create().header
    const registry = ctx.sessionProjections
    registry.register(promptReceiptProjection)
    const key = promptFingerprint('key-0')
    const legacy = { acceptedPromptReceipts: { ver: 1, seq: SessionSeq(2), val: { [key]: { digest: 'obsolete', seq: 2 } } } }
    expect(registry.restoreFloor(legacy)).toBe(0)
    const zero = SessionLogOffset(0)
    const { checkpoint } = registry.restore(legacy, [accepted(0), accepted(1), accepted(2)], zero, header, zero)
    expect(checkpoint.acceptedPromptReceipts?.ver).toBe(2)
    const floor = registry.restoreFloor(checkpoint)
    expect(floor).toBe(2)
    const saved = JSON.parse(JSON.stringify(checkpoint)) as typeof checkpoint
    const restored = registry.restore(saved, [accepted(2), accepted(3)], floor!, header, zero)
    const state = promptReceiptProjection.stateSchema.parse(restored.checkpoint.acceptedPromptReceipts?.val)
    expect(promptReceipt(state, key)).toEqual({ digest: promptFingerprint('input-0'), seq: 0 })
    expect(promptReceipt(state, promptFingerprint('key-3'))?.seq).toBe(3)
    expect(restored.snapshot.values).toEqual({})
  } finally {
    await ctx.fiber.dispose()
  }
})

it('serializes document parts into the prompt proof input', () => {
  const json = promptInputJson('queue', 'Europe/Berlin', [
    { type: 'text', text: 'summarize' },
    { type: 'document', docId: 'doc-1' as UserDocIdType },
  ])
  expect(JSON.parse(json)).toEqual(['queue', 'Europe/Berlin', [
    { type: 'text', text: 'summarize' },
    { type: 'document', docId: 'doc-1' },
  ]])
})
