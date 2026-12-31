/** Durable, organization-scoped access revocation delivery between Gateways. @module */

import type { Pool, PoolClient } from 'pg'
import { errorCodeForDiagnostics, type Queryable } from './postgres/database.ts'
import type { PostgresRuntimeContext } from './postgres/runtime-context.ts'
import type { RuntimeId, RuntimeNodeId } from './runtime-catalog.ts'

/** Traffic affected by an access change; an empty subject invalidates the organization. */
export interface AccessInvalidationSubject {
  /** Omitted for organization-wide changes; present changes affect only this computer. */
  nodeId?: RuntimeNodeId
  userId?: number
  projectId?: number
  /** Directory projections or runtime ownership changed and require a fresh process. */
  restartRuntime?: boolean
  /** Document catalog metadata changed; cancel active document transfers without disrupting unrelated sessions or the mutating request. */
  documentCatalog?: boolean
  /** One exact time-bounded session share grant was revoked or narrowed; cancel only connections bound to that share. */
  shareId?: string
  /** Organization session-sharing policy tightened; cancel active shared-session connections so policy is re-evaluated immediately. */
  sharePolicy?: boolean
  /** One managed browser profile's status, policy, fingerprint, or grant changed; cancel only active streams bound to that profile. */
  browserProfileId?: string
}

/** A running standard project's durable decision ledger, at its exact allocation. */
export interface ProjectQuestionAddress {
  organizationId: string
  projectId: number
  runtimeId: RuntimeId
}
/** The authenticated writer generation negotiated on a live execution watch. */
export type ProjectQuestionWatch = ProjectQuestionAddress & { generation: number }

const verificationChannel = 'harness_verification_changed'
const questionChannel = 'harness_project_questions'
function questionKey(address: ProjectQuestionAddress): string {
  return JSON.stringify([address.organizationId, address.projectId, address.runtimeId])
}

/** Deliver a payload-free hint after an account command has committed; a missed hint is reconciled by the running Host.
 * @param db - governance database shared by the account endpoint and owning Gateway.
 * @param address - authorized standard project and allocation.
 */
export async function notifyProjectQuestions(db: Queryable, address: ProjectQuestionAddress): Promise<void> {
  try {
    await db.query(`SELECT pg_notify($1,$2::text || '@' || i.generation::text) FROM harness.instances i JOIN harness.projects p
      ON p.organization_id=i.organization_id AND p.id=i.project_id AND p.kind='standard' AND p.status='active'
      WHERE i.organization_id=$3 AND p.public_id=$4 AND i.runtime_id=$5 AND i.desired_state='running'
        AND i.observed_state IN ('starting','ready') AND i.provisioning_state='ready' AND i.runtime_token_hash IS NOT NULL
        AND harness.runtime_node_execution_allowed(i.organization_id,i.assigned_node_id,i.node_connection_id,i.node_connection_epoch)`,
      [questionChannel, questionKey(address), address.organizationId, address.projectId, address.runtimeId])
  } catch (error) {
    console.warn(`[gateway] project question notification unavailable (${errorCodeForDiagnostics(error)})`)
  }
}

/** Admission catches up with durable changes; subscribers also receive live revocations. */
export interface GatewayAccessMonitor {
  /** Initial/reconnect catch-up and disconnect cleanup have settled; fresh admission still calls synchronize. */
  readonly available: boolean
  /**
   * Apply committed access changes before forwarding or assigning work.
   * @param purpose - ordinary serving when omitted. Exact administrator stop requests can catch up on a draining node.
   * @returns after the latest observed invalidations have settled for the requested purpose.
   */
  synchronize(purpose?: 'runtime-stop'): Promise<void>
  /**
   * Apply a revision supplied by this request's fresh governance query without rereading an already applied revision.
   * Omitted by adapters that cannot prove revision identity; those adapters cannot admit the optimized asset path.
   * @param revision - authorization revision read with the current request's account and Runtime checks.
   * @returns true only while the connected monitor has applied exactly that revision; a newer revision requires a new admission.
   */
  synchronizeTo?(revision: bigint): Promise<boolean>
  /**
   * Compare the connected monitor's applied revision without querying the database.
   * @param revision - revision approved by the current primary.
   * @returns whether the local monitor still admits that exact revision.
   */
  matchesRevision?(revision: bigint): boolean
  /**
   * Read the connected monitor's current applied revision without querying the database.
   * @returns applied organization revision while LISTEN is live and caught up, otherwise undefined.
   */
  currentRevision?(): bigint | undefined
  /**
   * Ensure the local monitor has applied at least `revision`, skipping a database query when already caught up.
   * @param revision - revision already observed by the forwarding primary.
   * @returns true while the connected monitor has applied at least `revision`.
   */
  ensureAtLeast?(revision: bigint): Promise<boolean>
  /** @param address - authenticated project allocation. @param listener - write an ephemeral hint to its existing watch.
   * @returns disposer for this live subscription.
   */
  subscribeProjectQuestions?(address: ProjectQuestionWatch, listener: () => void): () => void
  /**
   * Subscribe only while verification is enabled on this node. Listener loss revokes every live watch.
   * @param listener - withdraw outstanding verification grants on this node.
   * @returns unsubscription or undefined when disabled.
   */
  subscribeVerification?(listener: () => void): (() => void) | undefined
  /** Register cancellation/projection work, awaited before its revision is acknowledged. */
  subscribe(listener: (subject: AccessInvalidationSubject) => void | Promise<void>): () => void
}

/** This node is draining, so ordinary Runtime admission is unavailable. */
export class AccessNodeDrainingError extends Error {
  readonly status = 503
  readonly code = 'access-node-draining'

  constructor() {
    super('This computer is draining for maintenance.')
    this.name = 'AccessNodeDrainingError'
  }
}

interface AccessRevisionRow {
  access_revision: string
  access_applied_revision: string
  node_status: 'active' | 'draining'
}

/**
 * Bind local process, file and execution consumers to their computer while retaining global revocations.
 * @param monitor - organization-owned monitor; cross-computer forwarding keeps this original monitor.
 * @param nodeId - computer whose local consumers receive qualification changes.
 * @returns a subscriber adapter; synchronization and lifecycle remain owned by the original monitor.
 */
export function scopeAccessMonitor(monitor: GatewayAccessMonitor, nodeId: RuntimeNodeId): GatewayAccessMonitor {
  return {
    get available() { return monitor.available },
    synchronize: purpose => monitor.synchronize(purpose),
    ...(monitor.synchronizeTo === undefined ? {} : { synchronizeTo: (revision: bigint) => monitor.synchronizeTo!(revision) }),
    ...(monitor.matchesRevision === undefined ? {} : { matchesRevision: (revision: bigint) => monitor.matchesRevision!(revision) }),
    ...(monitor.currentRevision === undefined ? {} : { currentRevision: () => monitor.currentRevision!() }),
    ...(monitor.ensureAtLeast === undefined ? {} : { ensureAtLeast: (revision: bigint) => monitor.ensureAtLeast!(revision) }),
    ...(monitor.subscribeVerification && { subscribeVerification: monitor.subscribeVerification.bind(monitor) }),
    ...(monitor.subscribeProjectQuestions && { subscribeProjectQuestions: monitor.subscribeProjectQuestions.bind(monitor) }),
    subscribe: listener => monitor.subscribe(subject => subject.nodeId === undefined || subject.nodeId === nodeId ? listener(subject) : undefined),
  }
}

function subjects(value: unknown): AccessInvalidationSubject[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error('invalid access invalidation subjects')
  return value.map((item: unknown) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new Error('invalid access invalidation subject')
    const row = item as Record<string, unknown>
    for (const [key, entry] of Object.entries(row)) {
      if (key === 'nodeId' && typeof entry === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(entry)) continue
      if (key === 'restartRuntime' && typeof entry === 'boolean') continue
      if (key === 'documentCatalog' && typeof entry === 'boolean') continue
      if (key === 'shareId' && typeof entry === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(entry)) continue
      if (key === 'sharePolicy' && typeof entry === 'boolean') continue
      if (key === 'browserProfileId' && typeof entry === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(entry)) continue
      if ((key === 'userId' || key === 'projectId') && typeof entry === 'number' && Number.isSafeInteger(entry) && entry > 0) continue
      throw new Error('invalid access invalidation subject field')
    }
    if (row.restartRuntime === true && row.userId === undefined && row.projectId === undefined) {
      throw new Error('runtime invalidation requires an owner')
    }
    if (row.documentCatalog === true && row.userId === undefined && row.projectId === undefined) {
      throw new Error('document catalog invalidation requires an owner')
    }
    return row as AccessInvalidationSubject
  })
}

/** LISTEN wakes an ordered outbox reader; disconnects cancel admitted traffic immediately. */
export class PostgresAccessMonitor implements GatewayAccessMonitor {
  private readonly listeners = new Set<(subject: AccessInvalidationSubject) => void | Promise<void>>()
  private readonly verificationListeners = new Set<() => void>()
  private readonly questionListeners = new Map<string, Set<() => void>>()
  private client: PoolClient | undefined
  private cursor: bigint | undefined
  private flight: { observed: Promise<void>; applied: Promise<void> } | undefined
  private pendingApplication = false
  private applying: { through: bigint; fenced: boolean } | undefined
  private followUpRead: Promise<boolean> | undefined
  private wakePending = false
  private waking: Promise<void> | undefined
  private cancellations: Promise<void> = Promise.resolve()
  private cancelling = false
  private readonly timer: NodeJS.Timeout
  private closed = false
  private unavailable = false
  private caughtUp = false
  private pendingCancel = false
  private cancelRequested = false
  private lastDrainAt = 0
  private readonly healthyPollMs: number
  private nodeStatus: AccessRevisionRow['node_status'] | undefined

  /**
   * Construct the monitor; call synchronize before accepting traffic.
   * @param context - database and organization owned by this Gateway
   * @param pollMs - fallback interval for reconnect attempts and unhealthy catch-up
   * @param listenerPool - reserved listener and outbox connection pool. Omission uses the injected context pool.
   * @param verification - subscribe to dedicated machine revocations on this node.
   * @param healthyPollMs - reconciliation interval while LISTEN is live and caught up; defaults to pollMs.
   */
  constructor(private readonly context: PostgresRuntimeContext, pollMs: number,
    private readonly listenerPool: Pool = context.pool, healthyPollMs = pollMs, private readonly verification = false) {
    if (!Number.isSafeInteger(pollMs) || pollMs < 1 || pollMs > 2_147_483_647) throw new Error('invalid access invalidation poll interval')
    if (!Number.isSafeInteger(healthyPollMs) || healthyPollMs < pollMs || healthyPollMs > 2_147_483_647) {
      throw new Error('invalid access invalidation healthy poll interval')
    }
    this.healthyPollMs = healthyPollMs
    this.timer = setInterval(() => {
      if (this.available && performance.now() - this.lastDrainAt < this.healthyPollMs) return
      this.wake()
    }, pollMs)
    this.timer.unref()
  }

  get available(): boolean {
    return this.nodeStatus === 'active' && this.caughtUp && this.client !== undefined && !this.closed && !this.cancelling && !this.unavailable
  }

  subscribeVerification(listener: () => void): (() => void) | undefined {
    if (!this.verification) return
    this.verificationListeners.add(listener)
    return () => { this.verificationListeners.delete(listener) }
  }

  /** @param address - authenticated project allocation. @param listener - live stream hint writer. @returns its disposer. */
  subscribeProjectQuestions(address: ProjectQuestionWatch, listener: () => void): () => void {
    const key = questionKey(address) + '@' + String(address.generation)
    const listeners = this.questionListeners.get(key) ?? new Set<() => void>()
    this.questionListeners.set(key, listeners)
    listeners.add(listener)
    return () => {
      if (listeners.delete(listener) && listeners.size === 0) this.questionListeners.delete(key)
    }
  }

  /**
   * Add an owner of admitted traffic or runtime projections.
   * @param listener - idempotent work performed before advancing the local cursor
   * @returns disposer for the subscription
   */
  subscribe(listener: (subject: AccessInvalidationSubject) => void | Promise<void>): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Observe a database snapshot taken after this call, including missed notifications.
   * @param purpose - an exact administrator Runtime stop can synchronize while draining. Ordinary requests require serving status.
   * @returns completion after all observed invalidations have been applied
   */
  async synchronize(purpose?: 'runtime-stop'): Promise<void> {
    await this.applyFresh()
    if (purpose === undefined && this.nodeStatus === 'draining') throw new AccessNodeDrainingError()
  }

  private applyFresh(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('access monitor is closed'))
    const pending = this.flight?.applied
    // Calls arriving during a read share the next read, whose snapshot cannot
    // precede their admission. Continued traffic cannot postpone earlier callers.
    return pending === undefined ? this.readFresh().applied : pending.then(() => this.readFresh().applied)
  }

  /**
   * Verify that the listener can observe committed changes and dispatch cancellation.
   * @returns after observation or fencing of newer traffic, independently of Runtime and projection cleanup.
   */
  async checkControlReadiness(): Promise<void> {
    if (this.closed) throw new Error('access monitor is closed')
    const followUp = this.checkPendingApplication()
    if (followUp === undefined) await this.readFresh().observed
    else if (!await followUp) throw new Error('access invalidation listener could not observe current revision')
    if (this.client === undefined) throw new Error('access invalidation listener disconnected')
    if (this.nodeStatus === 'draining') throw new AccessNodeDrainingError()
  }

  /**
   * Catch up to a fresh authorization snapshot; a newer local revision invalidates that snapshot.
   * @param revision - revision returned by the request's governance admission.
   * @returns whether the connected monitor and the admission still describe the same revision.
   */
  async synchronizeTo(revision: bigint): Promise<boolean> {
    const applied = this.currentRevision()
    if (applied === undefined || applied < revision) await this.synchronize()
    return this.matchesRevision(revision)
  }

  /**
   * @param revision - primary-approved revision.
   * @returns whether listeners have applied it and the monitor remains available.
   */
  matchesRevision(revision: bigint): boolean { return this.currentRevision() === revision }

  /** @returns current applied organization access revision while LISTEN is live and caught up. */
  currentRevision(): bigint | undefined { return this.available && !this.pendingApplication ? this.cursor : undefined }

  /**
   * Skip a tunnel database query when the connected LISTEN monitor is already at or beyond `revision`.
   * @param revision - revision already synchronized on the forwarding primary.
   * @returns whether the monitor is available and applied through at least `revision`.
   */
  async ensureAtLeast(revision: bigint): Promise<boolean> {
    const applied = this.currentRevision()
    if (applied !== undefined && applied >= revision) return true
    await this.synchronize()
    const current = this.currentRevision()
    return current !== undefined && current >= revision
  }

  private readFresh(): NonNullable<PostgresAccessMonitor['flight']> {
    if (this.closed) throw new Error('access monitor is closed')
    if (this.flight !== undefined) return this.flight
    let observe!: () => void
    let rejectObservation!: (error: unknown) => void
    const observed = new Promise<void>((resolve, reject) => {
      observe = resolve
      rejectObservation = reject
    })
    const applied = this.drain(observe).catch((error: unknown) => {
      this.reportFailure(error)
      this.disconnect()
      rejectObservation(error)
      throw error
    }).finally(() => { this.flight = undefined })
    void observed.catch(() => { /* Admission callers can await only application. */ })
    void applied.catch(() => { /* Readiness callers can await only observation. */ })
    return this.flight = { observed, applied }
  }

  /** Stop reconnect attempts, release the dedicated listener, and await in-flight work. */
  async close(): Promise<void> {
    this.closed = true
    this.questionListeners.clear()
    clearInterval(this.timer)
    this.disconnect()
    await this.flight?.applied.catch(() => { /* shutdown already closed traffic and the database listener */ })
    await this.followUpRead
    await this.waking
    await this.cancellations
  }

  private wake(): void {
    if (this.closed || this.listeners.size === 0) return
    if (this.applying?.fenced !== true) this.checkPendingApplication()
    this.wakePending = true
    this.waking ??= Promise.resolve().then(async () => {
      try {
        while (this.wakePending && !this.closed) {
          this.wakePending = false
          await this.applyFresh().catch(() => {
            // The failed read closed traffic. A later wake can reconnect.
          })
        }
      } finally {
        this.waking = undefined
      }
    })
  }

  private checkPendingApplication(): Promise<boolean> | undefined {
    const application = this.applying, client = this.client
    if (application === undefined || client === undefined) return
    return this.followUpRead ??= Promise.resolve().then(async () => {
      try {
        const revision = await this.readNodeRevision(client)
        if (BigInt(revision.access_revision) < application.through) {
          throw new Error('access invalidation authority changed while applying a revision')
        }
        if (this.applying !== application || application.fenced || BigInt(revision.access_revision) === application.through) return true
        // A later committed revocation must stop admitted traffic even while
        // physical Runtime cleanup for an earlier revision is still waiting.
        application.fenced = true
        this.caughtUp = false
        this.cancelAdmitted()
        return true
      } catch (error) {
        if (!this.closed && this.client === client) {
          this.reportFailure(error)
          this.disconnect()
        }
        return false
      } finally {
        this.followUpRead = undefined
      }
    })
  }

  private reportFailure(error: unknown): void {
    if (this.unavailable || this.closed) return
    this.unavailable = true
    console.error(`[gateway] access invalidation unavailable (${errorCodeForDiagnostics(error)})`)
  }

  private async notify(subjects: readonly AccessInvalidationSubject[]): Promise<void> {
    // Every transport sees cancellation before a slow runtime stop is awaited.
    const listeners = [...this.listeners]
    const settled = await Promise.allSettled(subjects.flatMap(subject =>
      listeners.map(async listener => { await listener(subject) })))
    const errors: unknown[] = settled.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : [])
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'access invalidation did not settle')
  }

  private disconnect(): void {
    this.caughtUp = false
    this.pendingApplication = false
    this.nodeStatus = undefined
    const client = this.client
    this.client = undefined
    if (client !== undefined) client.release(true)
    this.cancelAdmitted()
  }

  private cancelAdmitted(): void {
    this.pendingCancel = true
    if (this.cancelling) {
      this.cancelRequested = true
      return
    }
    this.cancelling = true
    const previous = this.cancellations
    let pending!: Promise<void>
    pending = (async () => {
      await previous.catch(() => { /* retry after prior cancellation failure */ })
      try {
        do {
          this.cancelRequested = false
          await this.notify([{}])
        } while (this.cancelRequested)
        if (this.cancellations === pending) this.pendingCancel = false
      } finally {
        if (this.cancellations === pending) this.cancelling = false
      }
    })()
    this.cancellations = pending
    void pending.catch((error: unknown) => { this.reportFailure(error) })
  }

  private async connection(): Promise<PoolClient> {
    if (this.pendingCancel && !this.cancelling) this.cancelAdmitted()
    await this.cancellations
    if (this.closed) throw new Error('access monitor is closed')
    if (this.client !== undefined) return this.client
    const client = await this.listenerPool.connect()
    if (this.closed) {
      client.release(true)
      throw new Error('access monitor is closed')
    }
    this.client = client
    client.on('error', (error: unknown) => {
      if (this.client === client) {
        this.reportFailure(error)
        this.disconnect()
      }
    })
    client.on('end', () => {
      if (this.client === client) this.disconnect()
    })
    client.on('notification', (notification) => {
      if (notification.channel === 'harness_access_invalidation' && notification.payload === this.context.organizationId) this.wake()
      if (notification.channel === verificationChannel && this.client === client && notification.payload === this.context.nodeId) {
        for (const deliver of [...this.verificationListeners]) {
          try {
            deliver()
          } catch {
            // A failed revocation cannot leave any subscriber with a live grant.
            this.disconnect()
            return
          }
        }
      }
      if (notification.channel === questionChannel && notification.payload && this.client === client && this.available) {
        const subscribers = this.questionListeners.get(notification.payload)
        if (subscribers === undefined) return
        for (const deliver of [...subscribers]) {
          try {
            deliver()
          } catch (error) {
            console.warn(`[gateway] project question subscriber failed (${errorCodeForDiagnostics(error)})`)
          }
        }
      }
    })
    await client.query("SELECT set_config('application_name',$1,false)", [`hgw-access:${this.context.nodeName}`])
    await client.query(`LISTEN harness_access_invalidation; LISTEN ${questionChannel}`)
    if (this.verification) await client.query(`LISTEN ${verificationChannel}`)
    return client
  }

  private async readNodeRevision(client: PoolClient): Promise<AccessRevisionRow> {
    const revision = await client.query<AccessRevisionRow>(
      `SELECT o.access_revision::text,n.access_applied_revision::text,n.status AS node_status FROM harness.organizations o
       JOIN harness.compute_nodes n ON n.organization_id=o.id AND n.id=$2 AND n.status IN ('active','draining')
       WHERE o.id=$1 AND o.status='active'`,
      [this.context.organizationId, this.context.nodeId],
    )
    if (this.closed || this.client !== client) throw new Error('access invalidation listener disconnected')
    const current = revision.rows[0]
    if (current === undefined) throw new Error('access organization is not active')
    const wasServing = this.nodeStatus === 'active'
    this.nodeStatus = current.node_status
    if (wasServing && this.nodeStatus === 'draining') this.cancelAdmitted()
    return current
  }

  private async drain(observe: () => void): Promise<void> {
    const client = await this.connection()
    const organization = await this.readNodeRevision(client)
    const target = BigInt(organization.access_revision)
    // A cold process has no admitted streams and can resume its node's applied
    // runtime projection. Reconnects always retain this process's own cursor.
    const initial = this.cursor ?? BigInt(organization.access_applied_revision)
    if (initial > target) throw new Error('access invalidation revision moved backwards')
    this.pendingApplication = initial < target
    let cursor = initial
    const changes = new Map<string, AccessInvalidationSubject>()
    while (cursor < target) {
      const result = await client.query<{ revision: string; subjects: unknown }>(
        `SELECT payload->>'revision' AS revision,payload->'subjects' AS subjects FROM harness.outbox
         WHERE organization_id=$1 AND topic='access.invalidate'
           AND (payload->>'revision')::bigint>$2 AND (payload->>'revision')::bigint<=$3
         ORDER BY (payload->>'revision')::bigint LIMIT 128`,
        [this.context.organizationId, String(cursor), String(target)],
      )
      if (result.rows.length === 0) throw new Error('access invalidation history has a gap')
      for (const row of result.rows) {
        const next = BigInt(row.revision)
        if (next !== cursor + 1n) throw new Error('access invalidation revision is not contiguous')
        for (const subject of subjects(row.subjects)) {
          const key = `${subject.nodeId ?? '*'}:${subject.userId ?? '*'}:${subject.projectId ?? '*'}:${subject.shareId ?? '*'}:${subject.sharePolicy === true ? '1' : '0'}:${subject.browserProfileId ?? '*'}:${subject.documentCatalog === true ? '1' : '0'}`
          const prior = changes.get(key)
          changes.set(key, { ...subject, ...(prior?.restartRuntime === true ? { restartRuntime: true } : {}) })
        }
        cursor = next
      }
    }
    for (const [key, subject] of changes) {
      if (subject.nodeId === undefined) continue
      const orgWide = changes.get(`*:${subject.userId ?? '*'}:${subject.projectId ?? '*'}:${subject.shareId ?? '*'}:${subject.sharePolicy === true ? '1' : '0'}:${subject.browserProfileId ?? '*'}:${subject.documentCatalog === true ? '1' : '0'}`)
      if (orgWide !== undefined && (orgWide.restartRuntime === true || subject.restartRuntime !== true)) {
        changes.delete(key)
      }
    }
    if (changes.size > 0) {
      this.applying = { through: target, fenced: false }
      try {
        const cleanup = this.notify([...changes.values()])
        observe()
        await cleanup
      } finally {
        this.applying = undefined
      }
    } else observe()
    await this.cancellations
    if (this.closed || this.client !== client) throw new Error('access invalidation listener disconnected')
    if (cursor > initial) {
      const acknowledged = await client.query(
        `UPDATE harness.compute_nodes SET access_applied_revision=GREATEST(access_applied_revision,$3)
         WHERE organization_id=$1 AND id=$2`,
        [this.context.organizationId, this.context.nodeId, String(cursor)],
      )
      if (acknowledged.rowCount !== 1) throw new Error('access invalidation compute node disappeared')
    }
    this.cursor = cursor
    this.pendingApplication = false
    this.lastDrainAt = performance.now()
    this.unavailable = false
    this.caughtUp = true
  }
}
