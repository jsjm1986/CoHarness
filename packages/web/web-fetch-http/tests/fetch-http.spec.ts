import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import WebRuntime from '@deepseek-ai/dsh-web'
import { HttpFetchProvider, LOCAL_FETCH_PROVIDER_ID } from '@deepseek-ai/dsh-web-fetch-http'
import type { HttpFetchLimits } from '@deepseek-ai/dsh-web-fetch-http'
import * as fetchPlugin from '@deepseek-ai/dsh-web-fetch-http'
import { createPinnedLookup, isPublicIpAddress, publicHttpNetwork, requestPinned, resolvePublicAddresses } from '../src/network.ts'
import { classifyContentType, decoderForCharset, isSameOrigin, parseCharset, validateFetchUrl } from '../src/policy.ts'

const limits: HttpFetchLimits = {
  maxUrlLength: 2048,
  maxResponseBytes: 5_000_000,
  maxBodyChars: 100_000,
  timeoutMs: 5_000,
  maxRedirects: 5,
  userAgent: 'test-agent/1.0',
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void

let server: Server
let base: string
let handler: Handler

beforeEach(async () => {
  handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('default') }
  server = createServer((req, res) => { handler(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  base = `http://127.0.0.1:${port}`
  vi.spyOn(publicHttpNetwork, 'resolve').mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await new Promise<void>(resolve => server.close(() => { resolve() }))
})

function provider(overrides: Partial<HttpFetchLimits> = {}): HttpFetchProvider {
  return new HttpFetchProvider({ ...limits, ...overrides })
}

describe('policy helpers', () => {
  it('validates scheme, credentials, and length', () => {
    expect(validateFetchUrl('https://example.com/x', 2048).hostname).toBe('example.com')
    expect(() => validateFetchUrl('ftp://example.com', 2048)).toThrow(expect.objectContaining({ code: 'WEB_INVALID_URL' }))
    expect(() => validateFetchUrl('not a url', 2048)).toThrow(expect.objectContaining({ code: 'WEB_INVALID_URL' }))
    expect(() => validateFetchUrl('https://user:pass@example.com', 2048)).toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
    expect(() => validateFetchUrl(`https://example.com/${'a'.repeat(3000)}`, 2048)).toThrow(expect.objectContaining({ code: 'WEB_INVALID_URL' }))
  })

  it('classifies content types', () => {
    expect(classifyContentType('text/html; charset=utf-8')).toBe('html')
    expect(classifyContentType('application/xhtml+xml')).toBe('html')
    expect(classifyContentType('text/plain')).toBe('text')
    expect(classifyContentType('application/json')).toBe('text')
    expect(classifyContentType('image/png')).toBeUndefined()
    expect(classifyContentType(null)).toBeUndefined()
  })

  it('compares origins', () => {
    expect(isSameOrigin(new URL('https://a.com/x'), new URL('https://a.com/y'))).toBe(true)
    expect(isSameOrigin(new URL('https://a.com'), new URL('https://b.com'))).toBe(false)
    expect(isSameOrigin(new URL('http://a.com'), new URL('https://a.com'))).toBe(false)
  })

  it('parses the charset parameter', () => {
    expect(parseCharset('text/html; charset=UTF-8')).toBe('utf-8')
    expect(parseCharset('text/plain; charset="iso-8859-1"')).toBe('iso-8859-1')
    expect(parseCharset('text/plain')).toBeUndefined()
    expect(parseCharset(null)).toBeUndefined()
  })

  it('builds a decoder for a charset and defaults to UTF-8', () => {
    expect(decoderForCharset(undefined).encoding).toBe('utf-8')
    expect(decoderForCharset('iso-8859-1').encoding).toBe('windows-1252')
    expect(() => decoderForCharset('not-a-charset')).toThrow(expect.objectContaining({ code: 'WEB_UNSUPPORTED_CONTENT_TYPE' }))
  })

  it.each(['utf-8,gbk', 'gbk,utf8', 'not-a-charset, utf-8', 'utf-8 utf8'])('requires strict UTF-8 for %s', (charset) => {
    const decoder = decoderForCharset(charset)
    expect(decoder.encoding).toBe('utf-8')
    expect(decoder.fatal).toBe(true)
  })

  it.each(['gb2312,gbk', 'windows-1252,gbk', ','])('rejects a malformed declaration without UTF-8: %s', (charset) => {
    expect(() => decoderForCharset(charset)).toThrow(expect.objectContaining({ code: 'WEB_UNSUPPORTED_CONTENT_TYPE' }))
  })
})

describe('public-network policy', () => {
  it('accepts a public IPv4 answer without looking up DNS64 prefixes', async () => {
    const resolve = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }])
    await expect(resolvePublicAddresses('example.test', new AbortController().signal, resolve))
      .resolves.toEqual([{ address: '93.184.216.34', family: 4 }])
    expect(resolve).toHaveBeenCalledOnce()
  })

  it.each(['file:///fixture', 'https://fixture@web.example/', 'https://:fixture@web.example/', 'https://web.example/#fragment'])(
    'refuses invalid API destinations before resolving %s',
    async (endpoint) => {
      await expect(fetchPlugin.requestPublicWeb(new URL(endpoint), {}, new AbortController().signal, { body: '{}' }))
        .rejects.toMatchObject({ code: 'WEB_BLOCKED_URL' })
      expect(publicHttpNetwork.resolve).not.toHaveBeenCalled()
    },
  )

  it('refuses to follow a validated credential-bearing POST redirect', async () => {
    const received: Array<{ path: string | undefined; method: string | undefined; authorization: string | undefined }> = []
    handler = (req, res) => {
      received.push({ path: req.url, method: req.method, authorization: req.headers.authorization })
      req.on('end', () => { res.writeHead(307, { location: `${base}/next` }); res.end() })
      req.resume()
    }
    await expect(fetchPlugin.requestPublicWeb(new URL(`${base}/api`), { authorization: 'Bearer test-key' },
      AbortSignal.timeout(5000), { body: '{}', trustedProxyOrigins: [] })).rejects.toThrow()
    expect(received).toEqual([{ path: '/api', method: 'POST', authorization: 'Bearer test-key' }])
  })

  it('accepts only globally reachable unicast addresses', () => {
    for (const address of ['8.8.8.8', '2001:4860:4860::8888', '::ffff:8.8.8.8']) {
      expect(isPublicIpAddress(address), address).toBe(true)
    }
    for (const address of [
      '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254',
      '192.0.2.1', '224.0.0.1', '255.255.255.255', '::', '::1', 'fe80::1',
      'fc00::1', 'ff02::1', '::ffff:127.0.0.1', '64:ff9b::808:808', 'not-an-ip',
    ]) {
      expect(isPublicIpAddress(address), address).toBe(false)
    }
  })

  it('retains one fully public DNS answer set', async () => {
    const resolver = vi.fn(async () => [
      { address: '8.8.4.4', family: 4 },
      { address: '2001:4860:4860::8888', family: 6 },
    ])
    await expect(resolvePublicAddresses('example.test', new AbortController().signal, resolver))
      .resolves.toEqual([
        { address: '8.8.4.4', family: 4 },
        { address: '2001:4860:4860::8888', family: 6 },
      ])
  })

  it('rejects the whole DNS answer set when one address is not public', async () => {
    const resolver = vi.fn(async () => [
      { address: '8.8.8.8', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ])
    await expect(resolvePublicAddresses('rebinding.test', new AbortController().signal, resolver))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
  })

  it('rejects empty and invalid resolver results', async () => {
    await expect(resolvePublicAddresses('empty.test', new AbortController().signal, async () => []))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_ERROR' }))
    await expect(resolvePublicAddresses('family.test', new AbortController().signal, async () => [{ address: '8.8.8.8', family: 0 }]))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_ERROR' }))
    await expect(resolvePublicAddresses('mismatch.test', new AbortController().signal, async () => [{ address: '::1', family: 4 }]))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_ERROR' }))
  })

  it('validates bracketed IPv6 literals after checking for an active DNS64 prefix', async () => {
    const resolver = vi.fn(async () => [{ address: '192.0.0.170', family: 4 }])
    await expect(resolvePublicAddresses('[2001:4860:4860::8888]', new AbortController().signal, resolver))
      .resolves.toEqual([{ address: '2001:4860:4860::8888', family: 6 }])
    expect(resolver).toHaveBeenCalledWith('ipv4only.arpa', { all: true, order: 'verbatim' })
  })

  it.each(['unavailable', 'timeout'] as const)('uses only pinned IPv4 when the DNS64 probe is %s', async (failure) => {
    const resolver = async (name: string) => {
      if (name !== 'ipv4only.arpa') return [{ address: '8.8.8.8', family: 4 }, { address: '2001:4860::8888', family: 6 }]
      if (failure === 'unavailable') throw new Error('DNS64 probe unavailable')
      return new Promise<never>(() => { /* The probe has its own deadline. */ })
    }
    await expect(resolvePublicAddresses('dual-stack.test', new AbortController().signal, resolver,
      { ipv4Fallback: true, timeoutMs: 5 })).resolves.toEqual([{ address: '8.8.8.8', family: 4 }])
    await expect(resolvePublicAddresses('dual-stack.test', new AbortController().signal, resolver,
      { ipv4Fallback: false, timeoutMs: 5 })).rejects.toThrow()
  })

  it('retains IPv6-only verification and caller cancellation', async () => {
    const unavailable = async () => { throw new Error('DNS64 probe unavailable') }
    await expect(resolvePublicAddresses('[2001:4860::8888]', new AbortController().signal, unavailable))
      .rejects.toThrow('DNS64 probe unavailable')
    const controller = new AbortController()
    const requesting = Promise.withResolvers<undefined>()
    const direct = resolvePublicAddresses('dual-stack.test', controller.signal, async (name) => {
      if (name !== 'ipv4only.arpa') return [{ address: '8.8.8.8', family: 4 }, { address: '2001:4860::8888', family: 6 }]
      requesting.resolve(undefined)
      return new Promise<never>(() => { /* The caller owns cancellation. */ })
    })
    await requesting.promise
    const reason = new Error('request ended')
    controller.abort(reason)
    await expect(direct).rejects.toBe(reason)
  })

  it('rejects a network-specific NAT64 address that translates to private IPv4', async () => {
    const resolver = vi.fn(async (hostname: string) => hostname === 'ipv4only.arpa'
      ? [{ address: '2001:4860:64:64::c000:aa', family: 6 }]
      : [{ address: '2001:4860:64:64::7f00:1', family: 6 }])
    await expect(resolvePublicAddresses('nat64.test', new AbortController().signal, resolver))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
  })

  it('accepts a network-specific NAT64 address that translates to public IPv4', async () => {
    const resolver = vi.fn(async (hostname: string) => hostname === 'ipv4only.arpa'
      ? [{ address: '2001:4860:64:64::c000:aa', family: 6 }]
      : [{ address: '2001:4860:64:64::808:808', family: 6 }])
    await expect(resolvePublicAddresses('nat64.test', new AbortController().signal, resolver))
      .resolves.toEqual([{ address: '2001:4860:64:64::808:808', family: 6 }])
  })

  it('deduplicates discovered prefixes and ignores addresses outside their translation layout', async () => {
    const resolver = vi.fn(async (hostname: string) => hostname === 'ipv4only.arpa'
      ? [
        { address: '2001:4860:64:64::c000:aa', family: 6 },
        { address: '2001:4860:64:64::c000:ab', family: 6 },
        { address: '2001:4860:64:64:c0:0:aa00:0', family: 6 },
      ]
      : [
        { address: '2001:4860:65:64::808:808', family: 6 },
        { address: '2001:4860:64:64:100::1', family: 6 },
      ])
    await expect(resolvePublicAddresses('native-v6.test', new AbortController().signal, resolver))
      .resolves.toEqual([
        { address: '2001:4860:65:64::808:808', family: 6 },
        { address: '2001:4860:64:64:100::1', family: 6 },
      ])
  })

  it('stops waiting for DNS when the request is aborted', async () => {
    let finish: (value: never[]) => void = () => {}
    const resolver = vi.fn(() => new Promise<never[]>((resolve) => { finish = resolve }))
    const controller = new AbortController()
    const pending = resolvePublicAddresses('slow.test', controller.signal, resolver)
    controller.abort(new Error('stop'))
    await expect(pending).rejects.toThrow('web fetch aborted during hostname resolution')
    finish([])

    const alreadyAborted = new AbortController()
    alreadyAborted.abort(new Error('already stopped'))
    await expect(resolvePublicAddresses('slow.test', alreadyAborted.signal, resolver))
      .rejects.toThrow('web fetch aborted during hostname resolution')
  })

  it('propagates resolver failures', async () => {
    await expect(resolvePublicAddresses('broken.test', new AbortController().signal, async () => { throw new Error('dns failed') }))
      .rejects.toThrow('dns failed')
  })

  it('serves only the retained addresses through the connector lookup', async () => {
    const lookup = createPinnedLookup([
      { address: '8.8.8.8', family: 4 },
      { address: '2001:4860:4860::8888', family: 6 },
    ])
    const call = (options: Parameters<typeof lookup>[1]) => new Promise<{
      error: NodeJS.ErrnoException | null
      address: string | import('node:dns').LookupAddress[]
      family: number | undefined
    }>((resolve) => {
      lookup('fixed.test', options, (error, address, family) => { resolve({ error, address, family }) })
    })
    await expect(call({ all: true })).resolves.toMatchObject({
      error: null,
      address: [{ address: '8.8.8.8', family: 4 }, { address: '2001:4860:4860::8888', family: 6 }],
    })
    await expect(call({ family: 4 })).resolves.toMatchObject({ error: null, address: '8.8.8.8', family: 4 })
    await expect(call({ family: 'IPv6' })).resolves.toMatchObject({ error: null, address: '2001:4860:4860::8888', family: 6 })
    await expect(call({ family: 'IPv4' })).resolves.toMatchObject({ error: null, address: '8.8.8.8', family: 4 })
    await expect(call({ family: 7 })).resolves.toMatchObject({ error: { code: 'ENOTFOUND' }, address: '', family: 7 })
    await expect(call({ family: 7, all: true })).resolves.toMatchObject({ error: { code: 'ENOTFOUND' }, address: [], family: 7 })
  })

  it('pins the connection to the validated address without resolving the URL hostname again', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('pinned') }
    const { port } = server.address() as AddressInfo
    const request = await requestPinned(
      new URL(`http://does-not-resolve.invalid:${String(port)}/`),
      [{ address: '127.0.0.1', family: 4 }],
      {},
      new AbortController().signal,
    )
    try {
      await expect(request.response.text()).resolves.toBe('pinned')
    } finally {
      await request.close()
    }
  })
})

describe('HttpFetchProvider success', () => {
  it('fetches a text body', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('hello world') }
    const result = await provider().fetch({ url: base })
    expect(provider().available()).toBe(true)
    expect(result.statusCode).toBe(200)
    expect(result.body).toEqual({ kind: 'text', content: 'hello world' })
    expect(result.truncated).toBe(false)
  })

  it('fetches an html body and classifies it as html', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>hi</h1>') }
    const result = await provider().fetch({ url: base })
    expect(result.body).toEqual({ kind: 'html', content: '<h1>hi</h1>' })
  })

  it('sends the configured user agent', async () => {
    let seen: string | undefined
    handler = (req, res) => { seen = req.headers['user-agent']; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok') }
    await provider().fetch({ url: base })
    expect(seen).toBe('test-agent/1.0')
  })

  it('returns a non-2xx response as a result, not an error', async () => {
    handler = (_req, res) => { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('nope') }
    const result = await provider().fetch({ url: base })
    expect(result.statusCode).toBe(404)
    expect(result.body).toEqual({ kind: 'text', content: 'nope' })
  })
})

describe('HttpFetchProvider caps', () => {
  it('rejects an over-cap Content-Length with WEB_FETCH_TOO_LARGE', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '999999' }); res.end('x'.repeat(999999)) }
    await expect(provider({ maxResponseBytes: 10 }).fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_FETCH_TOO_LARGE' }))
  })

  it('truncates a stream that grows past the byte cap', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('abcdefghij') }
    const result = await provider({ maxResponseBytes: 4 }).fetch({ url: base })
    expect(result.body.content).toBe('abcd')
    expect(result.truncated).toBe(true)
  })

  it('does not flag a body that exactly fills the byte cap as truncated', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('abcd') }
    const result = await provider({ maxResponseBytes: 4 }).fetch({ url: base })
    expect(result.body.content).toBe('abcd')
    expect(result.truncated).toBe(false)
  })

  it.each([{ maxBodyChars: 2 }, { maxResponseBytes: 3 }])('keeps only a complete text prefix with %j', async (limits) => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('A🍎')
    }
    expect((await provider(limits).fetch({ url: base })).body.content).toBe('A')
  })

  it('truncates a decoded body past the character cap', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('abcdefghij') }
    const result = await provider({ maxBodyChars: 3 }).fetch({ url: base })
    expect(result.body.content).toBe('abc')
    expect(result.truncated).toBe(true)
  })

  it('rejects an unsupported content type', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'image/png' }); res.end('binary') }
    await expect(provider().fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_UNSUPPORTED_CONTENT_TYPE' }))
  })

  it('rejects a response with no content type at all', async () => {
    handler = (_req, res) => { res.writeHead(200); res.end('no type') }
    await expect(provider().fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_UNSUPPORTED_CONTENT_TYPE' }))
  })

  it('accepts a declared content-length within the cap', async () => {
    handler = (_req, res) => { const body = 'sized'; res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(body.length) }); res.end(body) }
    const result = await provider().fetch({ url: base })
    expect(result.body.content).toBe('sized')
  })

  it('decodes a non-UTF-8 declared charset', async () => {
    // 0xE9 is "é" in ISO-8859-1; decoded as UTF-8 it would be a replacement char.
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain; charset=iso-8859-1' }); res.end(Buffer.from([0x63, 0x61, 0x66, 0xE9])) }
    const result = await provider().fetch({ url: base })
    expect(result.body.content).toBe('café')
  })

  it('rejects an unsupported declared charset', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain; charset=not-a-charset' }); res.end('x') }
    await expect(provider().fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_UNSUPPORTED_CONTENT_TYPE' }))
  })
})

describe('HttpFetchProvider redirects', () => {
  it('follows a same-origin redirect and reports the final URL', async () => {
    handler = (req, res) => {
      if (req.url === '/start') { res.writeHead(302, { location: '/end' }); res.end() }
      else { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('arrived') }
    }
    const result = await provider().fetch({ url: `${base}/start` })
    expect(result.body.content).toBe('arrived')
    expect(result.url).toBe(`${base}/end`)
  })

  it('blocks a cross-origin redirect with WEB_REDIRECT_BLOCKED', async () => {
    handler = (_req, res) => { res.writeHead(302, { location: 'https://example.com/' }); res.end() }
    await expect(provider().fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_REDIRECT_BLOCKED' }))
  })

  it('re-validates a redirect target, rejecting same-origin credentials in the Location', async () => {
    const { port } = server.address() as AddressInfo
    handler = (_req, res) => { res.writeHead(302, { location: `http://user:pass@127.0.0.1:${port}/` }); res.end() }
    await expect(provider().fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
  })

  it('rejects exceeding the redirect hop cap', async () => {
    handler = (req, res) => {
      const n = Number(new URL(req.url ?? '/', base).searchParams.get('n') ?? '0')
      res.writeHead(302, { location: `/?n=${n + 1}` })
      res.end()
    }
    await expect(provider({ maxRedirects: 2 }).fetch({ url: `${base}/?n=0` }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_REDIRECT_BLOCKED' }))
  })

  it('follows exactly maxRedirects hops: a chain landing on the Nth redirect succeeds', async () => {
    // maxRedirects: 2 → /?n=0 → /?n=1 → /?n=2(200). Exactly 2 redirects + 1
    // final = 3 requests; the cap is inclusive of the landing request.
    let requests = 0
    handler = (req, res) => {
      requests++
      const n = Number(new URL(req.url ?? '/', base).searchParams.get('n') ?? '0')
      if (n >= 2) { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('landed') }
      else { res.writeHead(302, { location: `/?n=${n + 1}` }); res.end() }
    }
    const result = await provider({ maxRedirects: 2 }).fetch({ url: `${base}/?n=0` })
    expect(result.body.content).toBe('landed')
    expect(requests).toBe(3)
  })

  it('makes exactly maxRedirects+1 requests before blocking an over-long chain', async () => {
    // maxRedirects: 2 on an infinite chain: requests at n=0,1,2 (the 3rd is the
    // over-limit redirect, refused before its Location is followed) = 3 total.
    let requests = 0
    handler = (req, res) => {
      requests++
      const n = Number(new URL(req.url ?? '/', base).searchParams.get('n') ?? '0')
      res.writeHead(302, { location: `/?n=${n + 1}` })
      res.end()
    }
    await expect(provider({ maxRedirects: 2 }).fetch({ url: `${base}/?n=0` }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_REDIRECT_BLOCKED', message: 'exceeded the maximum of 2 redirects' }))
    expect(requests).toBe(3)
  })

  it('reports an over-limit redirect as "exceeded", not cross-origin, even when the over-limit hop points cross-origin', async () => {
    // The redirect budget is checked BEFORE the over-limit hop's target is
    // origin-validated, so the diagnosis is "exceeded", not "cross-origin".
    handler = (req, res) => {
      const n = Number(new URL(req.url ?? '/', base).searchParams.get('n') ?? '0')
      const location = n === 0 ? '/?n=1' : 'https://example.com/'
      res.writeHead(302, { location })
      res.end()
    }
    await expect(provider({ maxRedirects: 1 }).fetch({ url: `${base}/?n=0` }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_REDIRECT_BLOCKED', message: 'exceeded the maximum of 1 redirects' }))
  })

  it('maxRedirects: 0 follows no redirect but still fetches a direct 200', async () => {
    handler = (req, res) => {
      if (req.url === '/r') { res.writeHead(302, { location: '/done' }); res.end() }
      else { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('direct') }
    }
    await expect(provider({ maxRedirects: 0 }).fetch({ url: `${base}/r` }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_REDIRECT_BLOCKED' }))
    const direct = await provider({ maxRedirects: 0 }).fetch({ url: `${base}/done` })
    expect(direct.body.content).toBe('direct')
  })

  it('treats a redirect without a Location header as a provider error', async () => {
    handler = (_req, res) => { res.writeHead(302); res.end() }
    await expect(provider().fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_ERROR' }))
  })

  it('follows a relative same-origin redirect', async () => {
    handler = (req, res) => {
      if (req.url === '/a') { res.writeHead(301, { location: 'b' }); res.end() }
      else { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('landed') }
    }
    const result = await provider().fetch({ url: `${base}/a` })
    expect(result.body.content).toBe('landed')
  })
})

describe('HttpFetchProvider invalid URLs and abort', () => {
  it('rejects a non-http scheme before any network access', async () => {
    await expect(provider().fetch({ url: 'ftp://example.com' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_INVALID_URL' }))
  })

  it('rejects credentials in the URL', async () => {
    await expect(provider().fetch({ url: 'http://user:pass@127.0.0.1/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_BLOCKED_URL' }))
  })

  it('honors a pre-aborted signal', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(provider().fetch({ url: base }, controller.signal))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_ABORTED' }))
  })

  it('aborts an in-flight fetch via the signal', async () => {
    handler = (_req, _res) => { /* never responds */ }
    const controller = new AbortController()
    const promise = provider().fetch({ url: base }, controller.signal)
    controller.abort()
    await expect(promise).rejects.toThrow(expect.objectContaining({ code: 'WEB_ABORTED' }))
  })

  it('times out a slow response with WEB_FETCH_TIMEOUT', async () => {
    handler = (_req, _res) => { /* never responds */ }
    await expect(provider({ timeoutMs: 50 }).fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_FETCH_TIMEOUT' }))
  })

  it('classifies a timeout DURING the body read as WEB_FETCH_TIMEOUT, not WEB_ABORTED', async () => {
    // Promise body that resolves headers (so fetch() returns) but a content-length
    // that outlasts the bytes sent, so readCapped()'s reader awaits more and the
    // timeout fires mid-read — the reader then surfaces a generic AbortError that
    // must still be recovered as the timeout reason via signal.reason.
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100' })
      res.write('partial')
      // never send the remaining bytes nor end the response
    }
    await expect(provider({ timeoutMs: 80 }).fetch({ url: base }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_FETCH_TIMEOUT' }))
  })

  it('maps a connection failure to WEB_PROVIDER_ERROR', async () => {
    // Port 1 on loopback is not listening: a real connection failure (not abort).
    await expect(provider().fetch({ url: 'http://127.0.0.1:1/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_ERROR' }))
  })

})

describe('HttpFetchProvider body cancellation on error paths', () => {
  /** A fake Response whose body.cancel is observable. */
  type FakeInit = { status: number; headers: Record<string, string>; location?: string }
  function fakeResponse(init: FakeInit): { response: Response; cancelled: () => boolean } {
    let cancelled = false
    const headers = new Headers(init.headers)
    if (init.location !== undefined) headers.set('location', init.location)
    const response = {
      status: init.status,
      headers,
      body: { cancel: () => { cancelled = true; return Promise.resolve() } },
    } as unknown as Response
    return { response, cancelled: () => cancelled }
  }

  function stubRequest(response: Response): void {
    vi.spyOn(publicHttpNetwork, 'request').mockResolvedValue({
      response: response as import('undici').Response,
      close: async () => {},
    })
  }

  it('cancels the body when a cross-origin redirect is blocked', async () => {
    const { response, cancelled } = fakeResponse({ status: 302, headers: {}, location: 'https://elsewhere.test/' })
    stubRequest(response)
    await expect(provider().fetch({ url: 'http://127.0.0.1:9/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_REDIRECT_BLOCKED' }))
    expect(cancelled()).toBe(true)
  })

  it('cancels the body when an unsupported charset is rejected', async () => {
    const { response, cancelled } = fakeResponse({ status: 200, headers: { 'content-type': 'text/plain; charset=not-a-charset' } })
    stubRequest(response)
    await expect(provider().fetch({ url: 'http://127.0.0.1:9/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_UNSUPPORTED_CONTENT_TYPE' }))
    expect(cancelled()).toBe(true)
  })

  it('cancels the body when a redirect has no Location header', async () => {
    const { response, cancelled } = fakeResponse({ status: 302, headers: {} })
    stubRequest(response)
    await expect(provider().fetch({ url: 'http://127.0.0.1:9/' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_ERROR' }))
    expect(cancelled()).toBe(true)
  })

  it('cancels the body before releasing a response with an invalid redirect location', async () => {
    const { response, cancelled } = fakeResponse({ status: 302, headers: {}, location: 'https://[' })
    const release = vi.fn<(bodyCancelled: boolean) => void>()
    vi.spyOn(publicHttpNetwork, 'request').mockResolvedValue({
      response: response as import('undici').Response, close: async () => { release(cancelled()) },
    })
    await expect(provider().fetch({ url: 'http://127.0.0.1:9/' }))
      .rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR', message: 'invalid redirect Location' })
    expect(release).toHaveBeenCalledExactlyOnceWith(true)
  })
})

describe('web-fetch-http plugin registration', () => {
  it('registers the provider into ctx.web (HMR-safe)', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    const fiber = await ctx.plugin(fetchPlugin, {})
    await expect(ctx.web.fetch({ url: `${base}/` }))
      .resolves.toMatchObject({ statusCode: 200 })
    await fiber.dispose()
    await expect(ctx.web.fetch({ url: `${base}/` }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_CONFIGURED_MISSING' }))
  })

  it('has no default export (namespace plugin export shape)', () => {
    expect('default' in fetchPlugin).toBe(false)
  })

  it('rejects a non-positive resource limit at construction', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    await expect(ctx.plugin(fetchPlugin, { maxResponseBytes: -1 }))
      .rejects.toThrow(/maxResponseBytes must be a positive finite number/)
  })

  it('rejects a zero timeout at construction', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    await expect(ctx.plugin(fetchPlugin, { timeoutMs: 0 }))
      .rejects.toThrow(/timeoutMs must be a positive finite number/)
  })

  it('rejects a timeout beyond Node timer range at construction', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    await expect(ctx.plugin(fetchPlugin, { timeoutMs: 2_147_483_648 }))
      .rejects.toThrow(/timeoutMs must be no greater than 2147483647/)
  })

  it('rejects a fractional redirect cap at construction', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    await expect(ctx.plugin(fetchPlugin, { maxRedirects: 1.5 }))
      .rejects.toThrow(/maxRedirects must be a non-negative integer/)
  })

  it('rejects a negative redirect cap at construction', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    await expect(ctx.plugin(fetchPlugin, { maxRedirects: -1 }))
      .rejects.toThrow(/maxRedirects must be a non-negative integer/)
  })

  it('accepts maxRedirects: 0 (follow no redirects) as valid config', async () => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { fetchProvider: LOCAL_FETCH_PROVIDER_ID })
    const fiber = await ctx.plugin(fetchPlugin, { maxRedirects: 0 })
    await expect(ctx.web.fetch({ url: `${base}/` }))
      .resolves.toMatchObject({ statusCode: 200 })
    await fiber.dispose()
  })
})

describe('HttpFetchProvider charset recovery', () => {
  it.each(['utf-8,gbk', 'gbk,utf8', 'not-a-charset, utf-8'])('decodes UTF-8 HTML declared as %s', async (charset) => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': `text/html; charset=${charset}` })
      res.end('<meta charset="UTF-8"><p>你好</p>')
    }
    const result = await provider().fetch({ url: base })
    expect(result.body).toEqual({ kind: 'html', content: '<meta charset="UTF-8"><p>你好</p>' })
    expect(result.truncated).toBe(false)
  })

  it.each([
    ['gbk,utf-8', [0xE4, 0xB8]], // Valid GBK, but an incomplete UTF-8 sequence at EOF.
    ['gbk,utf-8', [0xE4]],
    ['gbk,utf-8', [0x81, 0x20]],
    ['gbk,utf-8', [0xD6, 0xD0, 0xCE, 0xC4]],
    ['not-a-charset,utf-8', [0xD6, 0xD0, 0xCE, 0xC4]],
    ['utf8,utf-8', [0x81, 0x20]],
  ] as const)('rejects non-UTF-8 bytes for %s: %j', async (charset, bytes) => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': `text/plain; charset=${charset}` })
      res.end(Buffer.from(bytes))
    }
    await expect(provider().fetch({ url: base })).rejects.toThrow(expect.objectContaining({
      code: 'WEB_UNSUPPORTED_CONTENT_TYPE',
      message: 'response body is not valid UTF-8 for the malformed charset declaration',
    }))
  })

  it.each(['gb2312,gbk', 'windows-1252,gbk'])('rejects a legacy-only compound declaration: %s', async (charset) => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': `text/plain; charset=${charset}` })
      res.end(Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]))
    }
    await expect(provider().fetch({ url: base })).rejects.toThrow(expect.objectContaining({
      code: 'WEB_UNSUPPORTED_CONTENT_TYPE', message: `unsupported charset "${charset}"`,
    }))
  })

  it('keeps single-label GBK decoding', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=gbk' })
      res.end(Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]))
    }
    expect((await provider().fetch({ url: base })).body.content).toBe('中文')
  })

  it('keeps replacement decoding for a single declared charset', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(Buffer.from([0xE4, 0xB8]))
    }
    expect((await provider().fetch({ url: base })).body.content).toBe('�')
  })

  it.each([
    ['中文', 5, true],
    ['中文', 3, true],
    ['中', 3, false],
  ] as const)('returns complete UTF-8 characters for %j with byte cap %i (truncated: %s)', async (body, maxResponseBytes, truncated) => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=gbk,utf-8' })
      res.end(body)
    }
    const result = await provider({ maxResponseBytes }).fetch({ url: base })
    expect(result.body.content).toBe('中')
    expect(result.truncated).toBe(truncated)
  })

  it('validates EOF when the response exactly fills the byte cap', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=gbk,utf-8' })
      res.end(Buffer.from([0xE4, 0xB8]))
    }
    await expect(provider({ maxResponseBytes: 2 }).fetch({ url: base })).rejects.toThrow(expect.objectContaining({
      code: 'WEB_UNSUPPORTED_CONTENT_TYPE',
      message: 'response body is not valid UTF-8 for the malformed charset declaration',
    }))
  })
})
