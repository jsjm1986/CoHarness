import { createServer, type Server, type ServerResponse } from 'node:http'
import { LATEST_PROTOCOL_VERSION, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterEach, describe, expect, it } from 'vitest'
import { createTransport } from '../src/transport.ts'

const servers: Server[] = []
const transports: ReturnType<typeof createTransport>[] = []

afterEach(async () => {
  await Promise.all(transports.splice(0).map(async (transport) => { await transport.close() }))
  await Promise.all(servers.splice(0).map(async (server) => {
    if (!server.listening) return
    await new Promise<void>((resolve, reject) => {
      server.close((error) => { if (error) reject(error); else resolve() })
      server.closeAllConnections()
    })
  }))
})

async function listen(server: Server): Promise<string> {
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('MCP fixture did not bind TCP')
  return `http://127.0.0.1:${String(address.port)}/mcp`
}

function transport(url: string, maxResponseBytes?: number): ReturnType<typeof createTransport> {
  const result = createTransport({
    transport: 'streamable-http',
    serverName: 'redirect-test',
    url,
    headers: { 'x-api-key': 'synthetic-test-key' },
    toolCallTimeoutMs: 60_000,
    failOnStartupError: false,
    closeTimeoutMs: 5_000, expandTemplates: false,
    ...(maxResponseBytes === undefined ? {} : { maxResponseBytes }),
  })
  transports.push(result)
  return result
}

describe('HTTP MCP request destinations', () => {
  it.each(['data:application/json,{}', 'http://fixture:fixture@127.0.0.1/mcp'])('refuses an unsupported MCP endpoint form', (url) => {
    expect(() => transport(url)).toThrow('HTTP(S) URL without embedded credentials')
  })
  it.each([307, 308])('rejects a cross-origin %s before forwarding headers or the body', async (status) => {
    let redirectedRequests = 0
    const destination = await listen(createServer((request, response) => {
      redirectedRequests += 1
      request.resume()
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }))
    }))
    const origin = await listen(createServer((request, response) => {
      request.resume()
      response.writeHead(status, { Location: destination }).end()
    }))
    const client = transport(origin)
    await client.start()

    await expect(client.send({ jsonrpc: '2.0', id: 1, method: 'ping' })).rejects.toThrow()
    expect(redirectedRequests).toBe(0)
  })

  it('sends configured headers to the configured destination', async () => {
    const keys: Array<string | undefined> = []
    const destination = await listen(createServer((request, response) => {
      keys.push(request.headers['x-api-key'] as string | undefined)
      request.resume()
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }))
    }))
    const client = transport(destination)
    await client.start()

    await client.send({ jsonrpc: '2.0', id: 1, method: 'ping' })
    expect(keys).toEqual(['synthetic-test-key'])
  })

  it('follows a same-origin redirect with the existing request method and headers', async () => {
    let received: { method: string | undefined; key: string | string[] | undefined } | undefined
    const url = await listen(createServer((request, response) => {
      request.resume()
      if (request.url === '/mcp') { response.writeHead(307, { Location: '/endpoint' }).end(); return }
      received = { method: request.method, key: request.headers['x-api-key'] }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"jsonrpc":"2.0","id":1,"result":{}}')
    }))
    const client = transport(url)
    await client.start()
    await client.send({ jsonrpc: '2.0', id: 1, method: 'ping' })
    expect(received).toEqual({ method: 'POST', key: 'synthetic-test-key' })
  })

  it('closes a streamed JSON response before buffering more than its configured budget', async () => {
    const closed = Promise.withResolvers<undefined>()
    const url = await listen(createServer((request, response) => {
      request.resume()
      response.once('close', () => { closed.resolve(undefined) })
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.write('{"jsonrpc":"2.0","id":1,"result":{"text":"')
      response.write('é'.repeat(48))
    }))
    const client = transport(url, 96)
    await client.start()
    await expect(client.send({ jsonrpc: '2.0', id: 1, method: 'ping' })).rejects.toThrow('MCP HTTP response exceeds 96 bytes')
    await closed.promise
  })

  it('accepts a bodyless response after terminating an HTTP session', async () => {
    let deletedSession: string | undefined
    const url = await listen(createServer((request, response) => {
      request.resume()
      if (request.method === 'DELETE') {
        deletedSession = request.headers['mcp-session-id'] as string | undefined
        response.writeHead(204).end()
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'fixture-session' })
      response.end('{"jsonrpc":"2.0","id":1,"result":{}}')
    }))
    const client = transport(url)
    if (!(client instanceof StreamableHTTPClientTransport)) throw new Error('Expected an HTTP MCP transport')
    await client.start()
    await client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      clientInfo: { name: 'fixture', version: '1.0.0' },
      capabilities: {},
    } })
    await client.terminateSession()
    expect(deletedSession).toBe('fixture-session')
    expect(client.sessionId).toBeUndefined()
  })

  it('counts open event-stream blocks independently and closes an oversized pending block', async () => {
    const seen = Promise.withResolvers<undefined>(), closed = Promise.withResolvers<undefined>(), failed = Promise.withResolvers<Error>()
    let serverResponse: ServerResponse | undefined
    let requests = 0
    const event = 'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}'
    const url = await listen(createServer((request, response) => {
      request.resume()
      if (request.method === 'POST') { response.writeHead(202).end(); return }
      requests++
      if (requests !== 1) { response.writeHead(405).end(); return }
      response.once('close', () => { closed.resolve(undefined) })
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(event + '\r')
      response.write('\n\r\n' + event + '\n\n')
      serverResponse = response
    }))
    const client = transport(url, 96)
    let notifications = 0
    client.onmessage = () => { if (++notifications === 2) seen.resolve(undefined) }
    client.onerror = (error) => { if (error.message.includes('MCP HTTP event exceeds')) failed.resolve(error) }
    await client.start()
    await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    await seen.promise
    expect(serverResponse).toBeDefined()
    serverResponse!.write(': fixture comment ' + 'z'.repeat(92))
    expect((await failed.promise).message).toContain('MCP HTTP event exceeds 96 bytes')
    await closed.promise
    expect(notifications).toBe(2)
  })

  it('counts both bytes of a CRLF line ending against the event budget', async () => {
    const closed = Promise.withResolvers<undefined>(), failed = Promise.withResolvers<Error>()
    let opened = false
    const url = await listen(createServer((request, response) => {
      request.resume()
      if (request.method === 'POST') { response.writeHead(202).end(); return }
      if (opened) { response.writeHead(405).end(); return }
      opened = true
      response.once('close', () => { closed.resolve(undefined) })
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('data: ' + 'x'.repeat(89) + '\r')
      response.write('\n')
    }))
    const client = transport(url, 96)
    client.onerror = (error) => { if (error.message.includes('MCP HTTP event exceeds')) failed.resolve(error) }
    await client.start()
    await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    expect((await failed.promise).message).toContain('MCP HTTP event exceeds 96 bytes')
    await closed.promise
  })
})
