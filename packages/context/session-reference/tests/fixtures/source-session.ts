/** Deterministic projected source shared by reference snapshot and Loader tests. */

import type { Context } from '@deepseek-ai/cordis'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'

export const name = 'session-reference-source-fixture'
export const inject = ['sessions']

/**
 * Create a live source without publishing a persisted agent session.
 * @param ctx - fixture composition.
 */
export function apply(ctx: Context): void {
  const source = Session.create(SessionId('reference-source'))
  source.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'EARLY_SOURCE_FACT\n' + 'Historical detail 界.\n'.repeat(30)
      + 'x'.repeat(4096) + 'GIANT_LINE_MIDDLE_FACT' + 'y'.repeat(4096) }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  source.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'NESTED_REFERENCE_MUST_NOT_PROPAGATE' }],
    source: { kind: 'session-reference', form: 'recall', version: 1, references: [] },
  }), { surfaceOp: 'append' })
  source.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createMessage({
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'PRIVATE_REASONING_MUST_NOT_PROPAGATE' },
        { type: 'text', text: 'LATEST_SOURCE_FACT\nThe captured answer is forty-two.' },
      ],
      source: { kind: 'model', provider: 'fixture', model: 'fixture' },
    }),
  }, { surfaceOp: 'append' })
  ctx.effect(() => ctx.sessions.enter(source))

  let readabilityChecks = 0
  const revokeDuringPreparation = process.env.DSH_SNAPSHOT_REVOKE_SESSION_REFERENCE === '1'
  const readableSessionIds = (ids: readonly SessionId[]) => {
    readabilityChecks += 1
    return Promise.resolve(revokeDuringPreparation && readabilityChecks > 1 ? new Set() : new Set(ids))
  }
  ctx.provide('collaboration', {
    capture: () => ({ readableSessionIds }),
    readableSessionIdsForInput: (_target: SessionId, _input: unknown, ids: readonly SessionId[]) => readableSessionIds(ids),
  } as never)
}
