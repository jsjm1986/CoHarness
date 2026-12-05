/** Node-owned ordered VNC audit storage. @module */

import { constants } from 'node:fs'
import { mkdir, open, type FileHandle } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'

const identity = z.string().min(1).max(256)
const time = z.number().nonnegative()
/** Browser-consumable desktop permission. */
export const vncLevel = z.enum(['view', 'control'])
/** A configured desktop on one node. */
export const vncTarget = z.strictObject({ nodeId: identity, desktop: z.string().max(256).optional() })
/** The lifetime and Session binding of a desktop grant. */
export const vncScope = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('machine') }),
  z.strictObject({ kind: z.literal('session'), sessionId: identity, expiresAt: time }),
])
/** A committed VNC grant row. */
export const vncGrant = z.strictObject({
  id: identity, target: vncTarget, principal: identity, level: vncLevel, scope: vncScope,
  recording: z.boolean(), grantedBy: identity, createdAt: time, revokedAt: time.optional(),
})
const spec = z.strictObject({
  target: vncTarget, level: vncLevel, grants: z.array(vncGrant).max(1024), recording: z.boolean(),
})
const actor = z.strictObject({ principal: identity, admin: z.boolean() })
const consent = z.strictObject({
  kind: z.literal('consent'), principal: identity, target: vncTarget, level: vncLevel,
  grants: z.array(identity).max(1024), at: time,
})
const attach = z.strictObject({ kind: z.literal('attach'), session: identity, spec, principal: identity, at: time })
/** Audit events emitted from an interactive desktop request. */
export const vncHumanAudit = z.discriminatedUnion('kind', [consent, attach])
const vncAuditEvent = z.discriminatedUnion('kind', [
  consent, attach, attach.extend({ kind: z.literal('detach') }),
  z.strictObject({ kind: z.enum(['grant', 'revoke', 'set-level']), grant: vncGrant, actor, at: time }),
  z.strictObject({
    kind: z.literal('level-escalate'), session: identity, principal: identity, at: time, from: vncLevel, to: vncLevel,
  }),
])

const grantInput = vncGrant.omit({ id: true, grantedBy: true, createdAt: true, revokedAt: true })
/** Grant mutations sent by the Runtime's desktop provider. */
export const vncGrantMutation = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('grant'), input: grantInput }),
  z.strictObject({ kind: z.literal('set-level'), id: identity, level: vncLevel }),
  z.strictObject({ kind: z.literal('revoke'), id: identity }),
])
/** Identifier of a VNC attachment that already has an audit record. */
export const vncDetach = z.strictObject({ session: identity })

/** An admitted consent or attachment audit event. */
export type VncHumanAudit = z.infer<typeof vncHumanAudit>
/** A canonical desktop audit row. */
export type VncAuditEvent = z.infer<typeof vncAuditEvent>
/** Authorized audit filters for a user or administrator. */
export type VncAuditFilter = {
  readonly principal?: string
  readonly target?: z.infer<typeof vncTarget>
}

/** Maximum number of records in the Runtime-visible audit window. */
export const VNC_RUNTIME_AUDIT_LIMIT = 1024
const AUDIT_BLOCK_BYTES = 64 * 1024
const AUDIT_RECORD_BYTES = 1024 * 1024
const RECENT_ATTACHMENTS = 1024

const auditOwner = z.strictObject({ organizationId: identity, actorId: identity, runtime: z.string().min(1) })

/** Gateway-assigned organization, actor, and Runtime for one interactive record. */
export type VncAuditOwner = z.infer<typeof auditOwner>

interface AuditReadScope { readonly organizationId?: string; readonly actorId?: string }

type StoredRow = Record<string, unknown>

/** One Gateway owns the canonical file and serializes durable acknowledgements. */
export class RemoteDesktopAuditFile {
  private writes = Promise.resolve()
  private readonly attachments = new Map<string, StoredRow>()
  constructor(private readonly file: string) {}

  /**
   * Make the existing file private before a Systemd Runtime is launched.
   * @param unboundOrganization - configured organization when no ownership marker exists.
   * @returns after validating the historical file's ownership and permissions.
   */
  async preparePrivate(unboundOrganization?: string): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
    await using handle = await this.openForAppend()
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid?.()) {
      throw new Error('VNC audit file is not owned by the Gateway')
    }
    if (unboundOrganization !== undefined) {
      for await (const row of this.rows()) {
        if (row?.runtimeOwner === undefined) continue
        const owner = auditOwner.safeParse(row.runtimeOwner)
        if (!owner.success || owner.data.organizationId !== unboundOrganization) {
          throw new Error('VNC audit history has a different organization owner')
        }
      }
    }
    if ((info.mode & 0o777) !== 0o600) {
      await handle.chmod(0o600)
      await handle.sync()
    }
  }

  /**
   * Read the most recent nonblank lines, newest first, skipping malformed rows.
   * @param limit - maximum number of physical records to inspect.
   * @param signal - authority and connection lifetime.
   * @param scope - required organization and optional immutable actor.
   * @returns historical and current rows without private writer coordinates.
   */
  async read(limit: number, signal: AbortSignal, scope: AuditReadScope): Promise<StoredRow[]> {
    if (limit <= 0) return []
    const rows: StoredRow[] = []
    let remaining = limit
    for await (const row of this.rows(signal)) {
      if (row !== undefined) {
        const { runtimeOwner, ...event } = row
        if (runtimeOwner !== undefined) {
          const parsed = auditOwner.safeParse(runtimeOwner)
          if (!parsed.success || parsed.data.organizationId !== scope.organizationId) continue
          if (scope.actorId === undefined || scope.actorId === parsed.data.actorId) rows.push(event)
        } else if (scope.actorId === undefined) rows.push(event)
      }
      if (--remaining === 0) break
    }
    return rows
  }

  /**
   * Query the Runtime audit window with current actor and target filters.
   * @param filter - server-authorized filter coordinates.
   * @param scope - organization and optional actor authorized for history.
   * @param signal - authority and connection lifetime.
   * @returns matching events newest first.
   */
  async query(filter: VncAuditFilter, scope: AuditReadScope, signal: AbortSignal): Promise<VncAuditEvent[]> {
    const result: VncAuditEvent[] = []
    for (const row of await this.read(VNC_RUNTIME_AUDIT_LIMIT, signal, scope)) {
      const parsed = vncAuditEvent.safeParse(row)
      if (!parsed.success) continue
      const event = parsed.data
      const principal = 'grant' in event ? event.actor.principal : event.principal
      const target = 'grant' in event ? event.grant.target
        : 'spec' in event ? event.spec.target : 'target' in event ? event.target : undefined
      if (filter.principal !== undefined && filter.principal !== principal) continue
      if (filter.target !== undefined && (target?.nodeId !== filter.target.nodeId || (target?.desktop ?? '') !== (filter.target.desktop ?? ''))) continue
      result.push(event)
    }
    return result
  }

  /**
   * Commit one admitted event to this node's append-only audit file.
   * @param event - validated event with Gateway-bound human identity.
   * @param owner - authenticated Runtime generation that recorded the event.
   * @returns after the admitted record is durable.
   */
  append(event: VncAuditEvent, owner: VncAuditOwner): Promise<void> {
    return this.serialize(async () => {
      const row = { ...event, runtimeOwner: owner }
      if (event.kind === 'attach') {
        const key = attachmentKey(owner, event.session)
        if (this.attachments.has(key)) return
        await this.write(row)
        this.rememberAttachment(key, row)
      } else await this.write(row)
    })
  }

  /**
   * Record detach using the prior committed attach in the same Runtime generation.
   * @param owner - authenticated Runtime generation completing the attachment.
   * @param session - VNC attachment identifier, distinct from a Harness Session.
   * @returns whether the attachment exists for this owner, including a prior detach.
   */
  detach(owner: Pick<VncAuditOwner, 'organizationId' | 'runtime'>, session: string): Promise<boolean> {
    return this.serialize(async () => {
      const key = attachmentKey(owner, session)
      const row = this.attachments.get(key) ?? await this.recordedAttachment(owner, session)
      if (row === undefined) return false
      if (row.kind === 'detach') this.rememberAttachment(key, row)
      else {
        const { runtimeOwner, ...record } = row
        const attached = attach.parse(record)
        const completion = { ...attached, kind: 'detach' as const, at: Date.now(), runtimeOwner: auditOwner.parse(runtimeOwner) }
        await this.write(completion)
        this.rememberAttachment(key, completion)
      }
      return true
    })
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.writes.then(work)
    this.writes = result.then(() => {}, () => {})
    return result
  }

  private rememberAttachment(key: string, row: StoredRow): void {
    this.attachments.delete(key)
    if (this.attachments.size >= RECENT_ATTACHMENTS) {
      const oldest = this.attachments.keys().next().value
      if (oldest !== undefined) this.attachments.delete(oldest)
    }
    this.attachments.set(key, row)
  }

  private async recordedAttachment(owner: Pick<VncAuditOwner, 'organizationId' | 'runtime'>, session: string): Promise<StoredRow | undefined> {
    for await (const row of this.rows()) {
      if (row?.session !== session || (row.kind !== 'attach' && row.kind !== 'detach')) continue
      const found = auditOwner.safeParse(row.runtimeOwner)
      if (found.success && found.data.organizationId === owner.organizationId && found.data.runtime === owner.runtime) return row
    }
    return undefined
  }

  private async write(row: VncAuditEvent & { runtimeOwner: VncAuditOwner }): Promise<void> {
    const line = JSON.stringify(row) + '\n'
    if (Buffer.byteLength(line) > AUDIT_RECORD_BYTES) throw new Error('VNC audit record exceeds its byte limit')
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
    await using handle = await this.openForAppend()
    const size = await fileSize(handle)
    if (size > 0) {
      const last = Buffer.alloc(1)
      await handle.read(last, 0, 1, size - 1)
      if (last[0] !== 10) await handle.appendFile('\n')
    }
    await handle.appendFile(line)
    await handle.datasync()
  }

  private openForAppend(): Promise<FileHandle> {
    return open(this.file, constants.O_CREAT | constants.O_APPEND | constants.O_RDWR
      | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  }

  private async *rows(signal?: AbortSignal): AsyncGenerator<StoredRow | undefined> {
    signal?.throwIfAborted()
    let handle: FileHandle
    try { handle = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    await using file = handle
    let end = await fileSize(file)
    let line: Buffer = Buffer.alloc(0)
    let oversized = false
    while (end > 0) {
      signal?.throwIfAborted()
      const start = Math.max(0, end - AUDIT_BLOCK_BYTES)
      const bytes = Buffer.allocUnsafe(end - start)
      const { bytesRead } = await file.read(bytes, 0, bytes.length, start)
      if (bytesRead !== bytes.length) throw new Error('VNC audit file changed during its read')
      let right = bytes.length
      for (let i = right - 1; i >= 0; i--) {
        if (bytes[i] !== 10) continue
        const segment = bytes.subarray(i + 1, right)
        if (oversized || line.length + segment.length > AUDIT_RECORD_BYTES) yield undefined
        else {
          const completed = Buffer.concat([segment, line]).toString('utf8').trim()
          if (completed !== '') yield parseRow(completed)
        }
        line = Buffer.alloc(0)
        oversized = false
        right = i
      }
      oversized ||= line.length + right > AUDIT_RECORD_BYTES
      if (!oversized && right > 0) line = Buffer.concat([bytes.subarray(0, right), line])
      end = start
    }
    signal?.throwIfAborted()
    if (oversized) yield undefined
    else {
      const first = line.toString('utf8').trim()
      if (first !== '') yield parseRow(first)
    }
  }
}

function attachmentKey(owner: Pick<VncAuditOwner, 'organizationId' | 'runtime'>, session: string): string {
  return JSON.stringify([owner.organizationId, owner.runtime, session])
}

async function fileSize(handle: FileHandle): Promise<number> {
  const info = await handle.stat()
  if (!info.isFile() || info.nlink !== 1) throw new Error('VNC audit file is not a singly owned regular file')
  return info.size
}

function parseRow(line: string): StoredRow | undefined {
  try {
    const value: unknown = JSON.parse(line)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as StoredRow : undefined
  } catch {
    // A historical record may end in an interrupted append.
    return undefined
  }
}
