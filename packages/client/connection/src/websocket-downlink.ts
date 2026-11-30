/** Host-side WebSocket carrier for the two server-to-browser event streams. */

import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import WebSocket, { WebSocketServer } from 'ws'
import type {
  ApiProxy, HostFrame, MuxFrame, RpcRequest,
} from '@deepseek-ai/dsh-host-apiproxy/api'
import { RpcId, serverRequestJson } from '@deepseek-ai/dsh-host-apiproxy/api'
import { createWebSocketHeartbeat, type WebSocketHeartbeat } from './ws-upgrade.ts'

type Frame = MuxFrame | HostFrame

function send(socket: WebSocket, frame: RpcRequest<Frame>): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      reject(new Error('websocket downlink closed before frame delivery'))
      return
    }
    // The stream queue already serialized this frame object for its byte budget.
    socket.send(serverRequestJson(frame), (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

function failureFrame(error: unknown): RpcRequest<Frame> {
  return {
    rpcId: RpcId(randomUUID()),
    payload: {
      type: 'stream/error',
      error: { code: 'internal', message: String(error), details: {} },
    },
  }
}

/** Default compression settings for negotiated WebSocket downlinks. */
export const DEFAULT_DOWNLINK_COMPRESSION = { thresholdBytes: 1024, level: 3 }
/** Hard cap on unexpected client messages before the downlink closes with 1008. */
const DOWNLINK_MAX_CLIENT_PAYLOAD_BYTES = 1024

/**
 * Owns WebSocket negotiation and frame pumping for the connection plugin's
 * two downlinks. Client messages are a protocol violation: upstream traffic
 * remains on HTTP.
 */
export class WebSocketDownlinks {
  private readonly server: WebSocketServer
  private readonly heartbeat: WebSocketHeartbeat
  private readonly pumps = new Set<Promise<void>>()
  private closing = false

  /**
   * @param api - host API supplying the typed event streams.
   * @param heartbeatIntervalMs - interval between protocol Ping frames.
   * @param compression - Negotiated compression threshold and zlib level, or false to disable.
   */
  constructor(
    private readonly api: ApiProxy,
    heartbeatIntervalMs = 30_000,
    compression: false | typeof DEFAULT_DOWNLINK_COMPRESSION = DEFAULT_DOWNLINK_COMPRESSION,
  ) {
    this.server = new WebSocketServer({
      noServer: true,
      maxPayload: DOWNLINK_MAX_CLIENT_PAYLOAD_BYTES,
      perMessageDeflate: compression === false ? false : {
        threshold: compression.thresholdBytes, zlibDeflateOptions: { level: compression.level },
        serverNoContextTakeover: true, clientNoContextTakeover: true,
      },
    })
    this.heartbeat = createWebSocketHeartbeat(this.server, heartbeatIntervalMs)
  }

  /**
   * Upgrade one socket and pump the mux stream until either side closes.
   * @param req - HTTP upgrade request.
   * @param socket - Raw socket transferred by the HTTP server.
   * @param head - Bytes already read after the upgrade headers.
   */
  handleMux(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.upgrade(req, socket, head, signal => this.api.events.mux({
      rpcId: RpcId(randomUUID()),
      payload: {},
    }, signal))
  }

  /**
   * Upgrade one socket and pump the host stream until either side closes.
   * @param req - HTTP upgrade request.
   * @param socket - Raw socket transferred by the HTTP server.
   * @param head - Bytes already read after the upgrade headers.
   */
  handleHost(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.upgrade(req, socket, head, signal => this.api.events.host({
      rpcId: RpcId(randomUUID()),
      payload: {},
    }, signal))
  }

  /**
   * Terminate owned sockets and await the no-server acceptor plus frame pumps.
   * @returns A promise resolving after every socket and source iterator stops.
   */
  async close(): Promise<void> {
    this.closing = true
    this.heartbeat.stop()
    for (const socket of this.server.clients) socket.terminate()
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        if (error === undefined) resolve()
        else reject(error)
      })
    })
    await Promise.all(this.pumps)
  }

  private upgrade<F extends Frame>(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    open: (signal: AbortSignal) => AsyncIterable<RpcRequest<F>>,
  ): void {
    if (this.closing) {
      rejectWebSocketUpgrade(socket)
      return
    }
    this.server.handleUpgrade(req, socket, head, (websocket) => {
      if (this.closing) {
        websocket.terminate()
        return
      }
      this.heartbeat.track(websocket)
      const abort = new AbortController()
      websocket.once('close', () => { abort.abort() })
      websocket.once('error', () => { abort.abort() })
      websocket.once('message', () => {
        websocket.close(1008, 'downlink only')
      })
      const pump = this.pump(websocket, open(abort.signal), abort)
      this.pumps.add(pump)
      void pump.then(() => { this.pumps.delete(pump) })
    })
  }

  private async pump<F extends Frame>(
    socket: WebSocket,
    frames: AsyncIterable<RpcRequest<F>>,
    abort: AbortController,
  ): Promise<void> {
    try {
      for await (const frame of frames) await send(socket, frame)
    } catch (error) {
      if (!abort.signal.aborted) {
        try {
          await send(socket, failureFrame(error))
        } catch {
          // Socket loss won the race; no downstream remains to receive the failure frame.
        }
      }
    } finally {
      abort.abort()
      if (socket.readyState === WebSocket.OPEN) socket.close()
    }
  }
}

/**
 * Reject an untrusted upgrade before protocol negotiation.
 * @param socket - Raw HTTP socket that remains owned by the caller.
 */
export function rejectWebSocketUpgrade(socket: Duplex): void {
  socket.end([
    'HTTP/1.1 403 Forbidden',
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Length: 9',
    '',
    'forbidden',
  ].join('\r\n'))
}
