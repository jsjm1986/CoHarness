/** Provider activation and a loopback-only synthesis connection, including partial responses. */
import { Context } from '@deepseek-ai/cordis'
import type { SynthesisProvider } from '@deepseek-ai/dsh-experimental-text-to-speech/types'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { apply, Config } from '../src/index.ts'
import { audio, cut, failed, serviceDouble, silent, stalled, type Reply } from './service-double.ts'

afterEach(() => { vi.unstubAllGlobals() })

function fixture(enabled?: boolean, idleTimeoutMs = 5_000) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const describe = vi.fn(async () => ({ configured: true }))
  const resolve = vi.fn(async (): Promise<{ value: string } | undefined> => ({ value: 'sample-credential' }))
  ctx.provide('credentials', { describe, resolve } as never)
  const register = vi.fn((_provider: SynthesisProvider) => async () => {})
  ctx.provide('textToSpeech', { register } as never)
  apply(ctx, Config({ ...enabled === undefined ? {} : { enabled }, idleTimeoutMs }))
  const speak = (signal = new AbortController().signal) =>
    register.mock.calls[0]![0].synthesize({ text: 'one reply', voice: 'stella' }, signal)[Symbol.asyncIterator]()
  return { describe, resolve, register, speak }
}

async function loopback(reply: Reply) {
  const { endpoint, requests } = await serviceDouble(reply)
  const send = globalThis.fetch
  vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => send(endpoint, init))
  return requests
}

it('does not inspect credentials, register a provider or make requests by default', () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  const f = fixture()
  for (const effect of [send, f.register, f.describe, f.resolve]) expect(effect).not.toHaveBeenCalled()
})

it('only reads the credential at playback and handles a missing credential before starting the request', async () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  const f = fixture(true)
  expect(f.describe).toHaveBeenCalledOnce()
  expect(f.resolve).not.toHaveBeenCalled()
  f.resolve.mockResolvedValueOnce(undefined)
  await expect(f.speak().next()).rejects.toMatchObject({ code: 'sign-in-required' })
  expect(send).not.toHaveBeenCalled()
})

it('sends one credential and releases the connection when the consumer stops', async () => {
  const bytes = new Uint8Array([0, 1, 2, 3])
  const requests = await loopback(stalled(bytes))
  const stream = fixture(true).speak()
  expect((await stream.next()).value).toEqual(bytes)
  expect(requests[0]?.headers.authorization).toBe('Bearer sample-credential')
  await stream.return?.()
  await expect.poll(() => requests[0]?.closed).toBe(true)
})

it('ends playback normally at the last audio chunk', async () => {
  const bytes = new Uint8Array([0, 1, 2, 3])
  const requests = await loopback(audio(bytes))
  const stream = fixture(true).speak()
  expect((await stream.next()).value).toEqual(bytes)
  expect((await stream.next()).done).toBe(true)
  expect(requests).toHaveLength(1)
})

it('abandons a stalled audio stream and closes the request after the idle timeout', async () => {
  const requests = await loopback(silent)
  await expect(fixture(true, 100).speak().next()).rejects.toMatchObject({ code: 'timeout' })
  await expect.poll(() => requests[0]?.closed).toBe(true)
})

it('contains a credential reader failure before sending any text', async () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  const f = fixture(true)
  f.resolve.mockImplementationOnce(() => { throw new Error('private credential detail') })
  await expect(f.speak().next()).rejects.toMatchObject({ code: 'service-unavailable', message: 'Cloud synthesis request failed' })
  expect(send).not.toHaveBeenCalled()
})

it('reports an interrupted response even when its first bytes reached the player', async () => {
  await loopback(cut(new Uint8Array([1, 2])))
  const stream = fixture(true).speak()
  const collect = async () => { while (!(await stream.next()).done) { /* consume until the provider settles */ } }
  await expect(collect()).rejects.toMatchObject({ code: 'service-error' })
})

it('aborts an unanswered request when the caller leaves', async () => {
  const requests = await loopback(silent)
  const controller = new AbortController()
  const pending = fixture(true).speak(controller.signal).next()
  await expect.poll(() => requests.length).toBe(1)
  controller.abort(new Error('Stopped reading'))
  await expect(pending).rejects.toThrow('Stopped reading')
  await expect.poll(() => requests[0]?.closed).toBe(true)
})

it.each([[audio(), 'service-error'], [failed(401, 'secret detail'), 'api-key-invalid'], [failed(429, 'rate'), 'rate-limited']] as const)(
  'classifies a failed or empty response without exposing private response details (%s)', async (reply, code) => {
    await loopback(reply)
    await expect(fixture(true).speak().next()).rejects.toMatchObject({ code })
  })
