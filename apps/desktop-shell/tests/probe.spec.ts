import { EventEmitter, once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { parseInstanceIdentity, probeServer, type ProbeFetch } from '../src/shared/probe-contract.ts'

describe('parseInstanceIdentity', () => {
  it('accepts the full gateway response', () => {
    expect(parseInstanceIdentity({ product: 'coharness', version: '1.2.3', release: 'r1', instanceName: '甲公司' }))
      .toEqual({ product: 'coharness', version: '1.2.3', release: 'r1', instanceName: '甲公司' })
  })

  it('accepts null optional fields and ignores unknown extras for forward compatibility', () => {
    expect(parseInstanceIdentity({ product: 'coharness', version: null, release: null, instanceName: null, future: true }))
      .toEqual({ product: 'coharness', version: null, release: null, instanceName: null })
  })

  it('rejects malformed bodies', () => {
    expect(parseInstanceIdentity(null)).toBeNull()
    expect(parseInstanceIdentity('coharness')).toBeNull()
    expect(parseInstanceIdentity({ version: '1' })).toBeNull()
    expect(parseInstanceIdentity({ product: 'coharness', version: 3 })).toBeNull()
  })
})

describe('probeServer', () => {
  async function withServer(respond: RequestListener, fn: (origin: string) => Promise<void>): Promise<void> {
    const server = createServer(respond)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    onTestFinished(async () => {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing probe server port')
    await fn(`http://127.0.0.1:${address.port}`)
  }

  const nodeFetch: ProbeFetch = (url, init) => fetch(url, init)

  it('succeeds against a real HTTP server serving the identity', async () => {
    await withServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ product: 'coharness', version: '1.0.0', release: 'r', instanceName: '测试' }))
    }, async (origin) => {
      const result = await probeServer(origin, nodeFetch)
      expect(result).toEqual({ ok: true, identity: { product: 'coharness', version: '1.0.0', release: 'r', instanceName: '测试' } })
    })
  })

  it('fails closed on a 404, the pre-endpoint gateway behavior', async () => {
    await withServer((_req, res) => { res.writeHead(404); res.end() }, async (origin) => {
      const result = await probeServer(origin, nodeFetch)
      expect(result).toEqual({ ok: false, reason: 'http-status', status: 404 })
    })
  })

  it('fails closed when another product answers', async () => {
    await withServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ product: 'wordpress', version: null, release: null, instanceName: null }))
    }, async (origin) => {
      expect(await probeServer(origin, nodeFetch)).toEqual({ ok: false, reason: 'not-coharness' })
    })
  })

  it('fails closed on non-JSON bodies', async () => {
    await withServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>') }, async (origin) => {
      expect(await probeServer(origin, nodeFetch)).toEqual({ ok: false, reason: 'invalid-body' })
    })
  })

  it('reports a dropped connection before timeout without aborting the request', async () => {
    const drop = vi.fn<RequestListener>((_req, res) => { res.destroy() })
    await withServer(drop, async (origin) => {
      const transport = vi.fn(nodeFetch)
      const result = await probeServer(origin, transport)
      expect(drop).toHaveBeenCalled()
      expect(result).toMatchObject({ ok: false, reason: 'network' })
      expect(transport.mock.calls[0]![1].signal.aborted).toBe(false)
    })
  })

  it('cancels a real HTTP fetch when the server withholds its headers', async () => {
    await withServer((_req, _res) => { /* Keep the connection open until the client aborts. */ }, async (origin) => {
      const transport = vi.fn(nodeFetch)
      const result = await probeServer(origin, transport, 200)
      const { signal } = transport.mock.calls[0]![1]
      expect(signal.aborted).toBe(true)
      expect(signal.reason).toMatchObject({ message: 'probe timed out' })
      expect(result).toEqual({ ok: false, reason: 'network', detail: 'probe timed out' })
    })
  })

  it('closes a real HTTP response stalled partway through the identity', async () => {
    const events = new EventEmitter()
    await withServer((_req, res) => {
      res.on('close', () => { events.emit('closed') })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"product":')
    }, async (origin) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      onTestFinished(() => { vi.useRealTimers() })
      const transport: ProbeFetch = async (url, init) => {
        const response = await fetch(url, init)
        return { status: response.status, json: () => {
          events.emit('reading')
          return response.json()
        } }
      }
      const closed = once(events, 'closed')
      const result = probeServer(origin, transport, 100)
      await once(events, 'reading')
      await vi.advanceTimersByTimeAsync(100)
      await expect(result).resolves.toEqual({ ok: false, reason: 'network', detail: 'probe timed out' })
      await closed
    })
  })

  it.each(['headers', 'body'])('stops waiting for late %s even if the transport ignores cancellation', async (phase) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const json = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 60))
      return { product: 'coharness', version: null, release: null, instanceName: 'Late' }
    })
    const transport = vi.fn<ProbeFetch>(async () => {
      await new Promise(resolve => setTimeout(resolve, phase === 'headers' ? 120 : 60))
      return { status: 200, json }
    })
    const settled = vi.fn()
    const task = probeServer('https://probe.invalid', transport, 100).then(settled)
    const { signal } = transport.mock.calls[0]![1]
    await vi.advanceTimersByTimeAsync(99)
    expect(settled).not.toHaveBeenCalled()
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toHaveBeenCalledWith({ ok: false, reason: 'network', detail: 'probe timed out' })
    expect(signal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(80)
    await task
    expect(json).toHaveBeenCalledTimes(phase === 'headers' ? 0 : 1)
    expect(settled).toHaveBeenCalledOnce()
  })

  it('accepts a complete identity just before the deadline and disarms the timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const identity = { product: 'coharness', version: null, release: null, instanceName: 'Ready' }
    const transport = vi.fn<ProbeFetch>(async () => ({
      status: 200,
      json: () => new Promise(resolve => setTimeout(() => { resolve(identity) }, 99)),
    }))
    const task = probeServer('https://probe.invalid', transport, 100)
    await vi.advanceTimersByTimeAsync(99)
    await expect(task).resolves.toEqual({ ok: true, identity })
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(transport.mock.calls[0]![1].signal.aborted).toBe(false)
  })

  it('aborts a pending request at the configured deadline and reports the timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const transport = vi.fn<ProbeFetch>((_url, { signal }) => new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => { reject(signal.reason) }, { once: true })
      }))
      const result = probeServer('https://probe.invalid', transport, 200)
      expect(transport).toHaveBeenCalledOnce()
      const { signal } = transport.mock.calls[0]![1]
      vi.advanceTimersByTime(199)
      expect(signal.aborted).toBe(false)
      vi.advanceTimersByTime(1)
      expect(signal.aborted).toBe(true)
      await expect(result).resolves.toEqual({ ok: false, reason: 'network', detail: 'probe timed out' })
    } finally {
      vi.useRealTimers()
    }
  })
})
