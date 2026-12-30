/**
 * Shared browser helpers for downloading and uploading Session workspace files,
 * triggering local blob downloads, and checking whether native desktop opening
 * is permitted for the active runtime target.
 */

import {
  addressRuntimeUrl,
  parseClientSessionKey,
  runtimeTargetKey,
  type ClientRuntimeTarget,
  type WorkspaceFileUploadResult,
} from '@deepseek-ai/dsh-host-apiproxy/api'
import type { ConnectionHandle, SessionId } from '@deepseek-ai/dsh-api-remotes/client'

/** Minimal connection face needed to build authenticated workspace transfer URLs. */
export type WorkspaceTransferConnection = Pick<ConnectionHandle, 'isLoopback' | 'privateResourceUrl'>

/** Minimal host description slice needed to gate native desktop openers. */
export type NativeOpenHostDescription = Pick<
  NonNullable<ReturnType<ConnectionHandle['hostDescription']['getSnapshot']>>,
  'canOpenPath' | 'executionAuthorityRequired'
>

/** Outcome of a preflighted browser download request. */
export type WorkspaceFileDownloadOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly status?: number; readonly message: string }

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/** Target accepted by workspace transfer helpers: explicit remote runtime or base host. */
export type WorkspaceTransferTarget = ClientRuntimeTarget | { readonly kind: 'base' }

/**
 * Whether native desktop opening is allowed for a runtime target.
 * Remote or Gateway-managed hosts always return false even over loopback.
 * @param connection - active transport handle.
 * @param description - current host description snapshot.
 * @param target - session runtime target; omitted or `{ kind: 'base' }` addresses the base host.
 * @returns true only for an unmanaged loopback base host with native-open support.
 */
export function canOpenNativeWorkspacePath(
  connection: Pick<ConnectionHandle, 'isLoopback'>,
  description: NativeOpenHostDescription | null | undefined,
  target?: WorkspaceTransferTarget,
): boolean {
  return (target === undefined || target.kind === 'base')
    && connection.isLoopback
    && description?.executionAuthorityRequired === false
    && description.canOpenPath
}

function buildApiRouteUrl(
  route: string,
  sessionId: SessionId,
  params: Readonly<Record<string, string>>,
  connection: Pick<ConnectionHandle, 'privateResourceUrl'>,
  target?: WorkspaceTransferTarget,
): string {
  const address = parseClientSessionKey(sessionId)
  // The base connection can itself serve a managed Runtime. Its Session key
  // still identifies the allocation, independently of the active tab.
  const explicit = target?.kind === 'base' ? undefined : target
  if (address !== undefined && explicit !== undefined && runtimeTargetKey(explicit) !== runtimeTargetKey(address.runtime)) {
    throw new Error('Session address belongs to another runtime')
  }
  const owner = address?.runtime ?? explicit
  const url = new URL(route, 'http://dsh.internal/')
  url.searchParams.set('sessionId', address?.sessionId ?? sessionId)
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  if (owner !== undefined) addressRuntimeUrl(url, owner)
  const relative = `${url.pathname.slice(1)}${url.search}`
  return connection.privateResourceUrl?.(relative) ?? relative
}

/**
 * Build an authenticated, runtime-addressed download URL for one Workspace file.
 * @param connection - active connection handle supplying principal pinning.
 * @param sessionId - owning Session id.
 * @param relativePath - Workspace-relative file path.
 * @param target - optional multi-computer runtime target.
 * @returns relative URL ready for fetch or native browser download.
 */
export function workspaceFileDownloadUrl(
  connection: Pick<ConnectionHandle, 'privateResourceUrl'>,
  sessionId: SessionId,
  relativePath: string,
  target?: WorkspaceTransferTarget,
): string {
  return buildApiRouteUrl(
    'api/workspaceFiles.download',
    sessionId,
    { path: relativePath },
    connection,
    target,
  )
}

/**
 * Build an authenticated, runtime-addressed upload URL for one Workspace directory.
 * @param connection - active connection handle supplying principal pinning.
 * @param sessionId - owning Session id.
 * @param directory - Workspace-relative target directory (`'.'` for root).
 * @param name - requested single-segment filename.
 * @param target - optional multi-computer runtime target.
 * @returns relative URL ready for POST `application/octet-stream`.
 */
export function workspaceFileUploadUrl(
  connection: Pick<ConnectionHandle, 'privateResourceUrl'>,
  sessionId: SessionId,
  directory: string,
  name: string,
  target?: WorkspaceTransferTarget,
): string {
  return buildApiRouteUrl(
    'api/workspaceFiles.upload',
    sessionId,
    { directory, name },
    connection,
    target,
  )
}

/**
 * Trigger a browser download from an href URL using a detached anchor element.
 * @param url - same-origin or blob download URL.
 * @param fileName - optional suggested download filename.
 */
export function triggerBrowserDownload(url: string, fileName?: string): void {
  const authorize = browserExport
  if (authorize === undefined) { dispatchDownload(url, fileName); return }
  void authorize(fileName ?? 'download').then((allowed) => {
    if (allowed && browserExport === authorize) dispatchDownload(url, fileName)
  })
}

type BrowserExport = (name: string) => Promise<boolean>
let browserExport: BrowserExport | undefined

/** Install the active browser document's export admission. Native attachment routes have their own GET admission.
 * @param authorize - Ask the Gateway before creating a local file from already rendered content.
 * @returns A disposer for the originating document.
 */
export function bindBrowserExport(authorize: BrowserExport): () => void {
  browserExport = authorize
  return () => { if (browserExport === authorize) browserExport = undefined }
}

function dispatchDownload(url: string, fileName?: string): void {
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName ?? ''
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  document.body.append(anchor)
  try { anchor.click() } finally { anchor.remove() }
}

/**
 * Trigger a browser download for an in-memory Blob and release its object URL.
 * @param blob - payload to save locally.
 * @param fileName - suggested filename.
 */
export function downloadBlob(blob: Blob, fileName: string): void {
  const authorize = browserExport
  if (authorize === undefined) { saveBlob(blob, fileName); return }
  void authorize(fileName).then((allowed) => {
    if (allowed && browserExport === authorize) saveBlob(blob, fileName)
  })
}

function saveBlob(blob: Blob, fileName: string): void {
  const objectUrl = URL.createObjectURL(blob)
  try {
    dispatchDownload(objectUrl, fileName)
  } finally {
    setTimeout(() => { URL.revokeObjectURL(objectUrl) }, 60_000)
  }
}

/**
 * Sanitize an arbitrary title or label into a single safe download filename
 * ending with the requested extension.
 * @param raw - raw label or first text line.
 * @param fallback - fallback base name when `raw` produces no safe characters.
 * @param extension - extension without leading dot (e.g. `'md'`, `'txt'`).
 * @returns one safe single-segment filename.
 */
export function safeDownloadFilename(raw: string, fallback: string, extension: string): string {
  const cleaned = raw
    .replace(/^#+\s*/u, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/^\.+|\.+$/gu, '')
    .slice(0, 48)
    .trim()
  const base = cleaned === '' ? fallback : cleaned
  const suffix = `.${extension.replace(/^\.+/u, '')}`
  return base.toLowerCase().endsWith(suffix.toLowerCase()) ? base : `${base}${suffix}`
}

/**
 * Trigger a browser download for UTF-8 text content.
 * @param text - UTF-8 content to download.
 * @param fileName - suggested filename.
 * @param mediaType - MIME type; defaults to plain UTF-8 text.
 */
export function downloadTextFile(text: string, fileName: string, mediaType = 'text/plain; charset=utf-8'): void {
  downloadBlob(new Blob([text], { type: mediaType }), fileName)
}

interface BrowserDownloadOptions {
  readonly fileName?: string
  readonly signal?: AbortSignal
  readonly fetcher?: FetchLike
  readonly trigger?: (url: string, fileName?: string) => void
}

/**
 * Check the disposition token before passing a file to the browser or document library.
 * @param response - attachment endpoint response, including a HEAD preflight.
 * @returns whether the server supplied a downloadable file.
 */
export function isAttachmentResponse(response: Response): boolean {
  return response.ok && /^attachment\s*(?:;|$)/iu.test(response.headers.get('content-disposition') ?? '')
}

/**
 * Select the notice for a browser download. Each surface supplies its own localized copy.
 * @param outcome - result of attempting to start the download.
 * @returns the notice key for the requesting surface.
 */
export function browserDownloadNotice(
  outcome: WorkspaceFileDownloadOutcome,
): 'download.started' | 'download.denied' | 'download.missing' | 'download.failed' {
  if (outcome.ok) return 'download.started'
  if (outcome.status === 401 || outcome.status === 403) return 'download.denied'
  if (outcome.status === 404) return 'download.missing'
  return 'download.failed'
}

/**
 * Check the selected file without buffering its contents or opening a new tab.
 * The browser issues its own authorized GET. Success means dispatch, not completion.
 * @param resolveUrl - build the account-pinned, same-origin attachment URL once.
 * @param options - suggested name, request lifetime and browser adapters.
 * @returns whether the attachment was handed to the browser.
 */
export async function downloadBrowserFile(
  resolveUrl: () => string,
  options: BrowserDownloadOptions = {},
): Promise<WorkspaceFileDownloadOutcome> {
  const runFetch = options.fetcher ?? globalThis.fetch
  try {
    const url = resolveUrl()
    const response = await runFetch(url, {
      method: 'HEAD',
      mode: 'same-origin',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { accept: 'application/octet-stream' },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (!response.ok) {
      return { ok: false, status: response.status, message: `HTTP ${String(response.status)}` }
    }
    if (!isAttachmentResponse(response)) {
      return { ok: false, status: response.status, message: 'Download endpoint returned an unexpected response.' }
    }
    options.signal?.throwIfAborted()
    ;(options.trigger ?? dispatchDownload)(url, options.fileName)
    return { ok: true }
  } catch (error: unknown) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Download a file from its owning Session and Runtime, resolving browser keys before transfer.
 * @param connection - active connection handle.
 * @param sessionId - owning Session id.
 * @param relativePath - Workspace-relative file path.
 * @param options - optional runtime target, suggested filename, abort signal, and fetch/trigger overrides.
 * @returns structured download start outcome.
 */
export async function downloadWorkspaceFile(
  connection: Pick<ConnectionHandle, 'privateResourceUrl'>,
  sessionId: SessionId,
  relativePath: string,
  options: BrowserDownloadOptions & { readonly target?: WorkspaceTransferTarget } = {},
): Promise<WorkspaceFileDownloadOutcome> {
  return downloadBrowserFile(
    () => workspaceFileDownloadUrl(connection, sessionId, relativePath, options.target),
    { ...options, fileName: options.fileName ?? relativePath.split('/').at(-1) ?? 'download' },
  )
}

/**
 * Upload one browser File or Blob into a Session workspace directory.
 * @param connection - active connection handle.
 * @param sessionId - owning Session id.
 * @param directory - Workspace-relative directory (`'.'` for root).
 * @param file - browser File or Blob to upload.
 * @param options - optional filename override, runtime target, abort signal, and fetch override.
 * @returns stored Workspace file metadata from the Host.
 */
export async function uploadWorkspaceFile(
  connection: Pick<ConnectionHandle, 'privateResourceUrl'>,
  sessionId: SessionId,
  directory: string,
  file: Blob & { readonly name?: string },
  options: {
    readonly name?: string
    readonly target?: WorkspaceTransferTarget
    readonly signal?: AbortSignal
    readonly fetcher?: FetchLike
  } = {},
): Promise<WorkspaceFileUploadResult> {
  const name = options.name ?? file.name ?? 'upload.bin'
  const url = workspaceFileUploadUrl(connection, sessionId, directory, name, options.target)
  const runFetch = options.fetcher ?? globalThis.fetch
  const response = await runFetch(url, {
    method: 'POST',
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).trim()
    throw new Error(detail || `Upload failed (HTTP ${String(response.status)})`)
  }
  return await response.json() as WorkspaceFileUploadResult
}
