/** The disabled recognizer is inert. Enabled recognition resolves Host credentials only at the upload. */
import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { SpeechProvider } from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { apply, Config } from '../src/index.ts'
import { wave } from './service-double.ts'

afterEach(() => { vi.unstubAllGlobals() })

function fixture(enabled?: boolean) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', send)
  const describe = vi.fn(async () => ({ configured: true }))
  const resolve = vi.fn(async (): Promise<{ value: string } | undefined> => ({ value: 'dictation-key' }))
  ctx.provide('credentials', { describe, resolve } as never)
  const register = vi.fn((_provider: SpeechProvider) => async () => {})
  ctx.provide('speechToText', { register } as never)
  apply(ctx, Config(enabled === undefined ? {} : { enabled }))
  const transcribe = (signal = new AbortController().signal) =>
    register.mock.calls[0]![0].transcribe({ audio: wave(32_000), language: 'auto' }, signal)
  return { ctx, describe, resolve, register, send, transcribe }
}

it('leaves local recognition and the credential store alone by default', () => {
  const f = fixture()
  for (const effect of [f.send, f.register, f.describe, f.resolve]) expect(effect).not.toHaveBeenCalled()
})

it('rejects a missing credential and a cancelled recording before the upload', async () => {
  const f = fixture(true)
  expect(f.describe).toHaveBeenCalledOnce()
  expect(f.resolve).not.toHaveBeenCalled()
  f.resolve.mockResolvedValueOnce(undefined)
  await expect(f.transcribe()).rejects.toMatchObject({ code: 'sign-in-required' })
  await expect(f.transcribe(AbortSignal.abort(new Error('Cancelled')))).rejects.toThrow('Cancelled')
  expect(f.send).not.toHaveBeenCalled()
})

it('returns only the transcript and timing information and never retries a rejected credential', async () => {
  const f = fixture(true)
  f.send.mockResolvedValueOnce(Response.json({ text: 'Draft' }))
  await expect(f.transcribe()).resolves.toMatchObject({ text: 'Draft', audioSeconds: 1 })
  f.send.mockResolvedValueOnce(Response.json({ text: 'Timed', duration_ms: 850 }))
  await expect(f.transcribe()).resolves.toMatchObject({ text: 'Timed', audioSeconds: 0.85 })
  f.send.mockRejectedValueOnce(new Error('private connection details'))
  await expect(f.transcribe()).rejects.toMatchObject({ code: 'service-unavailable', message: 'Cloud recognition failed' })
  f.send.mockResolvedValueOnce(new Response('secret detail', { status: 401 }))
  await expect(f.transcribe()).rejects.toMatchObject({ code: 'api-key-invalid' })
  expect(f.send).toHaveBeenCalledTimes(4)
})

it.each(['pending', 'late reply'])('discards a recording response after credential rotation (%s)', async (mode) => {
  const f = fixture(true)
  const started = Promise.withResolvers<AbortSignal>()
  const response = Promise.withResolvers<Response>()
  f.send.mockImplementationOnce(async (_url, init) => {
    const signal = init!.signal!
    started.resolve(signal)
    if (mode === 'pending') signal.addEventListener('abort', () => { response.reject(signal.reason) }, { once: true })
    return await response.promise
  })
  const pending = f.transcribe()
  const signal = await started.promise
  f.ctx.emit('credentials/reference-updated', credentialRef('OTHER_KEY'))
  expect(signal.aborted).toBe(false)
  f.ctx.emit('credentials/reference-updated', credentialRef('DEEPSEEK_API_KEY'))
  expect(signal.aborted).toBe(true)
  response.resolve(Response.json({ text: 'stale' }))
  await expect(pending).rejects.toMatchObject({ code: 'sign-in-required' })
  expect(f.send).toHaveBeenCalledOnce()
  f.send.mockResolvedValueOnce(Response.json({ text: 'new recording' }))
  await expect(f.transcribe()).resolves.toMatchObject({ text: 'new recording' })
})
