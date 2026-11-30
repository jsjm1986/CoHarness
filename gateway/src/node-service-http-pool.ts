/** Bounded HTTP keep-alive and HTTP/2 multiplexed trunk ownership over independent node-service streams. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { Agent } from 'node:http'
import http2, { type ClientHttp2Session } from 'node:http2'
import { performance } from 'node:perf_hooks'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import type { RuntimeNodeId } from './runtime-catalog.ts'
import type { GatewayNodeServices, NodeServiceConfig } from './node-service.ts'
import {
  NODE_SERVICE_H2_INITIAL_WINDOW_BYTES,
  NODE_SERVICE_H2_MAX_CONCURRENT_STREAMS,
  NodeServiceError,
  nodeServiceH2Duplex,
} from './node-service-stream.ts'
import { operationPhase, timeOperation } from './operation-timing.ts'

/**
 * Supply HTTP Agent socket operations using this service stream's own WebSocket transport.
 * @param stream - HTTP byte stream, independent of the node control channel.
 * @param transport - socket admitted for this exact service-stream upgrade.
 * @returns the same stream with real transport reference, timeout and TCP controls.
 */
export function nodeServiceHttpSocket(stream: Duplex, transport: Socket): Duplex {
  // Disable Nagle on the underlying node-service TCP socket so small interactive RPCs flush immediately.
  transport.setNoDelay(true)
  const timeout = (): void => { stream.emit('timeout') }
  transport.on('timeout', timeout)
  stream.once('close', () => { transport.removeListener('timeout', timeout) })
  return Object.defineProperties(stream, {
    timeout: { get: () => transport.timeout },
    ref: { value: () => { transport.ref(); return stream } },
    unref: { value: () => { transport.unref(); return stream } },
    setKeepAlive: { value: (enabled?: boolean, delay?: number) => { transport.setKeepAlive(enabled, delay); return stream } },
    setNoDelay: { value: (enabled?: boolean) => { transport.setNoDelay(enabled); return stream } },
    setTimeout: { value: (milliseconds: number, callback?: () => void) => {
      if (callback !== undefined) {
        if (milliseconds === 0) stream.removeListener('timeout', callback)
        else stream.once('timeout', callback)
      }
      transport.setTimeout(milliseconds)
      return stream
    } },
  })
}

interface Entry {
  nodeId: RuntimeNodeId
  owner: AbortController
  busy: boolean
  interactive: boolean
  upgraded?: boolean
  stream?: Duplex
  agent?: Agent
  idle?: ReturnType<typeof setTimeout>
}

interface Acquisition<T> {
  revision: number
  operation: Promise<T>
}

interface PendingAcquisition {
  nodeId: RuntimeNodeId
  h2: boolean
  interactive: boolean
  grant(): void
  reject(error: NodeServiceError): void
}

/** A request exclusively borrows one HTTP/1 connection; release follows complete response consumption. */
export interface NodeServiceHttpLease {
  agent: Agent
  /** This request borrowed an existing idle transport. */
  reused: boolean
  /** Dedicate this connection to one WebSocket handshake and stream until its owner destroys it. */
  upgrade(): void
  /** Return a completely consumed response connection to its bounded idle owner. */
  release(): void
  /** Close this request's connection after cancellation, refusal or incomplete response. */
  destroy(): void
}

interface H2Trunk {
  nodeId: RuntimeNodeId
  owner: AbortController
  activeStreams: number
  maxStreams: number
  opening: boolean
  borrowed: boolean
  closing: boolean
  ready: Promise<void>
  stream?: Duplex
  session?: ClientHttp2Session
  idle?: ReturnType<typeof setTimeout>
}

/** One concurrent stream slot leased from a multiplexed HTTP/2 (h2c) node-service trunk. */
export interface NodeServiceH2Lease {
  /** Shared HTTP/2 client session; each caller opens its own isolated stream. */
  readonly session: ClientHttp2Session
  /** This request reused an established or coalesced HTTP/2 trunk. */
  readonly reused: boolean
  /** Release this stream slot after the response completes cleanly. */
  release(): void
  /** Release this stream slot after cancellation or stream-local failure without killing healthy sibling streams. */
  destroy(): void
}

/** Identifier-free cumulative counters and live occupancy for pooled node HTTP transports. */
export interface NodeServiceHttpPoolDiagnostics {
  readonly reused: number
  readonly opened: number
  readonly queued: number
  readonly revalidateCalls: number
  readonly revalidateSkipped: number
  readonly idleInvalidationsGlobal: number
  readonly idleInvalidationsNode: number
  readonly closedIdleEntries: number
  readonly active: number
  readonly idle: number
  readonly waiting: number
}

/** Request authorization remains with both Gateways; only byte connections are retained. */
export class NodeServiceHttpPool {
  private readonly entries = new Set<Entry>()
  private readonly openings = new Set<Promise<unknown>>()
  private readonly transports = new Map<Entry, Promise<void>>()
  private readonly h2Trunks = new Set<H2Trunk>()
  private readonly h2Transports = new Map<H2Trunk, Promise<void>>()
  private closed = false
  private closing?: Promise<void>
  private revision = 0
  private readonly waiters = new Set<PendingAcquisition>()
  private readonly waitingByNode = new Map<RuntimeNodeId, number>()
  private metrics = {
    reused: 0, opened: 0, queued: 0, revalidateCalls: 0,
    idleInvalidationsGlobal: 0, idleInvalidationsNode: 0, closedIdleEntries: 0,
  }

  /**
   * @param services - existing global/per-computer connection admission and lease owner.
   * @param config - validated idle retention and waiting request limits.
   */
  constructor(
    private readonly services: Pick<GatewayNodeServices, 'open' | 'revalidate' | 'released' | 'capacity'>
      & Partial<Pick<GatewayNodeServices, 'supportsH2'>>,
    private readonly config: NodeServiceConfig,
  ) {}

  /**
   * Lease one concurrent stream on a multiplexed HTTP/2 (h2c) trunk when both endpoints support HTTP/2.
   * Returns `null` when HTTP/2 trunking is disabled or unsupported by the remote peer.
   * @param nodeId - currently authorized exact computer.
   * @param signal - request cancellation; cancelling one caller aborts only its own wait, not sibling streams.
   * @returns a stream lease on the shared HTTP/2 session, or `null` to fall back to the HTTP/1.1 pool.
   */
  acquireH2(nodeId: RuntimeNodeId, signal: AbortSignal): Promise<NodeServiceH2Lease | null> {
    if (this.config.http2Trunk === false || this.services.supportsH2?.(nodeId) !== true) {
      return Promise.resolve(null)
    }
    return this.trackOpening(this.acquireOrWait(nodeId, signal, false, true, () => this.tryAcquireH2(nodeId, signal)))
  }

  private tryAcquireH2(nodeId: RuntimeNodeId, signal: AbortSignal): Acquisition<NodeServiceH2Lease> | undefined {
    const revision = this.revision
    let reusable: H2Trunk | undefined
    let openingTrunk: H2Trunk | undefined
    for (const trunk of this.h2Trunks) {
      if (trunk.nodeId !== nodeId || trunk.closing) continue
      if (!trunk.opening && (trunk.stream === undefined || trunk.stream.destroyed || trunk.session === undefined
        || trunk.session.closed || trunk.session.destroyed)) {
        this.destroyH2Trunk(trunk)
        continue
      }
      if (trunk.activeStreams >= trunk.maxStreams) continue
      if (!trunk.opening) { reusable = trunk; break }
      if (openingTrunk === undefined) openingTrunk = trunk
    }
    if (reusable !== undefined) {
      return { revision, operation: this.reuseH2Trunk(reusable, signal) }
    }
    if (openingTrunk !== undefined) {
      return { revision, operation: this.joinOpeningH2Trunk(openingTrunk, signal) }
    }
    if (this.services.capacity(nodeId) === 'available') return { revision, operation: this.openH2Trunk(nodeId, signal) }
  }

  private waitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(new NodeServiceError(409, 'node-service/cancelled'))
    return new Promise<T>((resolve, reject) => {
      const abort = () => { reject(new NodeServiceError(409, 'node-service/cancelled')) }
      signal.addEventListener('abort', abort, { once: true })
      void promise.then(
        value => { signal.removeEventListener('abort', abort); resolve(value) },
        (error: unknown) => { signal.removeEventListener('abort', abort); reject(error) },
      )
    })
  }

  private async openH2Trunk(nodeId: RuntimeNodeId, signal: AbortSignal): Promise<NodeServiceH2Lease> {
    const owner = new AbortController()
    let resolveReady!: () => void
    let rejectReady!: (error: unknown) => void
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
    void ready.catch(() => { /* Individual waiters observe rejection on their own branch. */ })
    const trunk: H2Trunk = {
      nodeId,
      owner,
      activeStreams: 1,
      maxStreams: NODE_SERVICE_H2_MAX_CONCURRENT_STREAMS,
      opening: true,
      borrowed: false,
      closing: false,
      ready,
    }
    this.h2Trunks.add(trunk)
    const openWork = (async () => {
      try {
        const stream = await timeOperation('nodeServiceOpen', () => this.services.open(nodeId, trunk.owner.signal, 'h2'))
        trunk.stream = stream
        const streamClosed = stream.closed ? Promise.resolve() : new Promise<void>(resolve => {
          stream.once('close', () => { this.destroyH2Trunk(trunk); resolve() })
        })
        const closed = Promise.all([streamClosed, this.services.released(stream)]).then(() => {})
        this.h2Transports.set(trunk, closed)
        void closed.then(() => { this.h2Transports.delete(trunk); this.changed() })
        if (this.closed || trunk.closing || stream.destroyed) throw new NodeServiceError(503, 'node-service/unavailable')
        const disconnected = () => { this.destroyH2Trunk(trunk) }
        stream.once('error', disconnected)
        stream.once('end', disconnected)
        const h2Stream = nodeServiceH2Duplex(stream)
        const session = http2.connect('http://node.gateway.invalid', {
          createConnection: () => h2Stream,
          settings: {
            maxConcurrentStreams: NODE_SERVICE_H2_MAX_CONCURRENT_STREAMS,
            initialWindowSize: NODE_SERVICE_H2_INITIAL_WINDOW_BYTES,
          },
        })
        trunk.session = session
        session.on('error', () => { this.destroyH2Trunk(trunk) })
        session.on('goaway', () => {
          trunk.closing = true
          if (trunk.activeStreams === 0) this.destroyH2Trunk(trunk)
        })
        session.once('close', () => { this.destroyH2Trunk(trunk) })
        trunk.opening = false
        resolveReady()
      } catch (error) {
        this.destroyH2Trunk(trunk)
        rejectReady(error)
        throw error
      }
    })()
    this.trackOpening(openWork)
    try {
      await this.waitWithAbort(ready, signal)
      return this.borrowH2(trunk, signal)
    } catch (error) {
      this.releaseH2Slot(trunk)
      throw error
    }
  }

  private async joinOpeningH2Trunk(trunk: H2Trunk, signal: AbortSignal): Promise<NodeServiceH2Lease> {
    trunk.activeStreams += 1
    try {
      await this.waitWithAbort(trunk.ready, signal)
      return this.borrowH2(trunk, signal)
    } catch (error) {
      this.releaseH2Slot(trunk)
      throw error
    }
  }

  private async reuseH2Trunk(trunk: H2Trunk, signal: AbortSignal): Promise<NodeServiceH2Lease> {
    clearTimeout(trunk.idle); trunk.idle = undefined
    trunk.activeStreams += 1
    try {
      const stream = trunk.stream
      if (stream === undefined || trunk.session === undefined || trunk.session.closed || trunk.session.destroyed) {
        throw new NodeServiceError(503, 'node-service/unavailable')
      }
      this.metrics.revalidateCalls += 1
      await this.waitWithAbort(timeOperation('nodeLeaseCheck', () => this.services.revalidate(stream)), signal)
      return this.borrowH2(trunk, signal)
    } catch (error) {
      if (!signal.aborted && !trunk.closing) this.destroyH2Trunk(trunk)
      this.releaseH2Slot(trunk)
      throw error
    }
  }

  private borrowH2(trunk: H2Trunk, signal: AbortSignal): NodeServiceH2Lease {
    if (this.closed) throw new NodeServiceError(503, 'node-service/closed')
    if (signal.aborted) throw new NodeServiceError(409, 'node-service/cancelled')
    const session = trunk.session
    if (trunk.closing || trunk.stream?.destroyed || session === undefined || session.closed || session.destroyed) {
      throw new NodeServiceError(503, 'node-service/unavailable')
    }
    const reused = trunk.borrowed
    trunk.borrowed = true
    if (reused) this.metrics.reused += 1
    else this.metrics.opened += 1
    let settled = false
    const release = () => {
      if (settled) return
      settled = true
      this.releaseH2Slot(trunk)
    }
    return { session, reused, release, destroy: release }
  }

  private releaseH2Slot(trunk: H2Trunk): void {
    trunk.activeStreams -= 1
    if (trunk.activeStreams > 0) { this.changed(); return }
    if (trunk.opening) {
      // Every waiter cancelled while the trunk was still dialing.
      this.destroyH2Trunk(trunk)
      return
    }
    if (this.closed || trunk.closing || trunk.stream?.destroyed || trunk.stream?.writableEnded
      || trunk.session === undefined || trunk.session.closed || trunk.session.destroyed) {
      this.destroyH2Trunk(trunk)
      return
    }
    clearTimeout(trunk.idle)
    trunk.idle = setTimeout(() => { this.destroyH2Trunk(trunk) }, this.config.httpIdleTimeoutMs)
    trunk.idle.unref()
    this.changed()
    this.trimIdle(trunk.nodeId)
  }

  private destroyH2Trunk(trunk: H2Trunk): void {
    trunk.closing = true
    this.h2Trunks.delete(trunk)
    clearTimeout(trunk.idle); trunk.idle = undefined
    trunk.owner.abort()
    if (trunk.session !== undefined && !trunk.session.destroyed) {
      if (trunk.activeStreams > 0) trunk.session.destroy(new NodeServiceError(503, 'node-service/unavailable'))
      else trunk.session.destroy()
    }
    trunk.stream?.destroy()
  }

  /**
   * Borrow a matching idle connection or open one without replaying an HTTP request.
   * @param nodeId - currently authorized exact computer.
   * @param signal - request cancellation; it owns only its borrowed or opening connection.
   * @param interactive - reserve a reusable transport for browser entry and prepared conversation requests.
   * @returns an exclusive request lease.
   */
  acquire(nodeId: RuntimeNodeId, signal: AbortSignal, interactive = false): Promise<NodeServiceHttpLease> {
    return this.trackOpening(this.acquireOrWait(nodeId, signal, interactive, false, () => this.tryAcquire(nodeId, signal, interactive)))
  }

  private trackOpening<T>(operation: Promise<T>): Promise<T> {
    this.openings.add(operation)
    void operation.then(() => { this.openings.delete(operation) }, () => { this.openings.delete(operation) })
    return operation
  }

  private async acquireOrWait<T>(nodeId: RuntimeNodeId, signal: AbortSignal, interactive: boolean, h2: boolean,
    tryAcquire: () => Acquisition<T> | undefined): Promise<T> {
    let deadline: number | undefined
    let busyRevision: number | undefined
    for (;;) {
      if (this.closed) throw new NodeServiceError(503, 'node-service/closed')
      if (signal.aborted) throw new NodeServiceError(409, 'node-service/cancelled')
      if (deadline !== undefined && performance.now() >= deadline) throw new NodeServiceError(504, 'node-service/timeout')
      this.dispatch()
      let grant = busyRevision === this.revision ? undefined : tryAcquire()
      if (grant === undefined) {
        deadline ??= performance.now() + this.config.httpQueueTimeoutMs
        grant = await this.waitForGrant(nodeId, signal, interactive, h2, tryAcquire, deadline, busyRevision)
      }
      try { return await grant.operation } catch (error) {
        if (!(error instanceof NodeServiceError) || error.code !== 'node-service/busy') throw error
        busyRevision = grant.revision
      }
    }
  }

  private changed(): void {
    this.revision++
    this.dispatch()
  }

  private dispatch(): void {
    if (this.closed) {
      for (const waiter of this.waiters) waiter.reject(new NodeServiceError(503, 'node-service/closed'))
      return
    }
    for (const waiter of this.waiters) if (waiter.interactive) waiter.grant()
    for (const waiter of this.waiters) if (!waiter.interactive) waiter.grant()
    if (this.waiters.size === 0
      || [...this.transports.keys()].some(entry => !this.entries.has(entry))
      || [...this.h2Transports.keys()].some(trunk => !this.h2Trunks.has(trunk))) return
    for (const waiter of this.waiters) {
      const pressure = this.services.capacity(waiter.nodeId)
      if (pressure === 'node') {
        const idleHttp = waiter.h2 && [...this.entries].find(entry => entry.nodeId === waiter.nodeId && !entry.busy)
        if (idleHttp) { this.destroy(idleHttp); break }
        const idleTrunk = [...this.h2Trunks].find(trunk => trunk.nodeId === waiter.nodeId && !trunk.opening && trunk.activeStreams === 0 && this.h2Transports.has(trunk))
        if (idleTrunk !== undefined) { this.destroyH2Trunk(idleTrunk); break }
        continue
      }
      if (pressure !== 'global') continue
      const idle = [...this.entries].filter(entry => !entry.busy && this.transports.has(entry))
      const evict = idle.find(entry => !entry.interactive) ?? idle[0]
      if (evict !== undefined) { this.destroy(evict); break }
      const idleTrunk = [...this.h2Trunks].find(trunk => !trunk.opening && trunk.activeStreams === 0 && this.h2Transports.has(trunk))
      if (idleTrunk !== undefined) { this.destroyH2Trunk(idleTrunk); break }
    }
  }

  private waitForGrant<T>(nodeId: RuntimeNodeId, signal: AbortSignal, interactive: boolean, h2: boolean,
    tryAcquire: () => Acquisition<T> | undefined, deadline: number, busyRevision?: number): Promise<Acquisition<T>> {
    if (!this.canWait(nodeId, interactive, h2)) return Promise.reject(new NodeServiceError(503, 'node-service/busy'))
    const waitingOnNode = this.waitingByNode.get(nodeId) ?? 0
    if (this.waiters.size >= this.config.httpMaxPendingRequests || waitingOnNode >= this.config.httpMaxPendingPerNode) {
      return Promise.reject(new NodeServiceError(503, 'node-service/busy'))
    }
    const remaining = deadline - performance.now()
    if (remaining <= 0) return Promise.reject(new NodeServiceError(504, 'node-service/timeout'))
    const stopWaiting = operationPhase('nodeQueue')
    return new Promise<Acquisition<T>>((resolve, reject) => {
      const finish = (): void => {
        if (!this.waiters.delete(waiter)) return
        const remainingOnNode = this.waitingByNode.get(nodeId)! - 1
        if (remainingOnNode === 0) this.waitingByNode.delete(nodeId)
        else this.waitingByNode.set(nodeId, remainingOnNode)
        clearTimeout(timer); signal.removeEventListener('abort', cancel)
        stopWaiting()
      }
      const waiter: PendingAcquisition = {
        nodeId, interactive, h2,
        grant: AsyncLocalStorage.bind(() => {
          if (signal.aborted) { cancel(); return }
          if (performance.now() >= deadline) { waiter.reject(new NodeServiceError(504, 'node-service/timeout')); return }
          if (busyRevision === this.revision) return
          const grant = tryAcquire()
          if (grant !== undefined) { finish(); resolve(grant) }
        }),
        reject: error => { finish(); reject(error) },
      }
      const cancel = (): void => { waiter.reject(new NodeServiceError(409, 'node-service/cancelled')) }
      const timer = setTimeout(() => { waiter.reject(new NodeServiceError(504, 'node-service/timeout')) }, remaining)
      timer.unref()
      this.waiters.add(waiter)
      this.metrics.queued += 1
      this.waitingByNode.set(nodeId, waitingOnNode + 1)
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
      else this.dispatch()
    })
  }

  private canWait(nodeId: RuntimeNodeId, interactive: boolean, h2: boolean): boolean {
    const pressure = this.services.capacity(nodeId)
    if ([...this.entries, ...this.transports.keys()].some(entry =>
      (pressure === 'global' || entry.nodeId === nodeId) && (entry.owner.signal.aborted ||
        !entry.upgraded && (h2 || pressure === 'global' || entry.busy && (interactive || !entry.interactive))))) {
      return true
    }
    return [...this.h2Trunks, ...this.h2Transports.keys()].some(trunk =>
      pressure === 'global' || trunk.nodeId === nodeId)
  }

  private tryAcquire(nodeId: RuntimeNodeId, signal: AbortSignal, interactive: boolean): Acquisition<NodeServiceHttpLease> | undefined {
    const revision = this.revision
    let reserved: Entry | undefined, ordinary: Entry | undefined
    for (const entry of this.entries) {
      if (entry.nodeId !== nodeId || entry.upgraded) continue
      if (!entry.busy && (entry.stream?.destroyed || entry.stream?.writableEnded)) { this.destroy(entry); continue }
      if (entry.interactive) { reserved = entry; continue }
      if (!entry.busy && ordinary === undefined) ordinary = entry
    }
    const available = interactive && reserved?.busy === false ? reserved : ordinary
    const reserve = interactive && reserved === undefined && this.config.maxPerNode > 1 && this.config.maxConnections > 1
    if (available !== undefined) {
      if (reserve) available.interactive = true
      return { revision, operation: this.reuse(available, signal) }
    }
    if (this.services.capacity(nodeId) === 'available') return { revision, operation: this.open(nodeId, signal, reserve) }
  }

  private async reuse(entry: Entry, signal: AbortSignal): Promise<NodeServiceHttpLease> {
    clearTimeout(entry.idle); entry.idle = undefined; entry.busy = true
    const cancel = (): void => { this.destroy(entry) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const stream = entry.stream
      if (stream === undefined) throw new NodeServiceError(503, 'node-service/unavailable')
      this.metrics.revalidateCalls += 1
      await timeOperation('nodeLeaseCheck', () => this.services.revalidate(stream))
      if (this.closed || signal.aborted || entry.owner.signal.aborted || stream.destroyed) {
        throw new NodeServiceError(409, 'node-service/cancelled')
      }
      return this.borrow(entry, true)
    } catch (error) { this.destroy(entry); throw error }
    finally { signal.removeEventListener('abort', cancel) }
  }

  private async open(nodeId: RuntimeNodeId, signal: AbortSignal, interactive: boolean): Promise<NodeServiceHttpLease> {
    const entry: Entry = { nodeId, owner: new AbortController(), busy: true, interactive }
    this.entries.add(entry)
    const cancel = (): void => { this.destroy(entry) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const stream = await timeOperation('nodeServiceOpen', () => this.services.open(nodeId, entry.owner.signal))
      entry.stream = stream
      const streamClosed = stream.closed ? Promise.resolve() : new Promise<void>(resolve => {
        stream.once('close', () => { this.destroy(entry); resolve() })
      })
      const closed = Promise.all([streamClosed, this.services.released(stream)]).then(() => {})
      this.transports.set(entry, closed)
      void closed.then(() => { this.transports.delete(entry); this.changed() })
      const agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1,
        timeout: this.config.httpIdleTimeoutMs })
      agent.createConnection = () => stream
      entry.agent = agent
      if (this.closed || signal.aborted || entry.owner.signal.aborted || stream.destroyed) {
        throw new NodeServiceError(409, 'node-service/cancelled')
      }
      return this.borrow(entry, false)
    } catch (error) {
      this.destroy(entry)
      if (entry.stream === undefined) this.dispatch()
      throw error
    }
    finally { signal.removeEventListener('abort', cancel) }
  }

  private borrow(entry: Entry, reused: boolean): NodeServiceHttpLease {
    const agent = entry.agent
    if (agent === undefined) throw new NodeServiceError(503, 'node-service/unavailable')
    if (reused) this.metrics.reused += 1
    else this.metrics.opened += 1
    let released = false
    return {
      agent, reused,
      upgrade: () => {
        if (released) throw new NodeServiceError(409, 'node-service/cancelled')
        entry.upgraded = true
        this.changed()
        // A waiter can outlive all eligible HTTP borrowers if the last one becomes a WebSocket.
        for (const waiter of this.waiters) {
          if (!this.canWait(waiter.nodeId, waiter.interactive, waiter.h2)) waiter.reject(new NodeServiceError(503, 'node-service/busy'))
        }
      },
      destroy: () => {
        if (released) return
        released = true
        this.destroy(entry)
      },
      release: () => {
        if (released) return
        released = true
        entry.busy = false
        if (this.closed || entry.upgraded || entry.stream?.destroyed || entry.stream?.writableEnded) { this.destroy(entry); return }
        entry.idle = setTimeout(() => { this.destroy(entry) }, this.config.httpIdleTimeoutMs)
        entry.idle.unref()
        this.changed()
        this.trimIdle(entry.nodeId)
      },
    }
  }

  private trimIdle(nodeId: RuntimeNodeId): void {
    const idle = [
      ...[...this.entries].filter(entry => !entry.busy).sort((a, b) => Number(a.interactive) - Number(b.interactive)),
      ...[...this.h2Trunks].filter(trunk => !trunk.opening && !trunk.closing && trunk.activeStreams === 0),
    ]
    const evict = (entry: Entry | H2Trunk) => {
      if ('activeStreams' in entry) this.destroyH2Trunk(entry)
      else this.destroy(entry)
    }
    let globalExcess = idle.length - this.config.httpMaxIdleConnections
    const own = idle.filter(entry => entry.nodeId === nodeId)
    const removed = new Set(own.slice(0, Math.max(0, own.length - this.config.httpMaxIdlePerNode)))
    for (const entry of removed) { evict(entry); globalExcess-- }
    for (const entry of idle) {
      if (globalExcess <= 0) break
      if (!removed.has(entry)) { evict(entry); globalExcess-- }
    }
  }

  private destroy(entry: Entry): void {
    this.entries.delete(entry)
    clearTimeout(entry.idle); entry.idle = undefined
    entry.owner.abort()
    entry.stream?.destroy()
    entry.agent?.destroy()
  }

  /**
   * Read cumulative pool counts and live occupancy without retaining node identifiers.
   * @returns Identifier-free transport reuse, opening, queueing and invalidation diagnostics.
   */
  diagnostics(): NodeServiceHttpPoolDiagnostics {
    let active = 0
    let idle = 0
    for (const entry of this.entries) {
      if (entry.upgraded) continue
      if (entry.busy) active += 1
      else idle += 1
    }
    for (const trunk of this.h2Trunks) {
      if (trunk.activeStreams > 0) active += 1
      else idle += 1
    }
    return { ...this.metrics, revalidateSkipped: 0, active, idle, waiting: this.waiters.size }
  }

  /**
   * Drain retained idle transports before the existing node detachment fence.
   * @param nodeId - affected computer, or all computers when omitted.
   * @param invalidateActive - prevent further reuse of active trunks when node authority has changed.
   * @returns after the selected idle transports have actually closed.
   */
  async closeIdle(nodeId?: RuntimeNodeId, invalidateActive = false): Promise<void> {
    if (invalidateActive) {
      for (const trunk of this.h2Trunks) if (nodeId === undefined || trunk.nodeId === nodeId) trunk.closing = true
    }
    if (nodeId === undefined) this.metrics.idleInvalidationsGlobal += 1
    else this.metrics.idleInvalidationsNode += 1
    const entries = [...this.transports].filter(([entry]) => !entry.busy && (nodeId === undefined || entry.nodeId === nodeId))
    const trunks = [...this.h2Transports].filter(([trunk]) => trunk.activeStreams === 0 && (nodeId === undefined || trunk.nodeId === nodeId))
    this.metrics.closedIdleEntries += entries.length + trunks.length
    for (const [entry] of entries) this.destroy(entry)
    for (const [trunk] of trunks) this.destroyH2Trunk(trunk)
    await Promise.all([...entries.map(([, closed]) => closed), ...trunks.map(([, closed]) => closed)])
  }

  /** Stop admission and await opening and established service transports. @returns after all owned transports settle. */
  close(): Promise<void> {
    return this.closing ??= (async () => {
      this.closed = true
      this.changed()
      const entries = [...this.entries]
      for (const entry of entries) this.destroy(entry)
      const trunks = [...this.h2Trunks]
      for (const trunk of trunks) this.destroyH2Trunk(trunk)
      await Promise.allSettled([...this.openings])
      await Promise.all([...this.transports.values(), ...this.h2Transports.values()])
    })()
  }
}
