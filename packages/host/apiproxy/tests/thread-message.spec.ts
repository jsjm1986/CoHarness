import { expect, it } from 'vitest'
import { threadMessageKind } from '../src/api/thread-message.ts'

it('projects only marked two-block thread deliveries, leaving ordinary text untouched', () => {
  const header = { type: 'text', text: '【来自其他对话】Message' }
  const body = { type: 'text', text: 'check build' }
  const content = [header, body]
  for (const kind of ['MESSAGE', 'NEW_TASK']) {
    const source = { rpcId: 'thread-message-' + kind + '-test' }
    expect(threadMessageKind(source, content)).toBe(kind)
    for (const [a, b] of [[header], [header, null], [null, body], [body, header], [header, {}], [header, 'text'],
      [{}, body], ['text', body], [{ text: 1 }, body], [header, { text: false }]]) {
      expect(threadMessageKind(source, [a, b])).toBeUndefined()
    }
    expect(threadMessageKind(source, [body])).toBeUndefined()
  }
  for (const source of [null, 1, {}, { rpcId: 1 }, { rpcId: 'normal' }, { rpcId: 'thread-message-other' }]) {
    expect(threadMessageKind(source, content)).toBeUndefined()
  }
})
