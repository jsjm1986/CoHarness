import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenAiResponseCleanup } from '../src/response-cleanup.ts'

const ENDPOINT = 'https://provider.invalid/response'
const EVENT_STREAM = { headers: { 'content-type': 'text/event-stream' } }

afterEach(() => { vi.restoreAllMocks() })

describe('OpenAI HTTP response cleanup', () => {
  it('keeps the cancellation acknowledgement when response headers arrive after abort', async () => {
    const headers = Promise.withResolvers<Response>()
    const cancellation = Promise.withResolvers<undefined>()
    const cancelStarted = Promise.withResolvers<undefined>()
    vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(headers.promise)
    const cleanup = new OpenAiResponseCleanup()
    const controller = new AbortController()
    const cause = new Error('request stopped')
    const fetched = cleanup.fetch(ENDPOINT, { signal: controller.signal })
    const result = expect(fetched).rejects.toBe(cause)

    controller.abort(cause)
    headers.resolve(new Response(new ReadableStream({
      cancel() {
        cancelStarted.resolve(undefined)
        return cancellation.promise
      },
    }), EVENT_STREAM))

    try {
      await cancelStarted.promise
      const pending = cleanup.pending()
      expect(pending).toBeInstanceOf(Promise)
      cancellation.resolve(undefined)
      await expect(pending).resolves.toBeUndefined()
      await result
      expect(cleanup.pending()).toBeUndefined()
    } finally {
      cancellation.resolve(undefined)
      await result
    }
  })

  it('preserves BYOB and retains a failed cancellation acknowledgement', async () => {
    const cause = new Error('body shutdown failed')
    const body = new ReadableStream({
      type: 'bytes',
      start(controller) { controller.enqueue(Uint8Array.of(42)) },
      cancel() { return Promise.reject(cause) },
    })
    const response = new Response(body)
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response)
    const cleanup = new OpenAiResponseCleanup()

    expect(await cleanup.fetch(ENDPOINT)).toBe(response)
    const reader = body.getReader({ mode: 'byob' })
    const read = await reader.read(new Uint8Array(2))
    expect(read).toEqual({ value: Uint8Array.of(42), done: false })
    await expect(reader.cancel()).rejects.toBe(cause)
    await expect(cleanup.pending()).rejects.toBe(cause)
    reader.releaseLock()
  })

  it('preserves response identity and ordinary body reads', async () => {
    const empty = new Response(null, { status: 204 })
    const noMime = new Response(Uint8Array.of(42))
    const json = Response.json({ ready: true })
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(noMime)
      .mockResolvedValueOnce(json)
    const cleanup = new OpenAiResponseCleanup()

    await expect(cleanup.fetch(ENDPOINT, { signal: AbortSignal.abort('stopped') })).rejects.toBe('stopped')
    expect(await cleanup.fetch(ENDPOINT)).toBe(empty)
    expect(await cleanup.fetch(ENDPOINT, { signal: new AbortController().signal })).toBe(noMime)
    expect(await noMime.bytes()).toEqual(Uint8Array.of(42))
    expect(await cleanup.fetch(ENDPOINT)).toBe(json)
    expect(await json.json()).toEqual({ ready: true })
    expect(cleanup.pending()).toBeUndefined()
  })
})
