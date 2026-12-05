/** Durable audit log for the VNC provider: an append-only JSONL file whose
 * tail feeds the bounded in-memory query window. Branded ids survive the
 * JSON round trip as strings and are re-branded on load.
 * @module @deepseek-ai/dsh-remote-desktop-vnc/audit
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { LoggerService } from '@deepseek-ai/cordis'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { RemoteDesktopGrantId, RemoteDesktopSessionId } from '@deepseek-ai/dsh-remote-desktop'
import type { RemoteDesktopAuditEvent, RemoteDesktopGrant } from '@deepseek-ai/dsh-remote-desktop'

function brandGrant(grant: RemoteDesktopGrant): RemoteDesktopGrant {
  return { ...grant, id: RemoteDesktopGrantId(String(grant.id)) }
}

/**
 * Re-brand ids in the verified Gateway or historical file event.
 * @param raw - JSON-decoded audit event.
 * @returns the audit event with opaque capability identifiers.
 */
export function brandEvent(raw: RemoteDesktopAuditEvent): RemoteDesktopAuditEvent {
  switch (raw.kind) {
    case 'consent':
      return { ...raw, grants: raw.grants.map(id => RemoteDesktopGrantId(String(id))) }
    case 'grant': case 'revoke': case 'set-level':
      return { ...raw, grant: brandGrant(raw.grant) }
    case 'attach': case 'detach':
      return {
        ...raw,
        session: RemoteDesktopSessionId(String(raw.session)),
        spec: { ...raw.spec, grants: raw.spec.grants.map(brandGrant) },
      }
    case 'level-escalate':
      return { ...raw, session: RemoteDesktopSessionId(String(raw.session)) }
    default:
      return assertNever(raw)
  }
}

/**
 * Bounded audit window over an append-only JSONL file. The in-memory list
 * answers `audit()` queries; every recorded event also appends one line so a
 * restart reloads the most recent `capacity` events. Append failures degrade
 * to memory-only operation with one warning — audit writes never fail grant
 * or attach operations.
 */
export class VncAuditLog {
  private readonly events: RemoteDesktopAuditEvent[] = []
  private writeChain: Promise<void> = Promise.resolve()
  private warned = false

  private constructor(
    private readonly file: string,
    private readonly capacity: number,
    private readonly logger: Pick<LoggerService, 'warn'>,
    private readonly managedAppend?: (event: RemoteDesktopAuditEvent) => () => Promise<void>,
  ) {}

  /**
   * Open the log; `':memory:'` selects a volatile window.
   * @param file - the append-only JSONL path, or `':memory:'`.
   * @param capacity - retained event count for `all()` and tail reload.
   * @param logger - sink for append-failure and unreadable-row warnings.
   * @param managedAppend - optional Gateway queue retaining the interactive assertion with each event.
   * @returns the opened log with the retained tail loaded.
   */
  static async open(file: string, capacity: number, logger: Pick<LoggerService, 'warn'>,
    managedAppend?: (event: RemoteDesktopAuditEvent) => () => Promise<void>): Promise<VncAuditLog> {
    const log = new VncAuditLog(file, capacity, logger, managedAppend)
    if (file === ':memory:') return log
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return log
    }
    const rows = text.split('\n').map(line => line.trim()).filter(line => line !== '')
    for (const row of rows.slice(-capacity)) {
      // A crash mid-append can leave a truncated tail line; drop unreadable
      // rows instead of failing the whole capability at load.
      try {
        log.events.push(brandEvent(JSON.parse(row) as RemoteDesktopAuditEvent))
      } catch (error) {
        log.logger.warn(error instanceof Error ? error : new Error(String(error)))
      }
    }
    return log
  }

  /**
   * All retained events, oldest first.
   * @returns the bounded in-memory window.
   */
  all(): RemoteDesktopAuditEvent[] {
    return [...this.events]
  }

  /**
   * Finish all queued appends after the owner has stopped recording new events.
   * @returns after each accepted append has persisted or reported its existing warning.
   */
  async drain(): Promise<void> {
    await this.writeChain
  }

  /**
   * Record one event: update the window, then queue its durable append.
   * @param event - the committed lifecycle event.
   */
  record(event: RemoteDesktopAuditEvent): void {
    if (this.managedAppend === undefined) {
      this.events.push(event)
      if (this.events.length > this.capacity) this.events.splice(0, this.events.length - this.capacity)
    }
    const append = this.managedAppend?.(event) ?? this.localAppend(event)
    if (append === undefined) return
    this.writeChain = this.writeChain.then(append).catch((error: unknown) => {
      if (this.warned) return
      this.warned = true
      this.logger.warn(error instanceof Error ? error : new Error(String(error)))
    })
  }

  private localAppend(event: RemoteDesktopAuditEvent): (() => Promise<void>) | undefined {
    const file = this.file
    if (file === ':memory:') return undefined
    const line = JSON.stringify(event) + '\n'
    return async () => {
      await mkdir(dirname(file), { recursive: true })
      await appendFile(file, line, { encoding: 'utf8', mode: 0o600 })
    }
  }
}
