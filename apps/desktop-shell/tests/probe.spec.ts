import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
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
  let close: (() => void) | undefined
  afterEach(() => close?.())

  async function withServer(respond: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void, fn: (origin: string) => Promise<void>): Promise<void> {
    const server = createServer(respond)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    close = () => server.close()
    await fn(origin)
  }

  const nodeFetch: ProbeFetch = (url, init) => fetch(url, init) as unknown as Awaited<ReturnType<ProbeFetch>>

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

  it('reports network errors for unreachable servers', async () => {
    const result = await probeServer('http://127.0.0.1:1', nodeFetch, 3000)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('network')
  })

  it('honours the timeout as a network failure', async () => {
    await withServer((_req, res) => { setTimeout(() => { res.writeHead(200); res.end('{}') }, 5000) }, async (origin) => {
      const result = await probeServer(origin, nodeFetch, 200)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.reason).toBe('network')
    })
  })
})
