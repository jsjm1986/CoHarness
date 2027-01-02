/** Browser API carrier: HTTP upstream plus one bounded WebSocket downlink per event stream. */

import type { ApiProxy, ConnectionInteractions, HostDescription, HostFrame, MuxFrame, RpcRequest, ServerRequest } from './api.ts'
import { AbstractApiClient, ApiTransportError } from './api.ts'
import { randomUuid } from './random-uuid.ts'
import { addressRuntimeUrl, INTERACTIONS_QUERY } from '@deepseek-ai/dsh-host-apiproxy/api'
import { hostFrameSchema, muxFrameSchema } from '@deepseek-ai/dsh-host-apiproxy/api/events.schema'
import { serverRequestSchema } from '@deepseek-ai/dsh-host-apiproxy/api/rpc.schema'
import { HOST_EVENTS_PATH, MUX_EVENTS_PATH } from '../api-path.ts'
import { StreamTermination } from './stream-termination.ts'

type Parser<F> = { parse(value: unknown): F }

/** Bound one browser downlink's retained burst before reconnecting it. */
const SOCKET_QUEUE_MAX_ITEMS = 1024
const SOCKET_QUEUE_MAX_BYTES = 8 * 1024 * 1024

/**
 * Budget size of one text frame: its UTF-16 length, a lower bound of the UTF-8
 * bytes the Host accounted. Re-encoding the frame only to count bytes copied
 * every multi-megabyte tool result once more on the main thread; the bound
 * never rejects a frame the Host's own 8 MiB budget admitted.
 */
function frameBudgetBytes(data: string): number {
  return data.length
}

interface QueuedSocketItem<F> {
  item: RpcRequest<F>
  bytes: number
}

/** Head-indexed, byte-bounded FIFO for a WebSocket downlink. */
class SocketQueue<F> {
  private values: QueuedSocketItem<F>[] = []
  private head = 0
  private bytes = 0

  /** Number of retained items. */
  get length(): number {
    return this.values.length - this.head
  }

  /** Append one item when both queue budgets allow it. */
  push(item: RpcRequest<F>, bytes: number): boolean {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > SOCKET_QUEUE_MAX_BYTES
      || this.length >= SOCKET_QUEUE_MAX_ITEMS
      || this.bytes > SOCKET_QUEUE_MAX_BYTES - bytes) return false
    this.values.push({ item, bytes })
    this.bytes += bytes
    return true
  }

  /** Remove the oldest item and release its byte accounting. */
  shift(): RpcRequest<F> | undefined {
    if (this.head >= this.values.length) return undefined
    const next = this.values[this.head] as QueuedSocketItem<F>
    this.head += 1
    this.bytes -= next.bytes
    if (this.head >= 64 && this.head * 2 >= this.values.length) {
      this.values = this.values.slice(this.head)
      this.head = 0
    }
    return next.item
  }

  /** Drop all retained items. */
  clear(): void {
    this.values = []
    this.head = 0
    this.bytes = 0
  }
}

function matchesRescuePrompt(input: URL, response: Response): boolean {
  if (response.status !== 403 || response.redirected) return false
  for (const key of input.searchParams.keys()) {
    if (key !== INTERACTIONS_QUERY && key !== 'dshTarget') return false
  }
  const targets = input.searchParams.getAll('dshTarget')
  if (targets.length > 1 || targets.length === 1 && targets[0] !== 'personal') return false
  if (response.url === input.href) return true
  // The document identity fence may bind the base connection to the Host's personal target.
  const personal = new URL(input.href)
  addressRuntimeUrl(personal, { kind: 'personal' })
  return response.url === personal.href
}

/** Browser unary calls use fetch. Cancelling a downlink ends its reader and requests WebSocket closure. */
export class WebApiClient extends AbstractApiClient {
  /**
   * @param target - optional authenticated Gateway runtime target.
   * @param timeoutMs - bounded unary timeout.
   * @param maxResponseBytes - successful unary response budget.
   * @param prepareSocketUrl - optional document identity admission before opening a socket.
   * @param described - callback after a validated Host description, before connection streams become ready.
   * @param interactions - the connection's interaction mode, declared on every API and socket URL.
   */
  constructor(
    target?: { readonly kind: 'personal' } | { readonly kind: 'project'; readonly projectId: number },
    timeoutMs?: number,
    maxResponseBytes?: number,
    private readonly prepareSocketUrl?: (url: URL, signal: AbortSignal) => Promise<URL>,
    described?: (description: HostDescription) => void,
    interactions?: ConnectionInteractions,
  ) {
    super(timeoutMs, maxResponseBytes, target, interactions)
    const describe = this.host.describe.bind(this.host)
    this.host.describe = async (payload, signal) => {
      const response = await describe(payload, signal)
      if (response.result.ok) described?.(response.result.value)
      return response
    }
  }

  protected doFetch(input: URL, init?: RequestInit): Promise<Response> {
    const scope: unknown = Reflect.get(globalThis, '__DSH_RESCUE_RECEIPTS__')
    if (typeof scope === 'string' && typeof location !== 'undefined' && input.origin === location.origin
      && (input.pathname === '/api/session.prompt' || input.pathname === '/api/session.promptStatus')) {
      const headers = new Headers(init?.headers)
      headers.set('x-dsh-rescue-receipts', scope)
      if (input.pathname !== '/api/session.prompt' || init?.method !== 'POST' || !/^[a-f0-9]{64}$/u.test(scope)) {
        return globalThis.fetch(input, { ...init, headers })
      }
      // A retry can carry the same durable request ID. Correlate refusals with one HTTP attempt only.
      const attempt = randomUuid()
      headers.set('x-dsh-rescue-attempt', attempt)
      return globalThis.fetch(input, { ...init, headers }).then((response) => {
        if (!matchesRescuePrompt(input, response)
          || response.headers.get('x-dsh-rescue-not-dispatched') !== attempt) return response
        void response.body?.cancel().catch(() => { /* An already closed error body needs no further cleanup. */ })
        throw Object.assign(new ApiTransportError(403, input.pathname), { rescuePromptNotDispatched: true })
      })
    }
    return globalThis.fetch(input, init)
  }

  protected override openMux(
    _payload: Parameters<ApiProxy['events']['mux']>[0]['payload'],
    signal: AbortSignal,
    onOpen?: () => void,
  ): AsyncIterable<RpcRequest<MuxFrame>> {
    return this.readWebSocket(MUX_EVENTS_PATH, signal, muxFrameSchema, onOpen)
  }

  protected override openHost(
    _payload: Parameters<ApiProxy['events']['host']>[0]['payload'],
    signal: AbortSignal,
    onOpen?: () => void,
  ): AsyncIterable<RpcRequest<HostFrame>> {
    return this.readWebSocket(HOST_EVENTS_PATH, signal, hostFrameSchema, onOpen)
  }

  private async *readWebSocket<F extends MuxFrame | HostFrame>(
    path: string,
    signal: AbortSignal,
    frameSchema: Parser<F>,
    onOpen?: () => void,
  ): AsyncGenerator<RpcRequest<F>> {
    const isAborted = (): boolean => signal.aborted
    if (isAborted()) return
    const candidate = this.resolveUrl(path)
    let url: URL
    try { url = this.prepareSocketUrl === undefined ? candidate : await this.prepareSocketUrl(candidate, signal) }
    catch (error) { if (isAborted()) return; throw error }
    if (isAborted()) return
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(url)
    const inbox = new SocketQueue<F>()
    let wake: (() => void) | undefined
    let ended = false
    let termination: StreamTermination | undefined
    const isEnded = (): boolean => ended
    const wakeReader = (): void => {
      wake?.()
      wake = undefined
    }
    const closeForOverflow = (): void => {
      if (ended) return
      ended = true
      termination = new StreamTermination('queue-overflow')
      inbox.clear()
      socket.close()
      wakeReader()
    }
    const enqueue = (item: RpcRequest<F>, bytes: number): boolean => {
      if (!inbox.push(item, bytes)) {
        // A stalled browser consumer must not turn a server burst into an
        // unbounded heap. Reconnect semantics already treat close as a failed
        // generation, so discard the burst and publish one terminal edge.
        console.error(`[client-connection] WebSocket downlink queue exceeded its ${String(SOCKET_QUEUE_MAX_ITEMS)}-item/${String(SOCKET_QUEUE_MAX_BYTES)}-byte budget on ${path}`)
        closeForOverflow()
        return false
      }
      wakeReader()
      return true
    }
    const handleOpen = (): void => { if (!ended) onOpen?.() }
    const handleMessage = (event: MessageEvent): void => {
      if (ended) return
      if (typeof event.data !== 'string') {
        console.error(`[client-connection] dropping malformed WebSocket frame on ${path}: binary frames are unsupported`)
        return
      }
      const bytes = frameBudgetBytes(event.data)
      if (bytes > SOCKET_QUEUE_MAX_BYTES) {
        console.error(`[client-connection] WebSocket downlink frame exceeded its ${String(SOCKET_QUEUE_MAX_BYTES)}-byte budget on ${path}`)
        closeForOverflow()
        return
      }
      let full: ServerRequest
      let frame: F
      try {
        full = serverRequestSchema.parse(JSON.parse(event.data))
        frame = frameSchema.parse(full.payload)
      } catch (error) {
        console.error(`[client-connection] dropping malformed WebSocket frame on ${path}:`, error)
        return
      }
      const accepted = enqueue(
        { rpcId: full.rpcId, payload: frame },
        bytes,
      )
      if (accepted) this.onEnvelope(full)
    }
    const handleClose = (event: CloseEvent): void => {
      if (ended) return
      ended = true
      if (!isAborted()) termination = new StreamTermination('stream-eof', { closeCode: event.code, wasClean: event.wasClean })
      wakeReader()
    }
    const handleAbort = (): void => {
      ended = true
      termination = undefined
      inbox.clear()
      wakeReader()
      if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) socket.close()
    }
    socket.addEventListener('open', handleOpen)
    socket.addEventListener('message', handleMessage)
    socket.addEventListener('close', handleClose, { once: true })
    signal.addEventListener('abort', handleAbort, { once: true })
    if (isAborted()) handleAbort()
    try {
      while (true) {
        while (inbox.length > 0) {
          yield inbox.shift() as RpcRequest<F>
        }
        if (isEnded()) {
          if (termination !== undefined) throw termination
          return
        }
        await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      signal.removeEventListener('abort', handleAbort)
      socket.removeEventListener('open', handleOpen)
      socket.removeEventListener('message', handleMessage)
      socket.removeEventListener('close', handleClose)
      handleAbort()
    }
  }
}
