/**
 * Transport factory: creates the appropriate MCP transport based on the
 * plugin's resolved config. Stdio spawns a child process (with credential
 * scrubbing); Streamable HTTP connects to a URL.
 *
 * @module
 */

import type { FetchLike, Transport } from '@modelcontextprotocol/client'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { McpProcessOwner } from './managed-stdio.ts'
import type { Config } from './index.ts'
import { DEFAULT_MAX_RESPONSE_BYTES } from './limits.ts'

/** Count decoded response bytes before the SDK buffers JSON, errors or SSE blocks. */
function responseBudget(limit: number): FetchLike {
  return async (input, init) => {
    const response = await fetch(input, init)
    if (response.body === null) return response
    const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    const eventStream = init?.method === 'GET' && response.ok && type === 'text/event-stream'
    let bytes = 0
    let lineEmpty = true
    let lastWasCr = false
    let countedCr = false
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (!eventStream) {
          bytes += chunk.byteLength
          if (bytes > limit) throw new Error(`MCP HTTP response exceeds ${limit} bytes`)
        } else {
          for (const byte of chunk) {
            if (lastWasCr && byte === 10) {
              lastWasCr = false
              if (countedCr && ++bytes > limit) throw new Error(`MCP HTTP event exceeds ${limit} bytes`)
              continue
            }
            lastWasCr = byte === 13
            if (lastWasCr || byte === 10) {
              countedCr = !lineEmpty
              if (lineEmpty) { bytes = 0; continue }
              lineEmpty = true
            } else {
              lineEmpty = false
            }
            if (++bytes > limit) throw new Error(`MCP HTTP event exceeds ${limit} bytes`)
          }
        }
        controller.enqueue(chunk)
      },
    }))
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  }
}

/**
 * Create an MCP transport from the resolved plugin config.
 *
 * @param config - Resolved plugin config discriminated on `transport`.
 * @param processes - Required local process owner for stdio; HTTP needs no child process.
 * @returns A connected-ready MCP Transport (stdio or Streamable HTTP).
 */
export function createTransport(config: Config, processes?: McpProcessOwner): Transport {
  switch (config.transport) {
    case 'stdio':
      if (processes === undefined) throw new Error('MCP stdio transport requires its managed process owner')
      return processes.transport(config)
    case 'streamable-http': {
      const url = new URL(config.url)
      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') {
        throw new Error('MCP endpoint requires an HTTP(S) URL without embedded credentials')
      }
      return new StreamableHTTPClientTransport(
        url,
        {
          requestInit: { headers: config.headers },
          redirectPolicy: 'same-origin',
          fetch: responseBudget(config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES),
        },
      )
    }
  }
}
