/**
 * Gateway-owned interactive WebSocket broker for Managed Browser Profiles.
 *
 * Issues short-lived one-time tickets bound to an exclusive lease & fencing
 * token, streams real-time Chrome Screencast JPEG frames and tab/handoff state
 * to the right-sidebar browser (or Admin maintenance login viewer), forwards
 * human mouse/keyboard/IME/navigation events, and disconnects instantaneously
 * when the lease or profile authorization is revoked.
 * @module
 */

import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { connect as netConnect } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocketServer, WebSocket } from 'ws'
import { z } from 'zod'
import { NODE_SERVICE_TARGET_HEADER } from './node-service-stream.ts'
import type { ManagedBrowserDaemon } from './browser-profile-daemon.ts'
import {
  BrowserProfileError,
  type BrowserControlOwner,
  type BrowserLeaseHolderKind,
  type BrowserProfileService,
} from './browser-profiles.ts'

const TICKET_TTL_MS = 60_000
const MAX_ACTIVE_STREAMS = 128

/** Lease-bound metadata sealed inside a one-time WebSocket stream ticket. */
export interface BrowserStreamTicketPayload {
  readonly organizationId: string
  readonly profileId: string
  readonly leaseId: string
  readonly fencing: number
  readonly holderKey: string
  readonly holderKind: BrowserLeaseHolderKind
  readonly actorUserId: string
  readonly runtimeId: string | null
  readonly rootSessionId: string | null
  readonly streamMode?: 'screencast' | 'vnc'
  readonly releaseOnFailure?: boolean
}

interface PendingTicket extends BrowserStreamTicketPayload {
  readonly ticket: string
  readonly timeout: NodeJS.Timeout
}

interface ActiveViewer {
  readonly publicId: number
  readonly profileId: string
  readonly leaseId: string
  readonly fencing: number
  readonly holderKey: string
  readonly holderKind: BrowserLeaseHolderKind
  readonly actorUserId: string
  readonly ws: WebSocket
  readonly detach: () => void
}

interface ActiveVncViewer {
  readonly publicId: number
  readonly actorUserId: string
  readonly profileId: string
  readonly leaseId: string
  readonly fencing: number
  readonly holderKey: string
  readonly holderKind: BrowserLeaseHolderKind
  readonly ws: WebSocket
  readonly close: () => void
}

const clientCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('navigate'), url: z.string().min(1).max(2048) }).strict(),
  z.object({ type: z.literal('back') }).strict(),
  z.object({ type: z.literal('forward') }).strict(),
  z.object({ type: z.literal('reload') }).strict(),
  z.object({ type: z.literal('tab.new'), url: z.string().max(2048).optional() }).strict(),
  z.object({ type: z.literal('tab.select'), targetId: z.string().min(1).max(256) }).strict(),
  z.object({ type: z.literal('tab.close'), targetId: z.string().min(1).max(256) }).strict(),
  z.object({
    type: z.literal('mouse'),
    action: z.enum(['mousePressed', 'mouseReleased', 'mouseMoved']),
    x: z.number().min(0).max(4096),
    y: z.number().min(0).max(4096),
    button: z.enum(['left', 'right', 'middle']).optional(),
    clickCount: z.number().int().min(0).max(3).optional(),
    modifiers: z.number().int().min(0).max(15).optional(),
  }).strict(),
  z.object({
    type: z.literal('wheel'),
    x: z.number().min(0).max(4096),
    y: z.number().min(0).max(4096),
    deltaX: z.number().min(-5000).max(5000),
    deltaY: z.number().min(-5000).max(5000),
  }).strict(),
  z.object({
    type: z.literal('key'),
    action: z.enum(['keyDown', 'keyUp', 'rawKeyDown']),
    key: z.string().min(1).max(64),
    code: z.string().max(64).optional(),
    text: z.string().max(64).optional(),
    modifiers: z.number().int().min(0).max(15).optional(),
    windowsVirtualKeyCode: z.number().int().min(0).max(255).optional(),
  }).strict(),
  z.object({ type: z.literal('text'), text: z.string().min(1).max(16_384) }).strict(),
  z.object({ type: z.literal('resize'), width: z.number().int().min(360).max(1920), height: z.number().int().min(320).max(1200) }).strict(),
  z.object({ type: z.literal('ping') }).strict(),
])

/**
 * Coordinates one-time ticket issuance and live Screencast/input WebSocket
 * streams between authenticated web clients and the node's ManagedBrowserDaemon.
 */
export class GatewayBrowserStreamBroker {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 })
  private readonly vncWss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 })
  private readonly tickets = new Map<string, PendingTicket>()
  private readonly viewers = new Map<string, Set<ActiveViewer>>()
  private readonly vncViewers = new Map<string, Set<ActiveVncViewer>>()

  constructor(
    private readonly service: BrowserProfileService,
    private readonly daemon: ManagedBrowserDaemon,
    private readonly onLeaseStateChanged?: (profileId: string) => void,
  ) {
    for (const endpoint of [this.wss, this.vncWss]) {
      endpoint.on('headers', headers => { headers.push(this.targetHeader) })
    }
  }

  private get targetHeader(): string { return `${NODE_SERVICE_TARGET_HEADER}: ${this.service.nodeId}` }

  private deny(socket: Duplex): false {
    socket.end(`HTTP/1.1 403 Forbidden\r\n${this.targetHeader}\r\nConnection: close\r\n\r\n`)
    return false
  }

  private async failedStartup(ticket: PendingTicket): Promise<void> {
    if (!ticket.releaseOnFailure || this.viewers.get(ticket.profileId)?.size || this.vncViewers.get(ticket.profileId)?.size) return
    await this.service.releaseLease(ticket.profileId, {
      holderKey: ticket.holderKey, actorUserId: ticket.actorUserId, expectedId: ticket.leaseId,
      expectedFencing: ticket.fencing, startupFailed: true, reason: 'viewer-startup-failed',
    })
    this.onLeaseStateChanged?.(ticket.profileId)
  }

  /** Recheck each collaborator separately when grants or membership change. */
  async recheckViewers(id: string): Promise<void> {
    const viewers = [...this.viewers.get(id) ?? [], ...this.vncViewers.get(id) ?? []]
    await Promise.all(viewers.map(async viewer => {
      if (await this.service.authorizeViewer(viewer, viewer.publicId).catch(() => false)) return
      if ('detach' in viewer) {
        viewer.detach()
        viewer.ws.close(4003, 'access-revoked')
      } else viewer.close()
    }))
  }

  /** Mint a one-time 60-second WebSocket ticket for a verified exclusive lease holder. */
  reserveTicket(payload: BrowserStreamTicketPayload): { readonly ticket: string; readonly expiresAt: string } {
    if (!this.daemon.ownsLease(payload)) throw new BrowserProfileError(409, 'lease-changed', 'Browser lease changed')
    if (this.tickets.size >= MAX_ACTIVE_STREAMS * 2) {
      throw new BrowserProfileError(503, 'browser-stream-busy', 'Too many pending browser stream tickets')
    }
    const ticket = randomBytes(32).toString('base64url')
    const timeout = setTimeout(() => { this.tickets.delete(ticket) }, TICKET_TTL_MS).unref()
    this.tickets.set(ticket, { ...payload, ticket, timeout })
    return { ticket, expiresAt: new Date(Date.now() + TICKET_TTL_MS).toISOString() }
  }

  /** Accept a WebSocket upgrade for `/api/browser-profiles/ws?ticket=...` (never allows `dshShare`). */
  async acceptUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, ticketId: string, publicId: number): Promise<boolean> {
    const pending = this.tickets.get(ticketId)
    if (pending === undefined || pending.streamMode === 'vnc') {
      return this.deny(socket)
    }
    this.tickets.delete(ticketId)
    clearTimeout(pending.timeout)

    const profile = await this.service.getProfile(pending.profileId)
    const rawFp = await this.service.getRawFingerprintForLaunch(pending.profileId)
    if (!this.daemon.ownsLease(pending) || !await this.service.authorizeViewer(pending, publicId) || profile === null || rawFp === null || profile.status !== 'active'
      || profile.activeLease === null
      || profile.activeLease.id !== pending.leaseId
      || profile.activeLease.fencing !== pending.fencing) {
      return this.deny(socket)
    }

    let attachment: Awaited<ReturnType<ManagedBrowserDaemon['attachInteractiveViewer']>>
    let clientWs: WebSocket | undefined
    const sendJson = (ws: WebSocket | undefined, payload: unknown) => {
      if (ws !== undefined && ws.readyState === WebSocket.OPEN && this.daemon.ownsLease(pending)) {
        ws.send(JSON.stringify(payload))
      }
    }

    try {
      attachment = await this.daemon.attachInteractiveViewer(profile, rawFp, {
        onFrame: (frame) => {
          sendJson(clientWs, { type: 'frame', targetId: frame.targetId, data: frame.data, width: frame.width, height: frame.height })
        },
        onTabs: (tabs) => {
          sendJson(clientWs, { type: 'tabs', tabs })
        },
        onNotice: (notice) => {
          sendJson(clientWs, { type: 'notice', ...notice })
        },
      })
    } catch (error) {
      await this.failedStartup(pending)
      const msg = 'Failed to start managed browser'
      console.warn(`[browser-profiles] interactive viewer attach failed for ${pending.profileId}: ${msg}`)
      const body = JSON.stringify({ error: error instanceof BrowserProfileError ? error.code : 'browser-start-failed', message: msg })
      socket.end(`HTTP/1.1 503 Service Unavailable\r\n${this.targetHeader}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
      return false
    }

    const authorized = await this.service.authorizeViewer(pending, publicId).catch(() => false)
    const control = authorized && this.daemon.viewerControl(pending)
    if (!control) {
      attachment.detach()
      return this.deny(socket)
    }
    if (socket.destroyed) {
      attachment.detach()
      return false
    }
    socket.once('close', attachment.detach)
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      socket.off('close', attachment.detach)
      clientWs = ws
      const viewer: ActiveViewer = {
        publicId,
        profileId: pending.profileId,
        leaseId: pending.leaseId,
        fencing: pending.fencing,
        holderKey: pending.holderKey,
        holderKind: pending.holderKind,
        actorUserId: pending.actorUserId,
        ws,
        detach: attachment.detach,
      }
      let set = this.viewers.get(pending.profileId)
      if (!set) { set = new Set(); this.viewers.set(pending.profileId, set) }
      set.add(viewer)

      sendJson(ws, {
        type: 'state',
        profileId: profile.id,
        displayName: profile.displayName,
        leaseId: pending.leaseId,
        fencing: pending.fencing,
        holderKind: pending.holderKind,
        controlOwner: control.controlOwner,
        handoffReason: control.handoffReason,
        fingerprint: profile.fingerprint,
        policy: profile.policy,
      })
      sendJson(ws, { type: 'tabs', tabs: this.daemon.listTabs(attachment.instance) })
      attachment.replayFrame()

      const cleanup = () => {
        viewer.detach()
        const currentSet = this.viewers.get(viewer.profileId)
        currentSet?.delete(viewer)
        if (currentSet?.size === 0) this.viewers.delete(viewer.profileId)
      }
      ws.once('close', cleanup)
      ws.once('error', cleanup)

      ws.on('message', (raw) => {
        void this.handleClientMessage(viewer, attachment.instance, raw.toString()).catch(() => {
          ws.close(4003, 'browser-command-failed')
        })
      })
    })
    return true
  }

  /** Accept a binary RFB WebSocket upgrade for `/api/browser-profiles/vnc?ticket=...` (L2/L3 zero-CDP engines). */
  async acceptVncUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, ticketId: string, publicId: number): Promise<boolean> {
    const pending = this.tickets.get(ticketId)
    if (pending === undefined || pending.streamMode !== 'vnc') {
      return this.deny(socket)
    }
    this.tickets.delete(ticketId)
    clearTimeout(pending.timeout)

    const profile = await this.service.getProfile(pending.profileId)
    const rawFp = await this.service.getRawFingerprintForLaunch(pending.profileId)
    if (!this.daemon.ownsLease(pending) || !await this.service.authorizeViewer(pending, publicId) || profile === null || rawFp === null || profile.status !== 'active'
      || profile.engineKind === 'chromium_lite'
      || profile.activeLease === null
      || profile.activeLease.id !== pending.leaseId
      || profile.activeLease.fencing !== pending.fencing) {
      return this.deny(socket)
    }

    let vncSession: Awaited<ReturnType<ManagedBrowserDaemon['ensureVncRunning']>>
    try {
      vncSession = await this.daemon.ensureVncRunning(profile, rawFp)
    } catch (error) {
      await this.failedStartup(pending)
      const msg = 'Failed to start VNC browser'
      console.warn(`[browser-profiles] VNC session attach failed for ${pending.profileId}: ${msg}`)
      const body = JSON.stringify({ error: error instanceof BrowserProfileError ? error.code : 'vnc-start-failed', message: msg })
      socket.end(`HTTP/1.1 503 Service Unavailable\r\n${this.targetHeader}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
      return false
    }

    if (!await this.service.authorizeViewer(pending, publicId).catch(() => false) || !this.daemon.ownsLease(pending, 'human')) {
      return this.deny(socket)
    }
    this.vncWss.handleUpgrade(req, socket, head, (ws) => {
      const tcp = netConnect(vncSession.vncPort, vncSession.vncHost)
      let closed = false
      const heartbeatTimer = setInterval(() => {
        void this.service.heartbeatLease(pending.profileId, pending.holderKey, false, pending).then((lease) => {
          if (lease === null || lease.id !== pending.leaseId || lease.fencing !== pending.fencing) {
            closeAll(4003, 'lease-expired')
          }
        }).catch(() => closeAll(4003, 'access-unavailable'))
      }, 20_000).unref()

      const closeAll = (code?: number, reason?: string) => {
        if (closed) return
        closed = true
        clearInterval(heartbeatTimer)
        try { tcp.destroy() } catch {}
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            if (code !== undefined) ws.close(code, reason)
            else ws.close()
          }
        } catch {}
        const currentSet = this.vncViewers.get(pending.profileId)
        currentSet?.delete(viewer)
        if (currentSet?.size === 0) this.vncViewers.delete(pending.profileId)
      }

      const viewer: ActiveVncViewer = {
        publicId, actorUserId: pending.actorUserId,
        profileId: pending.profileId,
        leaseId: pending.leaseId,
        fencing: pending.fencing,
        holderKey: pending.holderKey,
        holderKind: pending.holderKind,
        ws,
        close: () => closeAll(4003, 'authorization-revoked'),
      }
      let set = this.vncViewers.get(pending.profileId)
      if (!set) { set = new Set(); this.vncViewers.set(pending.profileId, set) }
      set.add(viewer)

      tcp.on('data', (chunk: Buffer) => {
        if (!this.daemon.ownsLease(pending, 'human')) return closeAll(4003, 'lease-changed')
        if (ws.readyState === WebSocket.OPEN) ws.send(chunk)
      })
      ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
        if (!this.daemon.ownsLease(pending, 'human')) return closeAll(4003, 'lease-changed')
        if (tcp.destroyed) return
        const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)
        tcp.write(buf)
        // Touch lease activity opportunistically on human RFB input frames (KeyEvent=4, PointerEvent=5).
        if (buf.length > 0 && (buf[0] === 4 || buf[0] === 5)) {
          void this.service.heartbeatLease(pending.profileId, pending.holderKey, true, pending).then(lease => {
            if (!lease) closeAll(4003, 'lease-expired')
          }).catch(() => closeAll(4003, 'access-unavailable'))
        }
      })
      tcp.on('close', () => closeAll())
      tcp.on('error', () => closeAll())
      ws.on('close', () => closeAll())
      ws.on('error', () => closeAll())
    })
    return true
  }

  /** Broadcast updated human ↔ agent control state to all connected viewers of one profile. */
  broadcastControlState(profileId: string, controlOwner: BrowserControlOwner, handoffReason: string | null): void {
    const set = this.viewers.get(profileId)
    if (!set) return
    const payload = JSON.stringify({ type: 'control', controlOwner, handoffReason })
    for (const v of set) {
      if (v.ws.readyState === WebSocket.OPEN && this.daemon.ownsLease(v, controlOwner)) v.ws.send(payload)
    }
  }

  /** Immediately disconnect all active WebSocket viewers and pending tickets for a revoked/reset profile. */
  disconnectProfile(profileId: string, reason = 'authorization-revoked'): void {
    for (const [key, t] of this.tickets) {
      if (t.profileId === profileId) {
        clearTimeout(t.timeout)
        this.tickets.delete(key)
      }
    }
    const set = this.viewers.get(profileId)
    if (set) {
      for (const v of [...set]) {
        try { v.ws.close(4003, reason) } catch {}
        v.detach()
      }
      this.viewers.delete(profileId)
    }
    const vncSet = this.vncViewers.get(profileId)
    if (vncSet) {
      for (const v of [...vncSet]) {
        v.close()
      }
      this.vncViewers.delete(profileId)
    }
  }

  /** Close all tickets and active WebSocket streams on Gateway shutdown. */
  dispose(): void {
    for (const t of this.tickets.values()) clearTimeout(t.timeout)
    this.tickets.clear()
    for (const profileId of new Set([...this.viewers.keys(), ...this.vncViewers.keys()])) {
      this.disconnectProfile(profileId, 'gateway-shutdown')
    }
    this.wss.close()
    this.vncWss.close()
  }

  private async handleClientMessage(
    viewer: ActiveViewer,
    instance: Parameters<ManagedBrowserDaemon['dispatchHumanCommand']>[0],
    raw: string,
  ): Promise<void> {
    let parsedJson: unknown
    try { parsedJson = JSON.parse(raw) } catch { return }
    const parsed = clientCommandSchema.safeParse(parsedJson)
    if (!parsed.success) return
    const cmd = parsed.data
    if (!this.daemon.ownsLease(viewer)) return viewer.ws.close(4003, 'lease-expired')
    const lease = await this.service.heartbeatLease(viewer.profileId, viewer.holderKey, cmd.type !== 'ping', viewer).catch(() => null)
    if (!lease || lease.id !== viewer.leaseId || lease.fencing !== viewer.fencing || !this.daemon.ownsLease(viewer)) {
      viewer.ws.close(4003, 'lease-expired')
      this.onLeaseStateChanged?.(viewer.profileId)
      return
    }
    if (cmd.type === 'ping') {
      if (viewer.ws.readyState === WebSocket.OPEN) viewer.ws.send('{"type":"pong"}')
      return
    }

    if (lease.controlOwner !== 'human' && viewer.holderKind !== 'admin_maintenance') {
      if (viewer.ws.readyState === WebSocket.OPEN) {
        viewer.ws.send(JSON.stringify({ type: 'notice', kind: 'blocked', message: '当前由 Agent 操控，请先点击「接管」后再操作' }))
      }
      return
    }

    await this.daemon.dispatchHumanCommand(instance, cmd, viewer.holderKind === 'admin_maintenance' ? 'admin_maintenance' : 'human').catch(() => {})
  }
}
