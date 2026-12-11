/** Administrator-owned remote-desktop configuration and grant storage.
 *
 * The Gateway stores endpoints, grants and append-only audit history in the
 * same state directory. Systemd runtimes access the private files through
 * the authenticated Runtime API. Local launchers use the provider's files.
 * @module
 */

import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { z } from 'zod'
import { RemoteDesktopAuditFile, vncGrant, vncGrantMutation, type VncAuditFilter, type VncAuditOwner, type VncHumanAudit } from './remote-desktop-audit.ts'
import { inspectDesktopEnvironment } from '@deepseek-ai/dsh-native-command'

/** Failure of validation or file access in the remote-desktop service. */
export class RemoteDesktopServiceError extends Error {
  constructor(readonly status: number, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RemoteDesktopServiceError'
  }
}

/** One administrator-registered VNC endpoint. */
export interface RemoteDesktopEndpointRow {
  nodeId: string
  desktop?: string
  host: string
  port: number
  /** Login user name for password-authenticated servers; requires `passwordRef`. */
  username?: string
  /**
   * Environment-variable name the runtime's credential store resolves to the
   * endpoint password. When set, the provider authenticates host-side and the
   * browser handshake negotiates no authentication.
   */
  passwordRef?: string
}

/** Stored grant row; matches the provider's JSONL grant format. */
export interface RemoteDesktopGrantRow {
  id: string
  target: { nodeId: string; desktop?: string }
  principal: string
  level: 'view' | 'control'
  scope: { kind: 'machine' } | { kind: 'session'; sessionId: string; expiresAt: number }
  recording: boolean
  grantedBy: string
  createdAt: number
  revokedAt?: number
}

/** Target and permission level of a Runtime's consented attachment. */
export interface RemoteDesktopTransportRequest {
  readonly target: { nodeId: string; desktop?: string | undefined }
  readonly level: 'view' | 'control'
  readonly sessionId?: string | undefined
}

/** Tail row of the provider audit log for administrator inspection. */
export interface RemoteDesktopAuditRow {
  kind: string
  principal?: string
  target?: { nodeId: string; desktop?: string }
  at: number
}

function isAuditRow(row: Record<string, unknown>): row is Record<string, unknown> & RemoteDesktopAuditRow {
  const target = row.target
  return typeof row.kind === 'string' && typeof row.at === 'number' && Number.isFinite(row.at)
    && (row.principal === undefined || typeof row.principal === 'string')
    && (target === undefined || (target !== null && typeof target === 'object'
      && 'nodeId' in target && typeof target.nodeId === 'string'
      && (!('desktop' in target) || typeof target.desktop === 'string')))
}

/** Current administrator eligibility retained through a file-backed operation. */
export interface RemoteDesktopAdministration {
  /**
   * Retain current active administrator eligibility until the operation settles.
   * @param actorUserId - server-authenticated public account identifier.
   * @param operation - file work receiving the current username and a signal aborted when database ownership is lost.
   * @returns the file operation result; unavailable administrator eligibility rejects.
   */
  run<T>(actorUserId: number, operation: (username: string, signal: AbortSignal) => Promise<T>): Promise<T>
}

const AUDIT_TAIL = 500

function requireText(value: unknown, field: string, max = 128): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw new RemoteDesktopServiceError(400, `remote-desktop-${field}-invalid`)
  }
  return value.trim()
}

function requirePort(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 65535) {
    throw new RemoteDesktopServiceError(400, 'remote-desktop-port-invalid')
  }
  return value
}

const PASSWORD_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

function requirePasswordRef(value: unknown): string {
  if (typeof value !== 'string' || !PASSWORD_REF_PATTERN.test(value) || value.length > 128) {
    throw new RemoteDesktopServiceError(400, 'remote-desktop-passwordref-invalid')
  }
  return value
}

function endpointKey(row: Pick<RemoteDesktopEndpointRow, 'nodeId' | 'desktop'>): string {
  return `${row.nodeId} ${row.desktop ?? ''}`
}

/**
 * File-backed remote-desktop administration store: endpoint configuration,
 * grant rows, and the provider audit tail under one directory.
 */
export class RemoteDesktopService {
  private readonly endpointsFile: string
  private readonly grantsFile: string
  private readonly auditLog: RemoteDesktopAuditFile
  private readonly organizationFile: string
  private runtimeStorePrepared = false

  constructor(readonly dir: string, private readonly administration: RemoteDesktopAdministration,
    private readonly desktopEnvironment = inspectDesktopEnvironment, private readonly organizationId?: string) {
    this.endpointsFile = join(dir, 'endpoints.json')
    this.grantsFile = join(dir, 'grants.jsonl')
    this.auditLog = new RemoteDesktopAuditFile(join(dir, 'audit.jsonl'))
    this.organizationFile = join(dir, 'organization')
  }

  /**
   * Read configured endpoints; a fresh host without a detected desktop starts with no endpoint.
   * @param actorUserId - authenticated administrator retained through reads and initialization.
   * @returns the committed endpoint list; other read failures preserve existing bytes.
   */
  async endpoints(actorUserId: number): Promise<RemoteDesktopEndpointRow[]> {
    return this.withStoreLock(actorUserId, (_username, signal) => this.readEndpoints(signal))
  }

  private async readEndpoints(signal: AbortSignal): Promise<RemoteDesktopEndpointRow[]> {
    const text = await this.readOptional(this.endpointsFile, signal)
    if (text === undefined) return this.seed(signal)
    const parsed = JSON.parse(text) as { endpoints?: RemoteDesktopEndpointRow[] }
    return parsed.endpoints ?? []
  }

  /** Persist the initial endpoints after checking this host for a graphical desktop. */
  private async seed(signal: AbortSignal): Promise<RemoteDesktopEndpointRow[]> {
    const nodeId = hostname().split('.')[0]?.toLowerCase().replace(/[^a-z0-9-]+/g, '-') ?? ''
    const rows: RemoteDesktopEndpointRow[] = (await this.desktopEnvironment()).state === 'not-detected' ? []
      : [{ nodeId: nodeId === '' ? 'this-machine' : nodeId, host: '127.0.0.1', port: 5900 }]
    await this.writeAtomic(this.endpointsFile, JSON.stringify({ endpoints: rows }, null, 2) + '\n', signal)
    return rows
  }

  /**
   * Validate and atomically replace the endpoint list while serializing grant admission.
   * @param list - untrusted endpoint configuration.
   * @param actorUserId - authenticated administrator retained through publication.
   * @returns the committed endpoints.
   */
  async saveEndpoints(list: unknown, actorUserId: number): Promise<RemoteDesktopEndpointRow[]> {
    if (!Array.isArray(list)) throw new RemoteDesktopServiceError(400, 'remote-desktop-endpoints-invalid')
    const seen = new Set<string>()
    const rows: RemoteDesktopEndpointRow[] = list.map(item => {
      if (typeof item !== 'object' || item === null) throw new RemoteDesktopServiceError(400, 'remote-desktop-endpoints-invalid')
      const raw = item as Record<string, unknown>
      const row: RemoteDesktopEndpointRow = {
        nodeId: requireText(raw.nodeId, 'node-id'),
        host: requireText(raw.host, 'host', 253),
        port: requirePort(raw.port),
        ...(raw.desktop === undefined || raw.desktop === '' ? {} : { desktop: requireText(raw.desktop, 'desktop') }),
        ...(raw.username === undefined || raw.username === '' ? {} : { username: requireText(raw.username, 'username') }),
        ...(raw.passwordRef === undefined || raw.passwordRef === '' ? {} : { passwordRef: requirePasswordRef(raw.passwordRef) }),
      }
      if (row.username !== undefined && row.passwordRef === undefined) {
        throw new RemoteDesktopServiceError(400, 'remote-desktop-username-without-passwordref')
      }
      const key = endpointKey(row)
      if (seen.has(key)) throw new RemoteDesktopServiceError(400, 'remote-desktop-endpoint-duplicate')
      seen.add(key)
      return row
    })
    return this.withStoreLock(actorUserId, async (_username, signal) => {
      await this.writeAtomic(this.endpointsFile, JSON.stringify({ endpoints: rows }, null, 2) + '\n', signal)
      return rows
    })
  }

  /**
   * Read every stored grant, including revoked rows.
   * @param actorUserId - authenticated administrator retained through the read.
   * @returns committed grant rows; only an absent file yields an empty list.
   */
  async listGrants(actorUserId: number): Promise<RemoteDesktopGrantRow[]> {
    return this.administration.run(actorUserId, async (_username, signal) => {
      await this.verifyOrganizationFile(signal)
      return this.readGrants(signal)
    })
  }

  private async readGrants(signal: AbortSignal): Promise<RemoteDesktopGrantRow[]> {
    const text = await this.readOptional(this.grantsFile, signal)
    if (text === undefined) return []
    const rows: RemoteDesktopGrantRow[] = []
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed !== '') rows.push(JSON.parse(trimmed) as RemoteDesktopGrantRow)
    }
    return rows
  }

  private async readManagedGrants(signal: AbortSignal): Promise<RemoteDesktopGrantRow[]> {
    const parsed = vncGrant.array().safeParse(await this.readGrants(signal))
    if (!parsed.success) throw new RemoteDesktopServiceError(503, 'remote-desktop-grants-invalid')
    return parsed.data
  }

  /**
   * Authorize a configured password-managed endpoint for a current actor.
   * @param organizationId - authenticated Runtime organization.
   * @param principal - current account name verified by the Gateway.
   * @param request - target, level and Session of the Runtime's attachment.
   * @param signal - request or transport lifetime.
   * @returns host-side connection settings for this permitted target.
   */
  async managedEndpoint(organizationId: string, principal: string, request: RemoteDesktopTransportRequest, signal: AbortSignal) {
    if (organizationId !== this.organizationId) throw new RemoteDesktopServiceError(403, 'forbidden')
    await this.verifyOrganizationFile(signal)
    const key = endpointKey({ nodeId: request.target.nodeId,
      ...(request.target.desktop === undefined ? {} : { desktop: request.target.desktop }) })
    const [endpoints, grants] = await Promise.all([this.readEndpoints(signal), this.readManagedGrants(signal)])
    const now = Date.now()
    const allowed = grants.some(grant => grant.principal === principal && grant.revokedAt === undefined
      && endpointKey(grant.target) === key && (request.level === 'view' || grant.level === 'control')
      && (grant.scope.kind === 'machine' || grant.scope.sessionId === request.sessionId && grant.scope.expiresAt > now))
    if (!allowed) throw new RemoteDesktopServiceError(403, 'forbidden')
    const endpoint = endpoints.find(row => endpointKey(row) === key)
    if (endpoint === undefined || endpoint.passwordRef === undefined) {
      throw new RemoteDesktopServiceError(404, 'remote-desktop-managed-endpoint-unavailable')
    }
    return {
      host: requireText(endpoint.host, 'host', 253), port: requirePort(endpoint.port), passwordRef: requirePasswordRef(endpoint.passwordRef),
      ...(endpoint.username === undefined ? {} : { username: requireText(endpoint.username, 'username') }),
    }
  }

  /**
   * Issue a machine-scoped grant against a currently configured endpoint.
   * @param input - untrusted principal, target, level and recording selection.
   * @param actorUserId - authenticated administrator; current username owns attribution.
   * @returns the committed grant; concurrent writers preserve every prior committed row.
   */
  async createGrant(input: Record<string, unknown>, actorUserId: number): Promise<RemoteDesktopGrantRow> {
    const principal = requireText(input.principal, 'principal')
    const targetInput = typeof input.target === 'object' && input.target !== null ? input.target as Record<string, unknown> : {}
    const target: RemoteDesktopGrantRow['target'] = {
      nodeId: requireText(targetInput.nodeId, 'node-id'),
      ...(targetInput.desktop === undefined || targetInput.desktop === '' ? {} : { desktop: requireText(targetInput.desktop, 'desktop') }),
    }
    if (input.level !== 'view' && input.level !== 'control') {
      throw new RemoteDesktopServiceError(400, 'remote-desktop-level-invalid')
    }
    const level = input.level
    return this.withStoreLock(actorUserId, async (grantedBy, signal) => {
      const endpoints = await this.readEndpoints(signal)
      if (!endpoints.some(e => endpointKey(e) === endpointKey(target))) {
        throw new RemoteDesktopServiceError(400, 'remote-desktop-target-unconfigured')
      }
      const rows = await this.readGrants(signal)
      if (rows.some(g => g.revokedAt === undefined && g.principal === principal && endpointKey(g.target) === endpointKey(target))) {
        throw new RemoteDesktopServiceError(409, 'remote-desktop-grant-exists')
      }
      const row: RemoteDesktopGrantRow = {
        id: randomUUID(),
        target,
        principal,
        level,
        scope: { kind: 'machine' },
        recording: input.recording === true,
        grantedBy,
        createdAt: Date.now(),
      }
      rows.push(row)
      await this.persistGrants(rows, signal)
      return row
    })
  }

  /**
   * Change a stored grant's level without clearing its revocation or other writers' rows.
   * @param id - grant identifier from the request.
   * @param level - requested view or control level.
   * @param actorUserId - authenticated administrator retained through publication.
   * @returns the committed grant.
   */
  async setLevel(id: unknown, level: unknown, actorUserId: number): Promise<RemoteDesktopGrantRow> {
    if (level !== 'view' && level !== 'control') throw new RemoteDesktopServiceError(400, 'remote-desktop-level-invalid')
    return this.mutateGrant(id, actorUserId, g => { g.level = level })
  }

  /**
   * Revoke a stored grant while preserving concurrent committed changes.
   * @param id - grant identifier from the request.
   * @param actorUserId - authenticated administrator retained through publication.
   * @returns the committed revocation; an already revoked grant rejects.
   */
  async revoke(id: unknown, actorUserId: number): Promise<RemoteDesktopGrantRow> {
    return this.mutateGrant(id, actorUserId, g => {
      if (g.revokedAt !== undefined) throw new RemoteDesktopServiceError(409, 'remote-desktop-grant-revoked')
      g.revokedAt = Date.now()
    })
  }

  private async mutateGrant(id: unknown, actorUserId: number, change: (row: RemoteDesktopGrantRow) => void): Promise<RemoteDesktopGrantRow> {
    const grantId = requireText(id, 'grant-id', 64)
    return this.withStoreLock(actorUserId, async (_username, signal) => {
      const rows = await this.readGrants(signal)
      const row = rows.find(g => g.id === grantId)
      if (row === undefined) throw new RemoteDesktopServiceError(404, 'remote-desktop-grant-not-found')
      change(row)
      await this.persistGrants(rows, signal)
      return row
    })
  }

  private async persistGrants(rows: RemoteDesktopGrantRow[], signal: AbortSignal): Promise<void> {
    await this.writeAtomic(this.grantsFile, rows.map(g => JSON.stringify(g)).join('\n') + (rows.length > 0 ? '\n' : ''), signal)
  }

  /**
   * Read the last `limit` audit events, oldest first.
   * @param limit - requested event count capped at the inspection tail bound.
   * @param actorUserId - authenticated administrator retained through the read.
   * @returns committed audit events; empty when no provider has written yet.
   */
  async audit(limit: number, actorUserId: number): Promise<RemoteDesktopAuditRow[]> {
    return this.administration.run(actorUserId, async (_username, signal) => {
      await this.verifyOrganizationFile(signal)
      const rows = await this.auditLog.read(Math.min(limit, AUDIT_TAIL), signal, { organizationId: this.organizationId })
      return rows.filter(isAuditRow).reverse()
    })
  }

  /**
   * Retain the existing historical audit file under the Gateway's UID.
   * @returns after the file is ready for managed Runtime requests.
   */
  async prepareRuntimeStore(): Promise<void> {
    const organization = this.organizationId
    if (organization === undefined) throw new Error('Managed VNC state requires a configured organization')
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const folder = await lstat(this.dir)
    if (!folder.isDirectory() || folder.uid !== process.geteuid?.() || (folder.mode & 0o022) !== 0) {
      throw new Error('Managed VNC state requires a Gateway-owned directory without shared write permission')
    }
    await withFileLock(this.organizationFile, async () => {
      const existing = await this.verifyOrganizationFile()
      await this.auditLog.preparePrivate(existing === undefined ? organization : undefined)
      if (existing === undefined) {
        await writeFileAtomic(this.organizationFile, organization + '\n', { mode: 0o600 })
        await using marker = await open(this.organizationFile, constants.O_RDONLY | constants.O_NOFOLLOW)
        await marker.sync()
        await using directory = await open(this.dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        await directory.sync()
      }
      this.runtimeStorePrepared = true
    })
  }

  private async verifyOrganizationFile(signal?: AbortSignal): Promise<string | undefined> {
    if (this.runtimeStorePrepared) return this.organizationId
    let owner
    try {
      owner = await open(this.organizationFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    await using file = owner
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1 || info.size > 256
      || process.geteuid !== undefined && (info.uid !== process.geteuid() || (info.mode & 0o022) !== 0)) {
      throw new RemoteDesktopServiceError(503, 'remote-desktop-organization-unavailable')
    }
    const organization = (await file.readFile({ encoding: 'utf8', signal })).trim()
    if (organization === '' || organization !== this.organizationId) {
      throw new RemoteDesktopServiceError(503, 'remote-desktop-organization-mismatch')
    }
    return organization
  }

  private requireRuntimeStore(organizationId: string): void {
    if (!this.runtimeStorePrepared || organizationId !== this.organizationId) {
      throw new RemoteDesktopServiceError(503, 'remote-desktop-organization-unavailable')
    }
  }

  /**
   * Read the node's committed provider configuration.
   * @param organizationId - authenticated Runtime organization.
   * @param signal - lifetime of the authenticated request.
   * @returns the provider's endpoint and grant files in their stored formats.
   */
  async runtimeConfiguration(organizationId: string, signal: AbortSignal): Promise<{ endpoints: string; grants: string }> {
    this.requireRuntimeStore(organizationId)
    const [endpoints, grants] = await Promise.all([
      this.readOptional(this.endpointsFile, signal),
      this.readOptional(this.grantsFile, signal),
    ])
    return { endpoints: endpoints ?? '', grants: grants ?? '' }
  }

  /**
   * Read the audit window using a current user identity.
   * @param filter - optional actor or desktop from the UI.
   * @param actor - Gateway-verified current member; administrators retain eligibility during reads.
   * @param signal - lifetime of the authenticated request.
   * @returns the permitted events, newest first.
   */
  async runtimeAudit(filter: VncAuditFilter,
    actor: { organizationId: string; actorId: string; admin: boolean; publicId: number }, signal: AbortSignal) {
    const { organizationId } = actor
    this.requireRuntimeStore(organizationId)
    if (!actor.admin) return this.auditLog.query({ target: filter.target }, { organizationId, actorId: actor.actorId }, signal)
    return this.administration.run(actor.publicId, (_username, authority) =>
      this.auditLog.query(filter, { organizationId }, AbortSignal.any([signal, authority])))
  }

  /**
   * Append an admitted interactive audit event.
   * @param event - validated consent or attach event.
   * @param owner - authenticated Runtime generation associated with the event.
   * @param principal - current Gateway account name.
   * @returns after the record is committed.
   */
  async appendRuntimeAudit(event: VncHumanAudit, owner: VncAuditOwner, principal: string): Promise<void> {
    this.requireRuntimeStore(owner.organizationId)
    if (event.principal !== principal) throw new RemoteDesktopServiceError(403, 'forbidden')
    await this.auditLog.append(event, owner)
  }

  /**
   * Record detach from the persisted attachment of this Runtime generation.
   * @param owner - authenticated Runtime generation completing an attachment.
   * @param session - validated attachment identifier.
   * @returns whether the attachment belongs to this Runtime.
   */
  detachRuntimeAudit(owner: Pick<VncAuditOwner, 'organizationId' | 'runtime'>, session: string): Promise<boolean> {
    this.requireRuntimeStore(owner.organizationId)
    return this.auditLog.detach(owner, session)
  }

  /**
   * Apply a provider grant mutation under current administrator admission.
   * @param mutation - validated machine or Session grant change.
   * @param actorUserId - authenticated administrator retained through the write.
   * @param owner - authenticated Runtime generation.
   * @returns the committed grant row.
   */
  async mutateRuntimeGrant(mutation: z.infer<typeof vncGrantMutation>, actorUserId: number,
    owner: VncAuditOwner): Promise<RemoteDesktopGrantRow> {
    this.requireRuntimeStore(owner.organizationId)
    return this.withStoreLock(actorUserId, async (username, signal) => {
      const rows = await this.readManagedGrants(signal)
      let row: RemoteDesktopGrantRow
      if (mutation.kind === 'grant') {
        row = { ...mutation.input, id: randomUUID(), createdAt: Date.now(), grantedBy: username }
        rows.push(row)
      } else {
        const current = rows.find(grant => grant.id === mutation.id)
        if (current === undefined) throw new RemoteDesktopServiceError(404, 'remote-desktop-grant-not-found')
        row = current
        if (mutation.kind === 'set-level') row.level = mutation.level
        else row.revokedAt = Date.now()
      }
      await this.persistGrants(rows, signal)
      try {
        await this.auditLog.append({ kind: mutation.kind, grant: row, actor: { principal: username, admin: true }, at: Date.now() }, owner)
      } catch (error) {
        console.warn('[gateway] Desktop grant committed; its audit record could not be written', error)
      }
      return row
    })
  }

  private async withStoreLock<T>(actorUserId: number, operation: (username: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      return await withFileLock(this.grantsFile, () => this.administration.run(actorUserId, async (username, signal) => {
        await this.verifyOrganizationFile(signal)
        return operation(username, signal)
      }))
    } catch (error) {
      if (error instanceof RemoteDesktopServiceError) throw error
      throw new RemoteDesktopServiceError(503, 'remote-desktop-store-unavailable', { cause: error })
    }
  }

  private async readOptional(file: string, signal: AbortSignal): Promise<string | undefined> {
    try { return await readFile(file, { encoding: 'utf8', signal }) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw new RemoteDesktopServiceError(503, 'remote-desktop-store-unavailable', { cause: error })
    }
  }

  private async writeAtomic(file: string, body: string, signal: AbortSignal): Promise<void> {
    await writeFileAtomic(file, body, { dirMode: 0o700, mode: 0o600, signal })
  }
}
