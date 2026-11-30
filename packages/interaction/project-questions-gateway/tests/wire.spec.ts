/** Bind the pending answer to its exact project, conversation, call, version and immutable input. */
import { expect, it } from 'vitest'
import { pendingDecisions } from '../src/wire.ts'

const scopeId = '00000000-0000-4000-8000-000000000001'
const input = '00000000-0000-4000-8000-000000000002'
const row = {
  decisionId: 'decision', sessionId: 'original', rootSessionId: 'original', callId: 'tool', scopeId, version: 3,
  state: 'received', continuation: 'pending',
  reply: { id: input, role: 'user', content: [{ type: 'text', text: 'the answer' }], source: {
    kind: 'user-question-reply', callId: 'tool', outcome: 'answered', gatewayExecutionInput: input,
    projectDecision: { id: 'decision', version: 3 }, participant: { userId: 5, username: 'a', displayName: 'A', role: 'user',
      scope: { kind: 'project', projectId: 7, projectName: 'Work', mode: 'rw' } },
  } },
}

it('keeps only received work or an adopted answer with its actual event sequence', () => {
  expect(pendingDecisions({ decisions: [row, { ...row, state: 'open', reply: undefined }, { ...row, continuation: 'completed' },
    { ...row, continuation: 'needs-review' }, { ...row, state: 'adopted', adoptedEventSeq: 32 }] }, 7))
    .toMatchObject([{ state: 'received', reply: row.reply }, { state: 'adopted', adoptedEventSeq: 32 }])
})

it.each([
  { ...row, sessionId: 'another' }, { ...row, scopeId: undefined }, { ...row, callId: 'another' }, { ...row, decisionId: 'another' },
  { ...row, version: 7 }, { ...row, reply: undefined }, { ...row, state: 'adopted' },
  { ...row, reply: { ...row.reply, id: scopeId } },
])('refuses an unbound pending reply', (value) => {
  expect(() => pendingDecisions({ decisions: [value] }, 7)).toThrow('unbound')
})
it('rejects replies attributed to a different project', () => {
  expect(() => pendingDecisions({ decisions: [row] }, 8)).toThrow('unbound')
})
