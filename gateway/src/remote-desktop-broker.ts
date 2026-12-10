/** Gateway-owned RFB authentication over a one-use loopback connection. @module */

import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { connect, createServer, type Socket } from 'node:net'
import { managedHandshake, pumpRfb } from '@deepseek-ai/dsh-remote-desktop-vnc'
import { RemoteDesktopServiceError } from './remote-desktop-service.ts'

const LOOPBACK = '127.0.0.1'
const TICKET_BYTES = 32
const TICKET_LENGTH = 43
const TICKET_TTL_MS = 60_000
const HANDSHAKE_TIMEOUT_MS = 15_000
const MAX_CONNECTIONS = 1024

/** A VNC target read from node-owned configuration after grant validation. */
export interface ManagedDesktopEndpoint {
  readonly host: string
  readonly port: number
  readonly username?: string
  readonly passwordRef: string
}

type Authorize = (signal: AbortSignal) => Promise<ManagedDesktopEndpoint>
type Level = 'view' | 'control'
interface Lease { readonly authorize: Authorize; readonly level: Level; readonly expiresAt: number; readonly timeout: NodeJS.Timeout }

function transportError(status: number, message: string): RemoteDesktopServiceError {
  return new RemoteDesktopServiceError(status, message)
}

function readTicket(socket: Socket, signal: AbortSignal): Promise<string | undefined> {
  return new Promise((resolve) => {
    const buffer = Buffer.alloc(TICKET_LENGTH)
    let length = 0
    const finish = (ticket?: string): void => {
      socket.pause()
      socket.off('data', data)
      socket.off('close', closed)
      signal.removeEventListener('abort', closed)
      resolve(ticket)
    }
    const closed = () => finish()
    const data = (chunk: Buffer): void => {
      if (length + chunk.length > buffer.length) { finish(); return }
      length += chunk.copy(buffer, length)
      if (length === buffer.length) finish(buffer.toString('ascii'))
    }
    if (signal.aborted || socket.destroyed) { finish(); return }
    socket.once('close', closed)
    signal.addEventListener('abort', closed, { once: true })
    socket.on('data', data)
  })
}

/** Terminates password authentication where the node's credentials are stored. */
export class GatewayDesktopBroker {
  private readonly lifetime = new AbortController()
  private readonly leases = new Map<string, Lease>()
  private readonly connections = new Map<Socket, Promise<void>>()
  private readonly listener = createServer(socket => { this.accept(socket) })
  private listening: Promise<number> | undefined

  /** @param credential - node-private resolver called with an administrator-configured endpoint reference. */
  constructor(private readonly credential: (ref: string, signal: AbortSignal) => Promise<string | undefined>) {}

  /**
   * Issue a short-lived transport ticket after checking the current grant and credential.
   * @param level - level allowed by the Runtime's confirmed attachment.
   * @param authorize - reloads the configured endpoint and current actor grant.
   * @param signal - authenticated Runtime request lifetime.
   * @returns a loopback port and bearer ticket, for the Runtime alone.
   */
  async reserve(level: Level, authorize: Authorize, signal: AbortSignal): Promise<{ port: number; ticket: string }> {
    const lifetime = AbortSignal.any([signal, this.lifetime.signal])
    await this.password(await authorize(lifetime), lifetime)
    lifetime.throwIfAborted()
    const port = await (this.listening ??= this.listen().catch((error: unknown) => {
      this.listening = undefined
      throw error
    }))
    lifetime.throwIfAborted()
    if (this.leases.size >= MAX_CONNECTIONS) throw transportError(503, 'remote-desktop-transport-busy')
    const ticket = randomBytes(TICKET_BYTES).toString('base64url')
    const timeout = setTimeout(() => { this.leases.delete(ticket) }, TICKET_TTL_MS).unref()
    this.leases.set(ticket, { authorize, level, expiresAt: Date.now() + TICKET_TTL_MS, timeout })
    return { port, ticket }
  }

  private async listen(): Promise<number> {
    const ready = once(this.listener, 'listening')
    this.listener.listen(0, LOOPBACK)
    await ready
    const address = this.listener.address()
    if (address === null || typeof address === 'string') throw transportError(503, 'remote-desktop-transport-unavailable')
    return address.port
  }

  private accept(socket: Socket): void {
    if (this.lifetime.signal.aborted || this.connections.size >= MAX_CONNECTIONS) { socket.destroy(); return }
    const operation = this.serve(socket).catch((error: unknown) => {
      if (!this.lifetime.signal.aborted && !socket.destroyed) {
        console.warn('[gateway] remote desktop transport failed:', error instanceof RemoteDesktopServiceError ? error.message : 'connection failed')
      }
    }).finally(() => {
      socket.destroy()
      this.connections.delete(socket)
    })
    this.connections.set(socket, operation)
  }

  private async serve(socket: Socket): Promise<void> {
    const peer = new AbortController()
    const disconnected = () => { peer.abort() }
    socket.once('close', disconnected)
    socket.on('error', disconnected)
    const lifetime = AbortSignal.any([peer.signal, this.lifetime.signal])
    const setup = AbortSignal.any([lifetime, AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS)])
    let upstream: Socket | undefined
    try {
      const ticket = await readTicket(socket, setup)
      if (ticket === undefined || setup.aborted) return
      const lease = this.leases.get(ticket)
      if (lease === undefined) return
      this.leases.delete(ticket)
      clearTimeout(lease.timeout)
      if (lease.expiresAt <= Date.now()) return
      const endpoint = await lease.authorize(setup)
      const password = await this.password(endpoint, setup)
      setup.throwIfAborted()
      upstream = connect(endpoint.port, endpoint.host)
      await once(upstream, 'connect', { signal: setup })
      const handshake = await managedHandshake(socket, upstream, {
        ...(endpoint.username === undefined ? {} : { username: endpoint.username }), password,
      }, HANDSHAKE_TIMEOUT_MS, setup)
      const pump = pumpRfb(socket, upstream, lease.level, handshake)
      await pump.done
    } finally {
      upstream?.destroy()
      socket.off('close', disconnected)
      socket.off('error', disconnected)
    }
  }

  private async password(endpoint: ManagedDesktopEndpoint, signal: AbortSignal): Promise<string> {
    const password = await this.credential(endpoint.passwordRef, signal)
    if (password === undefined || password === '') throw transportError(503, 'remote-desktop-endpoint-credential-unconfigured')
    return password
  }

  /** Stop admission and wait for all sockets and owned operations to close. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    for (const lease of this.leases.values()) clearTimeout(lease.timeout)
    this.leases.clear()
    for (const socket of this.connections.keys()) socket.destroy()
    if (this.listening !== undefined) {
      await Promise.allSettled([this.listening])
      if (this.listener.listening) await new Promise<void>((resolve) => { this.listener.close(() => { resolve() }) })
    }
    await Promise.all(this.connections.values())
  }
}
