import { Context } from '@deepseek-ai/cordis'
/** Remote routing uses the same explicit Session locations as Host authorization. */
import { expect, it } from 'vitest'
import { lookupRemoteSessionPolicy, remoteSessionId } from '../src/api/remote-session-routing.ts'

it.each([
  ['commands/list', 'agentId'],
  ['terminal/open', 'sessionId'],
])('maps an overlapping %s scope and Session address exactly once', async (endpoint, field) => {
  const { mapRemoteSessionIds } = await import('../src/api/remote-session-routing.ts')
  const args = { [field]: 'address' }
  const mapped = mapRemoteSessionIds(endpoint, args, id => `wire:${id}` as typeof id, field)
  expect(mapped).toEqual({ [field]: 'wire:address' })
  expect(args[field]).toBe('address')
})

it('keeps continued-question input attestation with its producer rather than a transient request scope', () => {
  expect(lookupRemoteSessionPolicy('userQuestions/answer')).toMatchObject({ action: 'write', execution: 'operation' })
  expect(lookupRemoteSessionPolicy('userQuestions/attachWait')).toMatchObject({ action: 'write', execution: 'none' })
})

it('addresses child delivery through its parent without interpreting message content', () => {
  const args = { request: { parentSessionId: 'parent', childSessionId: 'child', content: [{ type: 'text', text: 'sessionId=other' }] } }
  const before = JSON.stringify(args)
  expect(remoteSessionId('subagents/prompt', args)).toBe('parent')
  expect(JSON.stringify(args)).toBe(before)
  expect(remoteSessionId('commands/execute', { agentId: 'source', line: '/feedback text' })).toBe('source')
})

it.each(['schedule/list', 'schedule/history', 'schedule/delete', 'schedule/update'])(
  'addresses %s through its request Session', (endpoint) => {
    const args = { request: { sessionId: 'task-session', id: 'schedule-1' } }
    expect(remoteSessionId(endpoint, args)).toBe('task-session')
  },
)

it.each(['userQuestions/answer', 'userQuestions/attachWait'])(
  'addresses %s through its Agent identity', (endpoint) => {
    expect(remoteSessionId(endpoint, { agentId: 'question-session', callId: 'call-1' })).toBe('question-session')
  },
)

it('rewrites Session addresses nested inside Schedule requests', async () => {
  const { mapRemoteSessionIds } = await import('../src/api/remote-session-routing.ts')
  const map = (id: import('@deepseek-ai/dsh-session/types').SessionId) => `host:${id}` as typeof id
  const args = { request: { sessionId: 'client-session', id: 'schedule-1' } }
  expect(mapRemoteSessionIds('schedule/delete', args, map)).toEqual({ request: { sessionId: 'host:client-session', id: 'schedule-1' } })
})

it('does not infer a Session from undeclared, missing, inherited or invalid request fields', () => {
  expect(remoteSessionId('llm/discoverModels', { request: { sessionId: 'unrelated' } })).toBeUndefined()
  for (const request of [undefined, null, [], { sessionId: 1 }, { sessionId: '' }, Object.create({ sessionId: 'inherited' }) as object]) {
    expect(remoteSessionId('schedule/list', { request })).toBeUndefined()
  }
})

it('rewrites declared primary and child addresses while preserving equal strings inside content', async () => {
  const { mapRemoteSessionIds } = await import('../src/api/remote-session-routing.ts')
  const original = { request: { parentSessionId: 'runtime:parent', childSessionId: 'runtime:child',
    content: [{ type: 'text', text: 'runtime:parent' }], arbitrary: { sessionId: 'runtime:child' } } }
  const result = mapRemoteSessionIds('subagents/prompt', original, id => id.slice('runtime:'.length) as typeof id)
  expect(result).toEqual({ request: { parentSessionId: 'parent', childSessionId: 'child',
    content: original.request.content, arbitrary: original.request.arbitrary } })
  expect(result).not.toBe(original)
  expect(original.request.parentSessionId).toBe('runtime:parent')
  expect(mapRemoteSessionIds('unknown', original, () => { throw new Error('not an address') })).toBe(original)
  expect(mapRemoteSessionIds('commands/list', { agentId: 'x' }, id => id)).toEqual({ agentId: 'x' })
  expect(mapRemoteSessionIds('newPlugin/action', { scope: 'runtime:parent', text: 'runtime:parent' }, id => 'parent' as typeof id, 'scope')).toEqual({ scope: 'parent', text: 'runtime:parent' })
})

it('maps terminal and direct-child fields and keeps malformed JSON available to its owning decoder', async () => {
  const { mapRemoteSessionIds } = await import('../src/api/remote-session-routing.ts')
  const map = (id: import('@deepseek-ai/dsh-session/types').SessionId) => `wire:${id}` as typeof id
  expect(mapRemoteSessionIds('terminal/open', { sessionId: 'client', path: 'client' }, map)).toEqual({ sessionId: 'wire:client', path: 'client' })
  expect(mapRemoteSessionIds('subagents/interruptByParent', { parentSessionId: 'a', childSessionId: 'b' }, map)).toEqual({ parentSessionId: 'wire:a', childSessionId: 'wire:b' })
  for (const request of [undefined, null, [], { sessionId: 3 }, {}, Object.create({ sessionId: 'inherited' }) as object]) {
    const args = { request }
    expect(mapRemoteSessionIds('schedule/list', args, map)).toBe(args)
  }
})

it('resolves registered Session policies beside built-ins and rejects duplicate ownership', async () => {
  const { registerRemoteSessionPolicy, lookupRemoteSessionPolicy, remoteSessionId, mapRemoteSessionIds } = await import('../src/api/remote-session-routing.ts')
  const ctx = new Context()
  const other = new Context()
  const endpoint = 'extWidgets/refresh'
  const policy = { action: 'write' as const, path: ['widget', 'sessionId'], execution: 'request' as const }
  try {
    expect(lookupRemoteSessionPolicy(endpoint, ctx)).toBeUndefined()
    const dispose = registerRemoteSessionPolicy(ctx, endpoint, policy)
    expect(lookupRemoteSessionPolicy(endpoint, ctx)).toEqual(policy)
    expect(lookupRemoteSessionPolicy(endpoint, other)).toBeUndefined()
    expect(remoteSessionId(endpoint, { widget: { sessionId: 'session-a' } }, ctx)).toBe('session-a')
    expect(remoteSessionId(endpoint, { widget: {} }, ctx)).toBeUndefined()
    expect(mapRemoteSessionIds(endpoint, { widget: { sessionId: 'a' }, other: 'a' }, id => `w:${id}` as typeof id, undefined, ctx))
      .toEqual({ widget: { sessionId: 'w:a' }, other: 'a' })
    expect(() => { registerRemoteSessionPolicy(ctx, endpoint, policy) }).toThrow(/already has a Session policy/)
    expect(() => { registerRemoteSessionPolicy(ctx, 'commands/list', policy) }).toThrow(/already has a Session policy/)
    await dispose()
    expect(lookupRemoteSessionPolicy(endpoint, ctx)).toBeUndefined()
  } finally {
    await Promise.all([ctx.fiber.dispose(), other.fiber.dispose()])
  }
})

it('a disposed Session policy registration leaves a replacement held by the composition', async () => {
  const { registerRemoteSessionPolicy } = await import('../src/api/remote-session-routing.ts')
  const ctx = new Context()
  const policies = new Map<string, import('../src/api/remote-session-routing.ts').RemoteSessionPolicy>()
  ctx.provide('remoteSessionPolicies', policies)
  const endpoint = 'extWidgets/refresh'
  try {
    const withdraw = registerRemoteSessionPolicy(ctx, endpoint, { action: 'read', path: ['sessionId'] })
    const replacement = { action: 'read', path: ['activeSessionId'] } as const
    policies.set(endpoint, replacement)
    await withdraw()
    expect(lookupRemoteSessionPolicy(endpoint, ctx)).toBe(replacement)
  } finally {
    await ctx.fiber.dispose()
  }
})

it.each([
  ['speech/authorize', 'request'],
  ['speech/transcribeCloud', 'request'],
  ['readAloud/authorize', 'request'],
  ['readAloud/plan', 'target'],
  ['readAloud/synthesize', 'request'],
])('routes %s to the Session of the approved action', async (endpoint, field) => {
  const { mapRemoteSessionIds } = await import('../src/api/remote-session-routing.ts')
  const args = { [field]: { sessionId: 'approved', messageId: 'reply' } }
  expect(remoteSessionId(endpoint, args)).toBe('approved')
  expect(lookupRemoteSessionPolicy(endpoint)?.action).toBe('read')
  expect(mapRemoteSessionIds(endpoint, args, id => `wire:${id}` as typeof id))
    .toEqual({ [field]: { sessionId: 'wire:approved', messageId: 'reply' } })
  expect(remoteSessionId('speech/transcribe', args)).toBeUndefined()
})
