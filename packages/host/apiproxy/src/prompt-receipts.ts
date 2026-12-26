/** Recover browser input acceptance from the same Session event that enqueued it. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { admittedPrompts } from '@deepseek-ai/dsh-session/surface'
import { SessionLogOffset, SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { SessionProjectionStateMap } from '@deepseek-ai/dsh-session-projection/types'
import type { RpcId } from './api/rpc.ts'

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** Bind an input receipt to its submitter and Session.
 * @param session - addressed conversation.
 * @param actor - project participant, or undefined for the sole personal owner.
 * @param id - original browser admission ID.
 * @returns a key that can only be reconciled for this submitter and Session.
 */
export function promptReceiptKey(session: SessionId, actor: number | undefined, id: RpcId): string {
  return hash([session, actor ?? null, id])
}

/** Detect reuse of an admission ID with different input.
 * @param input - canonical UTF-8 JSON from the wire codec.
 * @returns a fingerprint checked before replay.
 */
export function promptFingerprint(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

type Receipts = SessionProjectionStateMap['acceptedPromptReceipts']
type Batch = NonNullable<Receipts[number]>

/**
 * Look up the newest accepted input for one Session, submitter and operation.
 * @param receipts - private Session projection when available.
 * @param key - value returned by promptReceiptKey.
 * @returns the digest and accepting event sequence, if recorded.
 */
export function promptReceipt(receipts: Receipts | undefined, key: string): Batch[string] | undefined {
  for (const batch of receipts ?? []) {
    const marker = batch?.[key]
    if (marker !== undefined) return marker
  }
  return undefined
}

/**
 * An execution hook can abort after claiming one attested input but before recording a step.
 * Only a fresh, authorized submission of the identical request can retry that unentered claim.
 * @param session - live destination under its prompt admission lock.
 * @param seq - insertion recorded for the matching submitter, request ID and digest.
 * @returns whether this receipt ends in an unambiguous failed claim with no later activity.
 */
export async function unenteredGatewayClaim(session: Session, seq: number): Promise<boolean> {
  if (session.seq !== seq + 4 || !session.isOwnSeq(SessionSeq(seq))) return false
  const [insertion, start, claim, end] = await session.readonlyView().readEvents(SessionLogOffset(seq), session.seq)
  if (session.seq !== seq + 4) return false
  if (insertion?.type !== 'agent/inbox/spliced' || insertion.data.start !== 0 || (insertion.data.removedCount ?? 0) !== 0
    || insertion.data.inserted.length !== 1 || start?.type !== 'turn/start'
    || claim?.type !== 'agent/inbox/spliced' || claim.data.target !== insertion.data.target || claim.data.start !== 0
    || claim.data.removedCount !== 1 || claim.data.inserted.length !== 0 || claim.data.outcome !== undefined
    || end?.type !== 'turn/end' || end.data.turn !== start.data.turn || end.data.reason.kind !== 'aborted'
    || end.data.reason.reason.kind !== 'hook') return false
  const source = insertion.data.inserted[0]?.source
  return source?.kind === 'user' && 'gatewayExecutionInput' in source && typeof source.gatewayExecutionInput === 'string'
}

/**
 * Host-only receipts. Each occupied level covers twice as many inbox events as
 * the previous level, so replay copies each receipt at most once per level.
 * Version 1 checkpoints rebuild from the durable events.
 */
export const promptReceiptProjection = {
  key: 'acceptedPromptReceipts',
  stateVersion: 2,
  stateSchema: z.array(z.record(z.string(), z.object({ digest: z.string(), seq: z.number().int().nonnegative() })).nullable()),
  init: (): Receipts => [],
  apply: (state, event): Receipts => {
    const added = admittedPrompts(event)
    if (added.length === 0) return state
    const next = state.slice()
    let batch: Batch = Object.fromEntries(added.map(item => [item.key, { digest: item.digest, seq: event.seq }]))
    for (let level = 0; ; level++) {
      const older = next[level]
      if (older === null || older === undefined) {
        next[level] = batch
        return next
      }
      next[level] = null
      batch = { ...older, ...batch }
    }
  },
} satisfies ProjectionDefinition<'acceptedPromptReceipts'>
