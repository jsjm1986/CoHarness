/** Browser download state shared by the Session Header button and `/export`. */

import {
  addressRuntimeUrl,
  createSnapshotStore,
  parseClientSessionKey,
  readApiResponseText,
  type ClientRuntimeTarget,
  type SaveToDocumentsSource,
  type SessionId,
  type SnapshotStore,
} from '@deepseek-ai/dsh-client-runtime/client'
import { SESSION_LOG_EXPORT_ROUTE } from '../routes.ts'

/** Download phases presented by the shared modal. */
export type SessionLogDownloadStatus = 'downloading' | 'success' | 'error'

/** One Session's current download-dialog state. */
export interface SessionLogDownloadEntry {
  readonly open: boolean
  readonly status: SessionLogDownloadStatus
  readonly error: string | null
}

/** Download states keyed by the Session whose Header owns the dialog. */
export interface SessionLogDownloadState {
  bySession: Record<string, SessionLogDownloadEntry | undefined>
}

type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>
type Save = (url: string, filename: string) => void

const INITIAL: SessionLogDownloadState = { bySession: {} }

/**
 * Collapse an untrusted Session id into the filename convention owned by the host endpoint.
 * @param sessionId - Session whose archive is downloaded.
 * @returns one safe browser download filename.
 */
export function sessionLogZipFilename(sessionId: SessionId): string {
  return `dsh-session-${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}.zip`
}

/**
 * Hand a Host download URL to the browser download manager.
 * @param url - same-origin Host download URL.
 * @param filename - browser download filename.
 */
export function downloadUrl(url: string, filename: string): void {
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
}

/** Resolve the document-relative Host on the browser's own origin. */
function hostBase(): string {
  const origin = (globalThis as { location?: { origin?: string } }).location?.origin
  if (origin === undefined || origin === 'null') return 'http://dsh.internal'
  const base = (globalThis as { document?: { baseURI?: string } }).document?.baseURI
  return base !== undefined && new URL(base).origin === origin ? base : origin
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Owns one in-flight browser download per Session and publishes modal state. */
export class SessionLogDownloadController {
  /** uSES-safe state source shared by every Session-scoped modal contribution. */
  readonly store: SnapshotStore<SessionLogDownloadState> = createSnapshotStore(INITIAL)

  private readonly active = new Map<SessionId, { readonly abort: AbortController; readonly done: Promise<void> }>()
  private disposed = false

  /**
   * @param fetcher - HTTP carrier used to read the host-streamed ZIP.
   * @param save - browser save operation.
   * @param privateResourceUrl - account pinning for the native browser download.
   * @param resolveRuntimeTarget - optional runtime target resolver for multi-computer sessions.
   */
  constructor(
    private readonly fetcher: Fetch = (input, init) => fetch(input, init),
    private readonly save: Save = downloadUrl,
    private readonly privateResourceUrl: (url: string) => string = url => url,
    private readonly resolveRuntimeTarget?: (sessionId: SessionId) => ClientRuntimeTarget | undefined,
  ) {}

  /**
   * Build the runtime-addressed, account-pinned export URL and filename for one Session.
   * @param sessionId - Session whose archive is addressed.
   * @returns target URL and safe ZIP filename.
   */
  exportTarget(sessionId: SessionId): { readonly url: URL; readonly fileName: string } {
    const url = new URL(SESSION_LOG_EXPORT_ROUTE, hostBase())
    const address = parseClientSessionKey(sessionId)
    const original = address?.sessionId ?? sessionId
    url.searchParams.set('sessionId', original)
    const runtime = this.resolveRuntimeTarget?.(sessionId) ?? address?.runtime
    if (runtime !== undefined) addressRuntimeUrl(url, runtime)
    url.searchParams.set('includeDescendants', 'true')
    return {
      url: new URL(this.privateResourceUrl(url.toString())),
      fileName: sessionLogZipFilename(original),
    }
  }

  /**
   * Preflight a Session ZIP export and hand the verified URL to Save to My Documents.
   * @param sessionId - root Session whose ZIP should be saved.
   * @param openSave - dialog opener provided by `userDocSave`.
   */
  async saveZipToDocuments(
    sessionId: SessionId,
    openSave: (source: SaveToDocumentsSource) => void,
  ): Promise<void> {
    if (this.disposed) return
    const abort = new AbortController()
    try {
      const { url, fileName } = this.exportTarget(sessionId)
      const response = await this.fetcher(url, { method: 'HEAD', signal: abort.signal })
      if (!response.ok) {
        const detail = await readApiResponseText(response).catch(() => '')
        throw new Error(`Export failed: HTTP ${response.status}${detail === '' ? '' : ` ${detail}`}`)
      }
      openSave({ kind: 'url', url: url.toString(), fileName, mediaType: 'application/zip' })
    } catch (error: unknown) {
      if (abort.signal.aborted) return
      this.publish(sessionId, { open: true, status: 'error', error: messageOf(error) })
    }
  }

  /**
   * Download one Session tree; concurrent gestures for the same Session share one operation.
   * @param sessionId - root Session whose ZIP includes descendants and attachments.
   * @returns after the browser save starts, an error state is published, or a late post-disposal request is ignored.
   */
  download(sessionId: SessionId): Promise<void> {
    const existing = this.active.get(sessionId)
    if (existing !== undefined) return existing.done
    if (this.disposed) return Promise.resolve()
    const abort = new AbortController()
    const done = this.run(sessionId, abort.signal).finally(() => {
      this.active.delete(sessionId)
    })
    this.active.set(sessionId, { abort, done })
    return done
  }

  /**
   * Close one Session's dialog without cancelling an in-flight browser download.
   * @param sessionId - Session whose modal closes.
   */
  dismiss(sessionId: SessionId): void {
    const current = this.store.getSnapshot().bySession[String(sessionId)]
    if (current === undefined || !current.open) return
    this.publish(sessionId, { ...current, open: false })
  }

  /**
   * Abort active fetches and reach quiescence.
   * @returns after every active operation settles.
   */
  async dispose(): Promise<void> {
    this.disposed = true
    const active = [...this.active.values()]
    for (const operation of active) operation.abort.abort()
    await Promise.allSettled(active.map(operation => operation.done))
  }

  private async run(sessionId: SessionId, signal: AbortSignal): Promise<void> {
    this.publish(sessionId, { open: true, status: 'downloading', error: null })
    try {
      const { url: target, fileName } = this.exportTarget(sessionId)
      const response = await this.fetcher(target, { method: 'HEAD', signal })
      if (!response.ok) {
        const detail = await readApiResponseText(response).catch(() => '')
        throw new Error(`Export failed: HTTP ${response.status}${detail === '' ? '' : ` ${detail}`}`)
      }
      this.save(target.toString(), fileName)
      const open = this.store.getSnapshot().bySession[String(sessionId)]?.open ?? true
      this.publish(sessionId, { open, status: 'success', error: null })
    } catch (error: unknown) {
      if (signal.aborted) return
      const open = this.store.getSnapshot().bySession[String(sessionId)]?.open ?? true
      this.publish(sessionId, { open, status: 'error', error: messageOf(error) })
    }
  }

  private publish(sessionId: SessionId, entry: SessionLogDownloadEntry): void {
    this.store.update((state) => {
      state.bySession = { ...state.bySession, [String(sessionId)]: entry }
    })
  }
}
