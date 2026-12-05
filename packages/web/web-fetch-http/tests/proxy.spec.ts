import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { HttpFetchProvider, requestPublicWeb } from '@deepseek-ai/dsh-web-fetch-http'
import type { HttpFetchLimits } from '@deepseek-ai/dsh-web-fetch-http'
import { publicHttpNetwork, resolvePublicAddresses } from '../src/network.ts'

const limits: HttpFetchLimits = {
  maxUrlLength: 2048,
  maxResponseBytes: 5_000_000,
  maxBodyChars: 100_000,
  timeoutMs: 5_000,
  maxRedirects: 5,
  userAgent: 'test-agent/1.0',
}

/** Absolute-form targets the fake proxy saw; a populated entry proves the hop was tunnelled. */
let proxied: string[]
let proxy: Server
let origin: Server
let proxyUrl: string
let originUrl: string

/**
 * The target for every assertion about a tunnelled hop. Loopback cannot serve: no policy routes
 * this machine through a proxy. The proxy answers the absolute-form request, so the host needs only
 * a stubbed public answer from the local resolver.
 */
const proxyTarget = 'http://origin.test/page'
const publicAnswer = [{ address: '93.184.216.34', family: 4 as const }]
let disposeProxy: (() => Promise<void>) | undefined
const tunnelSockets = new Set<Duplex>()

function listen(server: Server): Promise<AddressInfo> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => { resolve(server.address() as AddressInfo) })
  })
}

function respond(_request: IncomingMessage, response: ServerResponse, body: string): void {
  response.writeHead(200, { 'content-type': 'text/plain' })
  response.end(body)
}

beforeEach(async () => {
  proxied = []
  proxy = createServer((request, response) => {
    proxied.push(request.url ?? '')
    respond(request, response, 'via-proxy')
  })
  origin = createServer((request, response) => { respond(request, response, 'direct') })
  const [proxyAddress, originAddress] = await Promise.all([listen(proxy), listen(origin)])
  proxyUrl = `http://127.0.0.1:${String(proxyAddress.port)}`
  originUrl = `http://127.0.0.1:${String(originAddress.port)}/page`
})

afterEach(async () => {
  for (const socket of tunnelSockets) socket.destroy()
  tunnelSockets.clear()
  await disposeProxy?.()
  disposeProxy = undefined
  vi.restoreAllMocks()
  proxy.closeAllConnections()
  origin.closeAllConnections()
  await Promise.all([
    new Promise<void>((resolve) => { proxy.close(() => { resolve() }) }),
    new Promise<void>((resolve) => { origin.close(() => { resolve() }) }),
  ])
})

function tunnelTo(port: number, attempts: string[], refuse?: string): void {
  proxy.on('connect', (request, client, head) => {
    tunnelSockets.add(client)
    client.once('close', () => { tunnelSockets.delete(client) })
    const target = request.url ?? ''
    attempts.push(target)
    if (target === refuse) { client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); return }
    const upstream = connect(port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      client.pipe(upstream).pipe(client)
    })
    tunnelSockets.add(upstream)
    upstream.once('error', () => { client.destroy() })
    client.once('close', () => { upstream.destroy(); tunnelSockets.delete(upstream) })
  })
}

/**
 * Install the policy of a user who exported one proxy for both schemes; the fixture disposes it
 * after every case.
 */
async function installProxy(): Promise<() => Promise<void>> {
  const env = { get: (name: string) => (name === 'HTTP_PROXY' || name === 'HTTPS_PROXY' ? { value: proxyUrl } : undefined) }
  return await installProxyFromEnvironment(env, () => undefined)
}

describe('fetching through a proxy', () => {
  it('does not replay a credential-bearing POST after a tunnel delivers it', async () => {
    const received: Array<string | undefined> = []
    origin.removeAllListeners('request')
    origin.on('request', (request) => {
      received.push(request.headers.authorization)
      request.socket.destroy()
    })
    const attempted: string[] = []
    tunnelTo((origin.address() as AddressInfo).port, attempted)
    disposeProxy = await installProxy()
    await expect(requestPublicWeb(new URL('http://origin.test:8088/api'), { authorization: 'Bearer test-key' },
      AbortSignal.timeout(3500), {
        body: '{}', trustedProxyOrigins: [], resolve: async () => [
          ...publicAnswer, { address: '8.8.8.8', family: 4 },
        ],
      })).rejects.toHaveProperty('cause.code', expect.stringMatching(/^(UND_ERR_SOCKET|ECONNRESET)$/u))
    expect(attempted).toEqual(['93.184.216.34:8088'])
    expect(received).toEqual(['Bearer test-key'])
  })

  it('pins a managed CONNECT target and sends the original name inside the tunnel', async () => {
    const hostnames: Array<string | undefined> = []
    origin.removeAllListeners('request')
    origin.on('request', (request, response) => {
      hostnames.push(request.headers.host)
      respond(request, response, 'tunnel response')
    })
    const attempted: string[] = []
    tunnelTo((origin.address() as AddressInfo).port, attempted, '[2001:4860:4860::8888]:80')
    disposeProxy = await installProxy()
    const fetcher = new HttpFetchProvider(limits, async () => [
      { address: '2001:4860:4860::8888', family: 6 }, ...publicAnswer,
    ], () => [])
    const result = await fetcher.fetch({ url: proxyTarget })
    expect(result.body.content).toBe('tunnel response')
    expect(attempted).toEqual(['[2001:4860:4860::8888]:80', '93.184.216.34:80'])
    expect(hostnames).toEqual(['origin.test'])
    expect(proxied).toEqual([])
  })

  it('uses the default HTTPS port and refuses a proxy that drops the CONNECT exchange', async () => {
    const attempted: string[] = []
    proxy.on('connect', (request, client) => {
      attempted.push(request.url ?? '')
      client.destroy()
    })
    disposeProxy = await installProxy()
    const fetcher = new HttpFetchProvider(limits, async () => publicAnswer, () => [])
    await expect(fetcher.fetch({ url: 'https://origin.test/page' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(attempted).toEqual(['93.184.216.34:443'])
  })

  it('allows hostname delegation only for the operator-approved proxy origin', async () => {
    disposeProxy = await installProxy()
    const resolver = () => Promise.resolve(publicAnswer)
    const trusted = new HttpFetchProvider(limits, resolver, () => [proxyUrl])
    expect((await trusted.fetch({ url: proxyTarget })).body.content).toBe('via-proxy')
    expect(proxied).toEqual([proxyTarget])

    proxy.on('connect', (_request, client) => { client.end('HTTP/1.1 403 Forbidden\r\n\r\n') })
    const unapproved = new HttpFetchProvider(limits, resolver, () => ['http://different-proxy.test'])
    await expect(unapproved.fetch({ url: proxyTarget })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(proxied).toEqual([proxyTarget])
  })

  it('validates the hostname locally, then tunnels the request without pinning', async () => {
    const resolve = vi.spyOn(publicHttpNetwork, 'resolve').mockResolvedValue(publicAnswer)
    const pinned = vi.spyOn(publicHttpNetwork, 'request')
    disposeProxy = await installProxy()

    const result = await new HttpFetchProvider(limits).fetch({ url: proxyTarget })

    expect(result.body.content).toBe('via-proxy')
    expect(proxied).toEqual([proxyTarget])
    expect(resolve).toHaveBeenCalledOnce()
    expect(resolve.mock.calls[0]?.[0]).toBe('origin.test')
    expect(pinned).not.toHaveBeenCalled()
  })

  it.each(['10.0.0.1', '169.254.169.254', '127.0.0.1'])(
    'refuses a hostname that resolves to %s before the proxy receives it',
    async (address) => {
      // The real resolver checks the stubbed lookup answer, so the refusal is the production one.
      const lookup = vi.fn().mockResolvedValue([{ address, family: 4 }])
      vi.spyOn(publicHttpNetwork, 'resolve').mockImplementation(async (hostname, signal) =>
        await resolvePublicAddresses(hostname, signal, lookup))
      disposeProxy = await installProxy()

      await expect(new HttpFetchProvider(limits).fetch({ url: 'http://metadata.internal.test/latest' }))
        .rejects.toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
      expect(lookup).toHaveBeenCalledOnce()
      expect(proxied).toEqual([])
    },
  )

  it('refuses a hostname the local resolver cannot answer instead of letting the proxy resolve it', async () => {
    vi.spyOn(publicHttpNetwork, 'resolve').mockImplementation(async (hostname, signal) =>
      await resolvePublicAddresses(hostname, signal, () => Promise.resolve([])))
    disposeProxy = await installProxy()

    await expect(new HttpFetchProvider(limits).fetch({ url: 'http://jenkins.corp.test/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_ERROR' }))
    expect(proxied).toEqual([])
  })

  it('keeps resolving and pinning a hop the policy does not proxy', async () => {
    const resolve = vi.spyOn(publicHttpNetwork, 'resolve')
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
    // No bypass entry needed: a resolved policy never routes loopback through a proxy, which is
    // exactly the case this asserts still resolves and pins.
    disposeProxy = await installProxy()

    const result = await new HttpFetchProvider(limits).fetch({ url: originUrl })

    expect(result.body.content).toBe('direct')
    expect(proxied).toEqual([])
    expect(resolve).toHaveBeenCalledOnce()
  })

  it('resolves and pins when no proxy is installed', async () => {
    const resolve = vi.spyOn(publicHttpNetwork, 'resolve')
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }])

    const result = await new HttpFetchProvider(limits).fetch({ url: originUrl })

    expect(result.body.content).toBe('direct')
    expect(resolve).toHaveBeenCalledOnce()
  })

  it.each(['10.0.0.5', '169.254.169.254', '127.0.0.2'])(
    'refuses %s instead of letting the proxy reach it for us',
    async (host) => {
      const resolve = vi.spyOn(publicHttpNetwork, 'resolve')
      disposeProxy = await installProxy()

      // A literal reaches the same resolver as a hostname, which refuses it without a DNS query.
      await expect(new HttpFetchProvider(limits).fetch({ url: `http://${host}:8080/` }))
        .rejects.toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
      expect(proxied).toEqual([])
      expect(resolve).toHaveBeenCalledOnce()
    },
  )

  it('still refuses a cross-origin redirect on the proxied path', async () => {
    proxy.removeAllListeners('request')
    proxy.on('request', (request, response) => {
      proxied.push(request.url ?? '')
      response.writeHead(302, { location: 'http://elsewhere.example/next' })
      response.end()
    })
    vi.spyOn(publicHttpNetwork, 'resolve').mockResolvedValue(publicAnswer)
    disposeProxy = await installProxy()

    await expect(new HttpFetchProvider(limits).fetch({ url: proxyTarget }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_REDIRECT_BLOCKED' }))
  })

  it('still refuses a URL the transport policy rejects before any hop', async () => {
    disposeProxy = await installProxy()

    await expect(new HttpFetchProvider(limits).fetch({ url: 'ftp://example.com/x' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_INVALID_URL' }))
    expect(proxied).toEqual([])
  })
})
