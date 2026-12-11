/** Systemd Runtime client for the Gateway-owned VNC state. @module */

import { RemoteDesktopError, type RemoteDesktopAuditEvent, type RemoteDesktopGrant,
  type RemoteDesktopGrantInput, type RemoteDesktopLevel, type RemoteDesktopTarget } from '@deepseek-ai/dsh-remote-desktop'
import { brandEvent } from './audit.ts'
import { parseGrant } from './grants.ts'

const PREFIX = '/internal/runtime/remote-desktop/'

interface DesktopPrincipal { assertion: string }
interface GatewayVncConnection {
  interactive(): DesktopPrincipal | undefined
  request(path: string, options: DesktopRequestInit): Promise<Response>
}

type DesktopRequestInit = RequestInit & { principal?: DesktopPrincipal | undefined }

interface DesktopConfiguration { endpoints: string; grants: string }

/** Bearer for one node-local VNC connection issued to the authenticated Runtime. */
export interface GatewayVncTransport {
  readonly port: number
  readonly ticket: string
}

type GrantMutation =
  | { kind: 'grant'; input: Omit<RemoteDesktopGrantInput, 'grantedBy'> }
  | { kind: 'set-level'; id: string; level: RemoteDesktopLevel }
  | { kind: 'revoke'; id: string }

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function invalidResponse(): RemoteDesktopError {
  return new RemoteDesktopError('invalid response from the Gateway desktop store', 'REMOTE_DESKTOP_TRANSPORT')
}

/** Use the Runtime bearer for config and detach, and the interactive principal for audit and grant administration. */
export class GatewayVncStore {
  constructor(private readonly gateway: GatewayVncConnection, private readonly timeoutMs: number) {}

  /**
   * Retrieve the node's latest committed configuration.
   * @param signal - lifetime of the VNC provider.
   * @returns endpoints and grants in their persisted file formats.
   */
  async configuration(signal: AbortSignal): Promise<DesktopConfiguration> {
    const value = await this.read('configuration', { signal })
    if (!object(value) || typeof value.endpoints !== 'string' || typeof value.grants !== 'string') {
      throw invalidResponse()
    }
    return { endpoints: value.endpoints, grants: value.grants }
  }

  /**
   * Reserve the node's authenticated transport for a consented attachment.
   * @param target - desktop selected by the Runtime's grant check.
   * @param level - consented level.
   * @param sessionId - addressed Harness Session for any session-scoped grant.
   * @param signal - attachment request lifetime.
   * @returns a one-use transport understood only by the Runtime and its node Gateway.
   */
  async reserveTransport(target: RemoteDesktopTarget, level: RemoteDesktopLevel, sessionId: string | undefined,
    signal: AbortSignal): Promise<GatewayVncTransport> {
    const principal = this.requirePrincipal(this.gateway.interactive())
    const value = await this.read('transport', {
      method: 'POST', body: JSON.stringify({ target, level, sessionId }), headers: { 'content-type': 'application/json' }, principal, signal,
    })
    if (!object(value) || typeof value.port !== 'number' || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535
      || typeof value.ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(value.ticket)) throw invalidResponse()
    return { port: value.port, ticket: value.ticket }
  }

  /**
   * Capture interactive authority before the event enters the ordered write queue.
   * @param event - a provider lifecycle event.
   * @returns the durable append to invoke after preceding events settle.
   */
  append(event: RemoteDesktopAuditEvent): () => Promise<void> {
    if (event.kind === 'detach') return async () => {
      await this.write('detach', { session: event.session })
    }
    const principal = this.gateway.interactive()
    return async () => {
      if (event.kind !== 'consent' && event.kind !== 'attach') throw invalidResponse()
      await this.write('audit', event, this.requirePrincipal(principal))
    }
  }

  /**
   * Read the user's audit rows or the administrator's selected filter.
   * @param filter - optional desktop and actor.
   * @param signal - lifetime of the interactive read.
   * @returns matching audit events in newest-first order.
   */
  async audit(
    filter: { target?: RemoteDesktopTarget; principal?: string } | undefined,
    signal?: AbortSignal,
  ): Promise<RemoteDesktopAuditEvent[]> {
    const search = new URLSearchParams()
    if (filter?.principal !== undefined) search.set('principal', filter.principal)
    if (filter?.target !== undefined) {
      search.set('nodeId', filter.target.nodeId)
      if (filter.target.desktop !== undefined) search.set('desktop', filter.target.desktop)
    }
    const principal = this.requirePrincipal(this.gateway.interactive())
    const value = await this.read(`audit?${search}`, { principal, ...(signal === undefined ? {} : { signal }) })
    if (!Array.isArray(value)) throw invalidResponse()
    return value.map(row => brandEvent(row as RemoteDesktopAuditEvent))
  }

  /**
   * Capture the caller's admin assertion for a serialized grant mutation.
   * @param mutation - grant addition, level change or revocation.
   * @returns a request resulting in the committed grant row.
   */
  mutate(mutation: GrantMutation): () => Promise<RemoteDesktopGrant> {
    const principal = this.requirePrincipal(this.gateway.interactive())
    return async () => parseGrant(await this.write('grants', mutation, principal), 'Gateway desktop grant')
  }

  private requirePrincipal(principal: DesktopPrincipal | undefined): DesktopPrincipal {
    if (principal === undefined) {
      throw new RemoteDesktopError('remote-desktop requires an interactive principal', 'REMOTE_DESKTOP_FORBIDDEN')
    }
    return principal
  }

  private write(path: string, body: unknown, principal?: DesktopPrincipal): Promise<unknown> {
    return this.read(path, {
      method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, principal,
    })
  }

  private async read(path: string, options: DesktopRequestInit): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const signal = options.signal == null ? timeout : AbortSignal.any([timeout, options.signal])
    const response = await this.gateway.request(PREFIX + path, { ...options, signal })
    if (!response.ok) {
      const detail: unknown = path === 'transport' && response.status === 503 && response.headers.get('content-type')?.includes('application/json')
        ? await response.json() : undefined
      if (detail === undefined) await response.body?.cancel()
      if (object(detail) && detail.error === 'remote-desktop-endpoint-credential-unconfigured') {
        throw new RemoteDesktopError('The Gateway credential for this desktop is unconfigured.', 'REMOTE_DESKTOP_TRANSPORT')
      }
      throw new RemoteDesktopError(`Gateway desktop store returned HTTP ${response.status}`,
        response.status === 401 || response.status === 403 ? 'REMOTE_DESKTOP_FORBIDDEN'
          : response.status === 404 && path === 'grants' ? 'REMOTE_DESKTOP_GRANT_NOT_FOUND' : 'REMOTE_DESKTOP_TRANSPORT')
    }
    return response.json()
  }
}
