/** Backpressured outbound connections to an enrolled computer's existing local Gateway. */
import { Agent, request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http'
import http2, { type IncomingHttpHeaders as Http2IncomingHeaders, type OutgoingHttpHeaders as Http2OutgoingHeaders, type ServerHttp2Stream } from 'node:http2'
import { connect, type Socket } from 'node:net'
import { Duplex, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import WebSocket, { createWebSocketStream } from 'ws'
import { z } from 'zod'
import { nodeUuidSchema, type NodeCredential, type NodeLease } from './node-access.ts'
import type { NodeDialer } from './node-dialer.ts'
import { NODE_CONNECTION_HEADER, NODE_EPOCH_HEADER, NodeChannelError, type NodeProbeId } from './node-channel-protocol.ts'
import { httpConnectionFields } from './http-connection-fields.ts'
import { readResponseJson } from './response-budget.ts'

/** Dedicated binary transport, separate from bounded control JSON messages. */
export const NODE_SERVICE_STREAM_PATH = '/internal/nodes/streams/'
/** Gateway identity and transport version shared by the peer handshake and binary stream. */
export const NODE_SERVICE_PROTOCOL_VERSION = 1
/** WebSocket subprotocol for one HTTP connection, including a possible browser upgrade. */
export const NODE_SERVICE_STREAM_PROTOCOL = `dsh-node-service-v${NODE_SERVICE_PROTOCOL_VERSION}`
/** WebSocket subprotocol for one multiplexed HTTP/2 (h2c) trunk carrying concurrent HTTP requests. */
export const NODE_SERVICE_H2_STREAM_PROTOCOL = `dsh-node-service-h2-v${NODE_SERVICE_PROTOCOL_VERSION}`
/** Maximum concurrent HTTP/2 streams advertised on one multiplexed node-service trunk. */
export const NODE_SERVICE_H2_MAX_CONCURRENT_STREAMS = 100
/** Initial HTTP/2 flow-control window (bytes) per stream to avoid small-window stalls on WAN links. */
export const NODE_SERVICE_H2_INITIAL_WINDOW_BYTES = 1024 * 1024
/** Private local attestation route; the node's live credential and exact lease are required. */
export const NODE_SERVICE_IDENTITY_PATH = '/internal/nodes/service'
/** Request fence checked by a Gateway before processing a forwarded operation. */
export const NODE_SERVICE_TARGET_HEADER = 'x-dsh-target-node'
/** Destination Gateway's generation for a forwarded Runtime asset response. */
export const NODE_SERVICE_ASSET_GENERATION_HEADER = 'x-dsh-asset-generation'
/** Request challenge and owning Host's response for a complete release combo digest. */
export const RELEASE_COMBO_DIGEST_HEADER = 'x-dsh-release-combo-sha256'
/** Port of the unopened loopback data socket this authenticated local probe owns. */
export const NODE_SERVICE_LOCAL_PORT_HEADER = 'x-dsh-node-service-local-port'
/** Maximum binary message size; arbitrary source chunks are split before transmission. */
export const NODE_SERVICE_FRAME_BYTES = 65_536

/** Expected forwarding refusal; peer diagnostics and credentials are excluded. */
export class NodeServiceError extends Error {
  /**
   * @param status - public HTTP refusal status.
   * @param code - stable service-admission failure.
   * @param cause - internal diagnostic evidence excluded from public responses.
   */
  constructor(readonly status: 400 | 403 | 404 | 409 | 503 | 504,
    readonly code: 'node-service/unavailable' | 'node-service/mismatch' | 'node-service/busy'
      | 'node-service/cancelled' | 'node-service/timeout' | 'node-service/closed' | 'node-service/invalid-target', cause?: unknown) {
    super(code, { cause }); this.name = 'NodeServiceError'
  }
}

/** Identity reported by the existing Gateway on the enrolled computer. */
export const nodeServiceIdentitySchema = z.object({
  protocolVersion: z.literal(NODE_SERVICE_PROTOCOL_VERSION), organizationId: nodeUuidSchema, nodeId: nodeUuidSchema,
  release: z.string().min(1).max(256).nullable(),
}).strict()

/** Local service connection configuration, resolved independently of browser input. */
export interface NodeServiceBridgeConfig {
  localUrl: string
  /** Agent-wide control admission for local socket identity checks. */
  attest?: (operation: () => Promise<void>) => Promise<void>
  /** Ordered center dial candidates shared with the channel and control requests. */
  dialer: NodeDialer
  credential: NodeCredential
  lease: NodeLease
  requestTimeoutMs: number
  /** A non-null value retains an older center's release requirement. Null matches the local Gateway by wire version and identity. */
  release: string | null
}

/**
 * Accept only a fixed loopback HTTP origin for the existing node-local Gateway.
 * @param value - operator-configured origin; no browser or center request may choose it.
 * @returns the normalized local origin.
 */
export function nodeServiceLocalOrigin(value: string): string {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('HGW_NODE_LOCAL_GATEWAY_URL must be a loopback HTTP origin') }
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)
    || url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    throw new Error('HGW_NODE_LOCAL_GATEWAY_URL must be a loopback HTTP origin')
  }
  return url.origin
}

/**
 * Wrap a raw byte duplex so `node:http2`'s internal `JSStreamSocket` never observes an error
 * while a write callback is pending (which triggers Node's `ERR_INTERNAL_ASSERTION` in `doWrite`).
 * @param wire - underlying WebSocket duplex stream.
 * @returns a duplex adapter safe for `http2.connect` and `http2.createServer`.
 */
export function nodeServiceH2Duplex(wire: Duplex): Duplex {
  let pendingWrite: (() => void) | undefined
  let ended = false
  const finishPendingWrite = () => {
    const callback = pendingWrite
    pendingWrite = undefined
    callback?.()
  }
  const adapter = new Duplex({
    highWaterMark: NODE_SERVICE_FRAME_BYTES,
    allowHalfOpen: false,
    read() {
      if (!wire.destroyed) wire.resume()
    },
    write(chunk: Buffer, _encoding, callback) {
      if (ended || wire.destroyed || !wire.writable) {
        callback()
        return
      }
      const ok = wire.write(chunk)
      if (ended || wire.destroyed || ok || wire.writableLength < NODE_SERVICE_FRAME_BYTES * 4) {
        callback()
        return
      }
      pendingWrite = callback
      wire.once('drain', finishPendingWrite)
    },
    final(callback) {
      finishPendingWrite()
      if (!wire.destroyed && wire.writable) wire.end()
      callback()
    },
    destroy(error, callback) {
      ended = true
      wire.removeListener('drain', finishPendingWrite)
      finishPendingWrite()
      if (!wire.destroyed) wire.destroy()
      callback(error)
    },
  })
  const closeAdapter = (error?: Error) => {
    if (ended) return
    ended = true
    wire.removeListener('drain', finishPendingWrite)
    finishPendingWrite()
    if (!adapter.destroyed) adapter.destroy(error)
  }
  wire.on('data', (chunk: Buffer) => {
    if (ended || adapter.destroyed) return
    if (!adapter.push(chunk)) wire.pause()
  })
  wire.once('end', () => {
    if (!ended && !adapter.destroyed) adapter.push(null)
  })
  wire.on('error', closeAdapter)
  wire.once('close', () => { closeAdapter() })
  if (wire.destroyed || wire.closed) closeAdapter()
  return adapter
}

/**
 * Wrap one ws connection with Node stream backpressure and bounded binary messages.
 * @param socket - authenticated, endpoint-owned WebSocket.
 * @returns a duplex stream; destroying it closes the underlying connection and framing pipeline.
 */
export function nodeServiceDuplex(socket: WebSocket): Duplex {
  const wire = createWebSocketStream(socket, { highWaterMark: NODE_SERVICE_FRAME_BYTES, allowHalfOpen: false })
  const chunks = new Transform({
    highWaterMark: NODE_SERVICE_FRAME_BYTES,
    transform(chunk: Buffer, _encoding, done) {
      for (let offset = 0; offset < chunk.length; offset += NODE_SERVICE_FRAME_BYTES) {
        this.push(chunk.subarray(offset, offset + NODE_SERVICE_FRAME_BYTES))
      }
      done()
    },
  })
  const stream = Duplex.from({ readable: wire, writable: chunks })
  void pipeline(chunks, wire).catch((error: unknown) => { stream.destroy(error instanceof Error ? error : new Error('Node service stream interrupted')) })
  stream.once('close', () => { chunks.destroy(); wire.destroy() })
  return stream
}

async function localSocket(url: URL, signal: AbortSignal): Promise<Socket> {
  signal.throwIfAborted()
  // A local response EOF must leave the reverse pipeline alive until its WebSocket output drains.
  // Disable Nagle so small interactive RPCs and terminal keystrokes do not stall on delayed ACKs.
  const socket = connect({ host: url.hostname === '[::1]' ? '::1' : url.hostname, port: Number(url.port || '80'), allowHalfOpen: true, noDelay: true })
  socket.pause()
  return new Promise<Socket>((resolve, reject) => {
    const abort = () => { cleanup(); socket.destroy(); reject(signal.reason) }
    const failed = (error: Error) => { cleanup(); socket.destroy(); reject(error) }
    const cleanup = () => { signal.removeEventListener('abort', abort); socket.removeListener('error', failed) }
    signal.addEventListener('abort', abort, { once: true })
    socket.once('error', failed)
    socket.once('connect', () => { cleanup(); resolve(socket) })
  })
}

const HTTP2_FORBIDDEN_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
])

function toLocalHttp1Headers(incoming: Http2IncomingHeaders): OutgoingHttpHeaders {
  const result: OutgoingHttpHeaders = {}
  const authority = incoming[':authority']
  if (typeof authority === 'string' && authority.length > 0) result.host = authority
  for (const [key, value] of Object.entries(incoming)) {
    if (key.startsWith(':') || value === undefined || HTTP2_FORBIDDEN_HEADERS.has(key)) continue
    if (key === 'cookie' && Array.isArray(value)) result[key] = value.join('; ')
    else result[key] = value
  }
  return result
}

function toHttp2ResponseHeaders(status: number, incoming: IncomingHttpHeaders): Http2OutgoingHeaders {
  const result: Http2OutgoingHeaders = { ':status': status }
  const omitted = httpConnectionFields(incoming.connection)
  for (const [key, value] of Object.entries(incoming)) {
    if (key.startsWith(':') || value === undefined || omitted.has(key)) continue
    result[key] = value
  }
  return result
}

async function attestLocalGateway(
  local: URL,
  config: NodeServiceBridgeConfig,
  headers: Record<string, string>,
  gateway: Socket,
  signal: AbortSignal,
  observeError: () => Error | undefined,
): Promise<void> {
  const check = async () => {
    signal.throwIfAborted()
    const response = await fetch(new URL(NODE_SERVICE_IDENTITY_PATH, local), {
      headers: { ...headers, [NODE_SERVICE_LOCAL_PORT_HEADER]: String(gateway.localPort) }, signal, redirect: 'manual',
    })
    if (!response.ok) { await response.body?.cancel(); throw new NodeServiceError(503, 'node-service/unavailable') }
    const identity = nodeServiceIdentitySchema.safeParse(await readResponseJson(response, 4096))
    if (!identity.success || identity.data.nodeId !== config.lease.nodeId || identity.data.organizationId !== config.lease.organizationId
      || config.release !== null && identity.data.release !== config.release) {
      throw new NodeServiceError(409, 'node-service/mismatch')
    }
    if (gateway.destroyed) throw observeError() ?? new NodeServiceError(503, 'node-service/unavailable')
  }
  if (config.attest === undefined) await check()
  else await config.attest(check)
}

async function waitForWebSocketOpen(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return
  if (socket.readyState !== WebSocket.CONNECTING) throw new NodeChannelError(503, 'node-channel/disconnected')
  await new Promise<void>((resolve, reject) => {
    const fail = (error: Error) => { cleanup(); reject(error) }
    const ended = () => { cleanup(); reject(new NodeChannelError(503, 'node-channel/disconnected')) }
    const opened = () => { cleanup(); resolve() }
    const cleanup = () => { socket.removeListener('error', fail); socket.removeListener('close', ended); socket.removeListener('open', opened) }
    socket.once('error', fail); socket.once('close', ended); socket.once('open', opened)
  })
}

/**
 * Bridge one authenticated center connection to the existing Gateway on this computer.
 * @param config - fixed local origin, enrolled identity and transport settings.
 * @param id - one-use center connection identity.
 * @param signal - owning channel/request cancellation; completion includes both socket closures.
 * @returns after the connection and all stream pipelines settle; it never retries a request.
 */
export async function runNodeServiceBridge(config: NodeServiceBridgeConfig, id: NodeProbeId, signal: AbortSignal): Promise<void> {
  const local = new URL(nodeServiceLocalOrigin(config.localUrl))
  const handshake = AbortSignal.any([signal, AbortSignal.timeout(config.requestTimeoutMs)])
  const gateway = await localSocket(local, handshake)
  let releaseWire: (() => void) | undefined
  const gatewayClosed = gateway.closed ? Promise.resolve() : new Promise<void>(resolve => {
    gateway.once('close', () => { releaseWire?.(); resolve() })
  })
  // Hold an error listener through WebSocket acquisition, before pipeline owns the TCP stream.
  let earlyError: Error | undefined
  const observe = (error: Error) => { earlyError = error }
  gateway.on('error', observe)
  const headers = { authorization: `Bearer ${config.credential}`, [NODE_CONNECTION_HEADER]: config.lease.connectionId, [NODE_EPOCH_HEADER]: config.lease.epoch }
  try {
    await attestLocalGateway(local, config, headers, gateway, handshake, () => earlyError)
  } catch (error) {
    gateway.destroy()
    await gatewayClosed
    gateway.removeListener('error', observe)
    throw error
  }
  const origin = config.dialer.current()
  const url = new URL(`${NODE_SERVICE_STREAM_PATH}${id}`, origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url, NODE_SERVICE_STREAM_PROTOCOL, { headers, followRedirects: false,
    perMessageDeflate: false, maxPayload: NODE_SERVICE_FRAME_BYTES, handshakeTimeout: config.requestTimeoutMs })
  // Failover tracks only attempts that got no HTTP response; a refused upgrade
  // reached a center, so it is a stream failure like before, not a dial change.
  let opened = false, responded = false
  socket.once('open', () => { opened = true })
  socket.once('unexpected-response', () => { responded = true; socket.terminate() })
  const wire = nodeServiceDuplex(socket)
  const observeWire = (error: Error) => { earlyError = error; gateway.destroy() }
  wire.on('error', observeWire)
  const closed = new Promise<void>(resolve => { socket.once('close', () => { resolve() }) })
  const abort = () => { wire.destroy(); gateway.destroy(); socket.terminate() }
  signal.addEventListener('abort', abort, { once: true })
  releaseWire = () => { if (!gateway.readableEnded) wire.destroy() }
  try {
    if (signal.aborted) abort()
    await waitForWebSocketOpen(socket)
    if (earlyError !== undefined) throw earlyError
    await Promise.all([pipeline(gateway, wire), pipeline(wire, gateway)])
  } catch (error) {
    if (!signal.aborted && !opened && !responded) config.dialer.failed(origin, error)
    throw error
  } finally {
    signal.removeEventListener('abort', abort)
    abort()
    await Promise.all([closed, gatewayClosed])
    gateway.removeListener('error', observe)
    wire.removeListener('error', observeWire)
  }
}

/**
 * Bridge one multiplexed HTTP/2 (h2c) center trunk to the existing local Gateway over attested loopback keep-alive sockets.
 * @param config - fixed local origin, enrolled identity and transport settings.
 * @param id - one-use center trunk identity.
 * @param signal - owning channel/trunk cancellation; completion includes closing all local sockets and the WebSocket.
 * @returns after the trunk and all active stream forwards settle; individual streams are never retried.
 */
export async function runNodeServiceH2Bridge(config: NodeServiceBridgeConfig, id: NodeProbeId, signal: AbortSignal): Promise<void> {
  const local = new URL(nodeServiceLocalOrigin(config.localUrl))
  const handshake = AbortSignal.any([signal, AbortSignal.timeout(config.requestTimeoutMs)])
  const headers = { authorization: `Bearer ${config.credential}`, [NODE_CONNECTION_HEADER]: config.lease.connectionId, [NODE_EPOCH_HEADER]: config.lease.epoch }
  const trunkController = new AbortController()
  const trunkSignal = AbortSignal.any([signal, trunkController.signal])
  const localSockets = new Set<Socket>()
  const localSocketClosures = new Set<Promise<void>>()
  const trackLocalSocket = (sock: Socket): void => {
    localSockets.add(sock)
    const done = sock.closed ? Promise.resolve() : new Promise<void>(resolve => { sock.once('close', () => { resolve() }) })
    localSocketClosures.add(done)
    void done.finally(() => { localSockets.delete(sock); localSocketClosures.delete(done) })
  }
  const openAttestedLocalSocket = async (attemptSignal: AbortSignal): Promise<Socket> => {
    const sock = await localSocket(local, attemptSignal)
    trackLocalSocket(sock)
    let socketError: Error | undefined
    const observe = (error: Error) => { socketError = error }
    sock.on('error', observe)
    sock.once('close', () => { sock.removeListener('error', observe) })
    try {
      attemptSignal.throwIfAborted()
      await attestLocalGateway(local, config, headers, sock, attemptSignal, () => socketError)
      return sock
    } catch (error) {
      sock.destroy()
      throw error
    }
  }
  let initialGateway: Socket | undefined
  try {
    initialGateway = await openAttestedLocalSocket(handshake)
  } catch (error) {
    await Promise.allSettled([...localSocketClosures])
    throw error
  }
  const socketOpenings = new Set<Promise<void>>()
  const localAgent = new Agent({ keepAlive: true, maxSockets: NODE_SERVICE_H2_MAX_CONCURRENT_STREAMS })
  localAgent.createConnection = ((_options: unknown, callback?: (error: Error | null, socket?: Socket) => void) => {
    const done = callback
    if (done === undefined) throw new Error('Expected async createConnection callback')
    const existing = initialGateway
    initialGateway = undefined
    if (existing !== undefined && !existing.destroyed) {
      queueMicrotask(() => {
        if (trunkSignal.aborted || existing.destroyed) done(new NodeServiceError(503, 'node-service/unavailable'))
        else { existing.resume(); done(null, existing) }
      })
      return undefined as unknown as Socket
    }
    const attemptSignal = AbortSignal.any([trunkSignal, AbortSignal.timeout(config.requestTimeoutMs)])
    const opening = openAttestedLocalSocket(attemptSignal).then(
      sock => {
        if (trunkSignal.aborted || sock.destroyed) {
          sock.destroy()
          done(new NodeServiceError(409, 'node-service/cancelled'))
          return
        }
        sock.resume()
        done(null, sock)
      },
      (error: unknown) => { done(error instanceof Error ? error : new NodeServiceError(503, 'node-service/unavailable', error)) },
    )
    socketOpenings.add(opening)
    void opening.then(() => { socketOpenings.delete(opening) }, () => { socketOpenings.delete(opening) })
    return undefined as unknown as Socket
  }) as Agent['createConnection']

  const origin = config.dialer.current()
  const url = new URL(`${NODE_SERVICE_STREAM_PATH}${id}`, origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url, NODE_SERVICE_H2_STREAM_PROTOCOL, { headers, followRedirects: false,
    perMessageDeflate: false, maxPayload: NODE_SERVICE_FRAME_BYTES, handshakeTimeout: config.requestTimeoutMs })
  let opened = false, responded = false
  socket.once('open', () => {
    opened = true
    const rawSocket = (socket as unknown as { _socket?: Socket })._socket
    rawSocket?.setNoDelay?.(true)
  })
  socket.once('unexpected-response', () => { responded = true; socket.terminate() })
  const wire = nodeServiceDuplex(socket)
  let earlyError: Error | undefined
  const observeWire = (error: Error) => { earlyError = error }
  wire.on('error', observeWire)
  const wsClosed = new Promise<void>(resolve => { socket.once('close', () => { resolve() }) })
  const wireClosed = new Promise<void>(resolve => { wire.once('close', () => { resolve() }) })
  const h2Server = http2.createServer({
    settings: {
      maxConcurrentStreams: NODE_SERVICE_H2_MAX_CONCURRENT_STREAMS,
      initialWindowSize: NODE_SERVICE_H2_INITIAL_WINDOW_BYTES,
    },
  })
  const sessions = new Set<http2.ServerHttp2Session>()
  const activeStreams = new Set<ServerHttp2Stream>()
  h2Server.on('error', () => { /* Individual session errors are observed on each session below. */ })
  h2Server.on('sessionError', () => { /* Session close tears down the trunk cleanly. */ })
  h2Server.on('session', session => {
    sessions.add(session)
    session.on('error', () => { session.destroy() })
    session.once('close', () => { sessions.delete(session) })
  })
  h2Server.on('stream', (h2Stream, incomingHeaders) => {
    activeStreams.add(h2Stream)
    const method = typeof incomingHeaders[':method'] === 'string' ? incomingHeaders[':method'] : 'GET'
    const path = typeof incomingHeaders[':path'] === 'string' ? incomingHeaders[':path'] : '/'
    const localReq = httpRequest({
      hostname: local.hostname === '[::1]' ? '::1' : local.hostname,
      port: Number(local.port || '80'),
      method,
      path,
      headers: toLocalHttp1Headers(incomingHeaders),
      agent: localAgent,
    })
    let responseDone = false
    let localResponse: import('node:http').IncomingMessage | undefined
    const resetH2Stream = () => {
      if (responseDone || h2Stream.destroyed) return
      localResponse?.unpipe(h2Stream)
      h2Stream.destroy(new NodeServiceError(503, 'node-service/unavailable'))
    }
    h2Stream.on('error', () => {
      if (!responseDone) { localReq.destroy(); localResponse?.destroy() }
    })
    h2Stream.once('close', () => {
      activeStreams.delete(h2Stream)
      if (!responseDone) { localReq.destroy(); localResponse?.destroy() }
    })
    localReq.on('error', () => {
      h2Stream.unpipe(localReq)
      if (localResponse === undefined) resetH2Stream()
    })
    localReq.once('response', localRes => {
      localResponse = localRes
      if (h2Stream.closed || h2Stream.destroyed) { localRes.destroy(); return }
      const status = localRes.statusCode ?? 502
      const outHeaders = toHttp2ResponseHeaders(status, localRes.headers)
      const bodyless = method === 'HEAD' || status === 204 || status === 304
      try {
        h2Stream.respond(outHeaders, bodyless ? { endStream: true } : undefined)
      } catch {
        localRes.destroy()
        resetH2Stream()
        return
      }
      if (bodyless) {
        responseDone = true
        localRes.resume()
        return
      }
      localRes.on('error', () => { resetH2Stream() })
      localRes.once('aborted', () => { if (!responseDone) resetH2Stream() })
      localRes.once('end', () => { responseDone = true })
      localRes.once('close', () => { if (!responseDone && !localRes.complete) resetH2Stream() })
      localRes.pipe(h2Stream)
    })
    if (h2Stream.endAfterHeaders) {
      localReq.end()
    } else {
      h2Stream.pipe(localReq)
    }
  })

  const abort = () => {
    trunkController.abort()
    for (const stream of activeStreams) {
      if (!stream.destroyed) stream.destroy()
    }
    for (const session of sessions) {
      if (!session.destroyed) session.destroy()
    }
    wire.destroy()
    localAgent.destroy()
    for (const sock of localSockets) sock.destroy()
    socket.terminate()
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted) abort()
    await waitForWebSocketOpen(socket)
    if (earlyError !== undefined) throw earlyError
    if (trunkSignal.aborted || wire.destroyed || socket.readyState !== WebSocket.OPEN) return
    const h2Wire = nodeServiceH2Duplex(wire)
    h2Server.emit('connection', h2Wire)
    await Promise.race([wireClosed, wsClosed])
  } catch (error) {
    if (!signal.aborted && !opened && !responded) config.dialer.failed(origin, error)
    throw error
  } finally {
    signal.removeEventListener('abort', abort)
    abort()
    h2Server.close()
    await Promise.allSettled(socketOpenings)
    await Promise.allSettled([wireClosed, wsClosed, ...localSocketClosures])
    wire.removeListener('error', observeWire)
  }
}
