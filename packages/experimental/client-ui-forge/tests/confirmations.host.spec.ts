/** Pending writes belong to a live owner connection. */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { PeerId, PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it } from 'vitest'
import type { ForgeWriteChannel } from '../src/types.ts'
import { WriteConfirmations } from '../src/confirmations.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** A project participant, even on a connection that can answer ordinary interactions. */
    'forge-test-member': { readonly kind: 'forge-test-member' }
  }
}

const target = 'https://review.example.invalid/project/app/-/merge_requests/8'
const request = {
  host: 'review.example.invalid', account: 'member', accountId: 7,
  args: ['-X', 'POST', 'projects/1/merge_requests/8/notes'], body: '{"body":"Please rebase."}',
}

function owner(interactions: PeerScope['interactions'] = 'answer'): PeerScope {
  const ctx = new Context()
  const controller = new AbortController()
  return {
    id: brandString<PeerId>('same-id'), ctx, signal: controller.signal, principal: { kind: 'owner' }, interactions,
    async dispose() { controller.abort(); await ctx.fiber.dispose() },
  }
}

async function start() {
  const broker = new WriteConfirmations()
  const peer = owner()
  const stream = new AbortController()
  const action = new AbortController()
  const reader = broker.follow(peer, stream.signal)[Symbol.asyncIterator]()
  const first = await reader.next()
  if (first.done) throw new Error('Missing channel')
  const { channel, prompt: initial } = first.value
  expect(initial).toBeNull()
  const decision = broker.ask(peer, channel, target, request, action.signal)
  const prompt = await reader.next()
  if (prompt.done || prompt.value.prompt === null) throw new Error('Missing prompt')
  expect(prompt.value.prompt).toMatchObject({ url: target, ...request })
  return { peer, channel, stream, action, reader, decision, id: prompt.value.prompt.id, broker }
}

describe('write confirmations', () => {
  it('issues no write channel after the confirmation service has shut down', async () => {
    const broker = new WriteConfirmations()
    broker.dispose()
    const frames = broker.follow(undefined, new AbortController().signal)
    expect(await frames[Symbol.asyncIterator]().next()).toMatchObject({ done: true })
  })

  it('accepts a single answer from the originating connection, even across peers with identical ids', async () => {
    const { peer, channel, action, reader, decision, id, broker } = await start()
    const other = owner()
    expect(broker.answer(other, channel, id, true)).toBe(false)
    expect(await broker.ask(peer, channel, target, request, action.signal)).toBe(false)
    expect(broker.answer(peer, channel, id, true)).toBe(true)
    expect(broker.answer(peer, channel, id, true)).toBe(false)
    expect(await decision).toBe(true)
    expect(await reader.next()).toEqual({ done: false, value: { channel, prompt: null } })
    const next = broker.ask(peer, channel, target, request, action.signal)
    const prompt = await reader.next()
    if (prompt.done || prompt.value.prompt === null) throw new Error('Missing prompt')
    expect(broker.answer(peer, channel, id, true)).toBe(false)
    expect(broker.answer(peer, channel, prompt.value.prompt.id, false)).toBe(true)
    expect(await next).toBe(false)
    await peer.dispose()
    await other.dispose()
    expect((await reader.next()).done).toBe(true)
  })

  it.each(['action', 'stream', 'client', 'plugin'] as const)('rejects on cancellation of the %s', async (via) => {
    const { peer, channel, action, stream, decision, id, broker } = await start()
    if (via === 'action') action.abort()
    if (via === 'stream') stream.abort()
    if (via === 'client') await peer.dispose()
    if (via === 'plugin') broker.dispose()
    expect(await decision).toBe(false)
    expect(broker.answer(peer, channel, id, true)).toBe(false)
    await peer.dispose()
  })

  it('separates standalone browser channels and invalidates their capabilities on disconnect', async () => {
    const broker = new WriteConfirmations()
    const stream = new AbortController()
    const action = new AbortController()
    const a = broker.follow(undefined, stream.signal)[Symbol.asyncIterator]()
    const b = broker.follow(undefined, action.signal)[Symbol.asyncIterator]()
    const first = await a.next()
    const second = await b.next()
    if (first.done || second.done) throw new Error('Missing channel')
    const { channel } = first.value
    expect(second.value.channel).not.toBe(channel)
    const pending = broker.ask(undefined, channel, target, request, action.signal)
    const next = await a.next()
    if (next.done || next.value.prompt === null) throw new Error('Missing decision')
    const { id } = next.value.prompt
    expect(broker.answer(undefined, second.value.channel, id, true)).toBe(false)
    stream.abort()
    expect(await pending).toBe(false)
    expect(broker.answer(undefined, channel, id, true)).toBe(false)
    expect(await broker.ask(undefined, channel, target, request, action.signal)).toBe(false)
    const own = broker.ask(undefined, second.value.channel, target, request, action.signal)
    const nextB = await b.next()
    if (nextB.done || nextB.value.prompt === null) throw new Error('Missing decision for the other tab')
    expect(broker.answer(undefined, second.value.channel, nextB.value.prompt.id, true)).toBe(true)
    expect(await own).toBe(true)
    action.abort()
  })

  it('denies a write without an interactive owner listening', async () => {
    const broker = new WriteConfirmations()
    const channel = brandString<ForgeWriteChannel>('invalid')
    const member: PeerScope = { ...owner(), principal: { kind: 'forge-test-member' } }
    expect((await broker.follow(member, member.signal)[Symbol.asyncIterator]().next()).done).toBe(true)
    await member.dispose()
    const viewer = owner('none')
    const signal = viewer.signal
    expect((await broker.follow(viewer, signal)[Symbol.asyncIterator]().next()).done).toBe(true)
    expect(await broker.ask(viewer, channel, target, request, signal)).toBe(false)
    expect(await broker.ask(undefined, channel, target, request, signal)).toBe(false)
    await viewer.dispose()
  })
})
