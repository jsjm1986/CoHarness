/** External Cloudflare replies are parsed before their fields become persistent identifiers. */
import { describe, expect, it, vi } from 'vitest'
import { CloudflareApiError, createTunnel, resolveAccount } from '../src/cloudflare-api.ts'

describe('Cloudflare API responses', () => {
  it.each([true, false])('cancels replies exceeding one MiB with declared length %s', async declared => {
    const cancel = vi.fn()
    let pulls = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (++pulls === 1) controller.enqueue(new Uint8Array(1024 * 1024))
        else if (pulls === 2) controller.enqueue(new Uint8Array(1))
        else controller.close()
      },
      cancel,
    }, { highWaterMark: 0 })
    const response = new Response(body, { status: 502, headers: declared ? { 'content-length': '1048577' } : {} })
    await expect(resolveAccount(async () => response, 'synthetic-token')).rejects.toMatchObject({
      code: 'api-failed', message: expect.stringContaining('1048576-byte limit'),
    })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(pulls).toBe(declared ? 0 : 2)
    expect(body.locked).toBe(false)
  })

  it('accepts the byte limit and preserves normal API errors and invalid JSON diagnostics', async () => {
    const value = JSON.stringify({ success: true, result: [{ id: 'id', name: 'fixture' }] }).padEnd(1024 * 1024)
    await expect(resolveAccount(async () => new Response(value), 'synthetic-token')).resolves.toMatchObject({ id: 'id' })
    const error = JSON.stringify({ success: false, result: null, errors: [{ message: 'token unavailable' }] })
    await expect(resolveAccount(async () => new Response(error, { status: 401 }), 'synthetic-token'))
      .rejects.toMatchObject({ code: 'unauthorized', message: 'token unavailable' })
    await expect(resolveAccount(async () => new Response('temporarily unavailable', { status: 503 }), 'synthetic-token'))
      .rejects.toMatchObject({ code: 'api-failed', message: expect.stringContaining('HTTP 503 with a non-JSON body') })
  })

  it('reports an interrupted response as an API error and releases its reader', async () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('connection closed')) } })
    await expect(resolveAccount(async () => new Response(body, { status: 502 }), 'synthetic-token'))
      .rejects.toMatchObject({ code: 'api-failed', message: 'Cloudflare API response read failed with HTTP 502' })
    expect(body.locked).toBe(false)
  })

  it('accepts the documented create response without an embedded run token', async () => {
    const request = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ success: true, errors: [], result: { id: 'tunnel-1' } })))
    await expect(createTunnel(request, 'synthetic-token', 'account-1', 'fixture')).resolves.toEqual({ id: 'tunnel-1' })
  })

  it.each([null, {}, { success: true, errors: [], result: null }, { success: true, errors: [], result: [{}] }])(
    'rejects malformed remote fields as an API failure (%j)', async reply => {
      const request = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(reply)))
      await expect(resolveAccount(request, 'synthetic-token')).rejects.toBeInstanceOf(CloudflareApiError)
    },
  )

  it('rejects a failing HTTP status even when the body claims success', async () => {
    const request = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ success: true, errors: [], result: [{ id: 'account-1', name: 'fixture' }] }), { status: 502 }))
    await expect(resolveAccount(request, 'synthetic-token')).rejects.toMatchObject({ code: 'api-failed' })
  })
})
