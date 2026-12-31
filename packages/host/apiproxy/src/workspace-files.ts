/** Session-authorized, relative-path Workspace file reads over the existing FS provider. */
import { createHash } from 'node:crypto'
import { OfficeSourceKey, OfficeKitError } from '@deepseek-ai/dsh-office-kit'
import { posix, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { environmentForAgent } from '@deepseek-ai/dsh-agent-preset-registry'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FileSystem, FsInfo, FsObservation, FsPathInspection, FsTarget, FsVersion } from '@deepseek-ai/dsh-fs'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { CollaborationError, collaborationRefusal } from '@deepseek-ai/dsh-collaboration'
import type { CollaborationAuthority } from '@deepseek-ai/dsh-collaboration'
import type { Session, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { HostFrame } from './api/events.ts'
import type { RpcError, RpcRequest, RpcResponse, RpcResult } from './api/rpc.ts'
import type { DownloadsApi, WorkspaceFileUploadResult } from './api/downloads.ts'
import type { WorkspaceFileEntry, WorkspaceFilesApi, WorkspaceFileStat } from './api/workspace-files.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Authorize a canonical provider path before Workspace metadata or content is read.
     * @mode serial
     * @param sessionId - Session whose Workspace bounds the request.
     * @param path - internal provider path; never emitted on the wire.
     */
    'workspace-files/authorize'(sessionId: SessionId, path: string): void | Promise<void>
  }
}

/** Default maximum bytes returned by one Workspace page or byte window. */
export const DEFAULT_WORKSPACE_FILE_MAX_BYTES = 2 * 1024 * 1024
/** Default maximum lines returned by one Workspace text page. */
export const DEFAULT_WORKSPACE_FILE_MAX_LINES = 5_000
/** Default maximum directory entries processed for one Workspace listing. */
export const DEFAULT_WORKSPACE_FILE_MAX_ENTRIES = 2_000

/** Default number of Client metadata records retained per runtime. */
export const DEFAULT_WORKSPACE_FILE_MAX_RESOURCES = 512
/** Default maximum bytes accepted by one Workspace file upload (50 MiB). */
export const DEFAULT_WORKSPACE_FILE_UPLOAD_MAX_BYTES = 50 * 1024 * 1024
/** Chunk size for streaming Workspace file downloads. */
const WORKSPACE_DOWNLOAD_CHUNK_BYTES = 256 * 1024
/** Maximum automatic collision suffixes (`name (1).ext` .. `name (999).ext`) tried during upload. */
const MAX_UPLOAD_NAME_ATTEMPTS = 1_000

const EXTENSION_MEDIA_TYPES: Readonly<Record<string, string>> = {
  css: 'text/css; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  diff: 'text/x-diff; charset=utf-8',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  gif: 'image/gif',
  gz: 'application/gzip',
  htm: 'text/html; charset=utf-8',
  html: 'text/html; charset=utf-8',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  js: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  jsx: 'text/javascript; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  ogg: 'audio/ogg',
  patch: 'text/x-diff; charset=utf-8',
  pdf: 'application/pdf',
  png: 'image/png',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  svg: 'image/svg+xml',
  tar: 'application/x-tar',
  ts: 'text/typescript; charset=utf-8',
  tsx: 'text/typescript; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  wav: 'audio/wav',
  webm: 'video/webm',
  webp: 'image/webp',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xml: 'application/xml; charset=utf-8',
  yaml: 'application/yaml; charset=utf-8',
  yml: 'application/yaml; charset=utf-8',
  zip: 'application/zip',
}

function mediaTypeForFilename(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  if (dot <= 0 || dot === fileName.length - 1) return 'application/octet-stream'
  return EXTENSION_MEDIA_TYPES[fileName.slice(dot + 1).toLowerCase()] ?? 'application/octet-stream'
}

function attachmentContentDisposition(fileName: string): string {
  const cleaned = fileName.replaceAll(/[\r\n\0]/gu, '_')
  const ascii = cleaned.replaceAll(/[^\x20-\x7e]/gu, '_').replaceAll(/[\\"]/gu, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(cleaned)}`
}

function validateUploadFileName(name: string): string {
  if (name.length === 0 || name.length > 255 || name === '.' || name === '..'
    || /[/\\\u0000-\u001f\u007f]/u.test(name)) {
    throw new FileFailure({
      code: 'bad-request',
      message: 'Upload filename must be a single valid file name.',
      details: { issues: [] },
    })
  }
  return name
}

function * candidateUploadNames(name: string): Generator<string> {
  yield name
  const dot = name.lastIndexOf('.')
  const hasExtension = dot > 0 && dot < name.length - 1
  const stem = hasExtension ? name.slice(0, dot) : name
  const ext = hasExtension ? name.slice(dot) : ''
  for (let index = 1; index < MAX_UPLOAD_NAME_ATTEMPTS; index += 1) {
    yield `${stem} (${String(index)})${ext}`
  }
}

function httpStatusForError(error: RpcError): number {
  switch (error.code) {
    case 'collaboration-forbidden':
    case 'ssh/forbidden':
    case 'workspace-file/outside-workspace':
      return 403
    case 'workspace-file/not-found':
    case 'workspace-file/unknown-session':
      return 404
    case 'workspace-file/too-large':
      return 413
    case 'workspace-file/stale-version':
      return 409
    case 'cancelled':
      return 499
    case 'workspace-file/not-directory':
    case 'workspace-file/not-regular-file':
    case 'workspace-file/unsupported-address':
    case 'bad-request':
      return 400
    default:
      return 500
  }
}

async function readBoundedUploadBytes(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  sessionId: SessionId,
  path: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (body === null) return new Uint8Array(0)
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > maxBytes) {
        await Promise.allSettled([reader.cancel()])
        throw new FileFailure({
          code: 'workspace-file/too-large',
          message: `Uploaded file exceeds the ${String(maxBytes)} byte limit.`,
          details: { sessionId, path, limit: maxBytes },
        })
      }
      chunks.push(next.value)
    }
  } finally {
    reader.releaseLock()
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

type FileFailureCode = 'workspace-file/not-found' | 'workspace-file/outside-workspace'
  | 'workspace-file/not-directory' | 'workspace-file/not-regular-file' | 'workspace-file/not-text'
  | 'workspace-file/stale-version'

const FILE_FAILURE_MESSAGES: Record<FileFailureCode, string> = {
  'workspace-file/not-found': 'Workspace file was not found.',
  'workspace-file/outside-workspace': 'The path is outside the Session workspace or uses a symbolic link.',
  'workspace-file/not-directory': 'The Workspace path is not a directory.',
  'workspace-file/not-regular-file': 'The Workspace path is not a regular file.',
  'workspace-file/not-text': 'This file cannot be previewed as UTF-8 text. Use a byte window instead.',
  'workspace-file/stale-version': 'The file changed while reading. Reload its metadata and retry.',
}

const PATH_INSPECTION_FAILURES: Record<Exclude<FsPathInspection['kind'], 'found'>, FileFailureCode> = {
  missing: 'workspace-file/not-found',
  symlink: 'workspace-file/outside-workspace',
  'not-directory': 'workspace-file/not-directory',
}

class FileFailure extends Error {
  constructor(readonly error: RpcError) { super(error.message) }
}

function refuse(code: FileFailureCode, sessionId: SessionId, path: string): never {
  throw new FileFailure({ code, message: FILE_FAILURE_MESSAGES[code], details: { sessionId, path } })
}

function unsupportedAddress(sessionId: SessionId): never {
  throw new FileFailure({ code: 'workspace-file/unsupported-address', message: 'Use a Workspace-relative file address.', details: { sessionId } })
}

function relativePath(input: string, sessionId: SessionId): string {
  // Both path grammars are checked because the browser and provider can run on different OSes.
  if (posix.isAbsolute(input) || win32.isAbsolute(input) || /^[A-Za-z]:|^[A-Za-z][\w+.-]*:/u.test(input)
    || input.includes('\0') || input.length > 4096) {
    unsupportedAddress(sessionId)
  }
  const segments = input.replaceAll('\\', '/').split('/')
  if (segments.includes('..')) refuse('workspace-file/outside-workspace', sessionId, '.')
  return segments.filter(part => part !== '' && part !== '.').join('/') || '.'
}

function workspaceMediaPath(cwd: string, path: string, sessionId: SessionId): string {
  const grammar = /^[A-Za-z]:[/\\]|^\\\\/u.test(cwd) ? win32 : posix
  if (path.length > 4096 || path.includes('\0') || !grammar.isAbsolute(path)
    || path.split(grammar === win32 ? /[/\\]/u : '/').includes('..')) {
    refuse('workspace-file/outside-workspace', sessionId, '.')
  }
  const relative = grammar.relative(cwd, path)
  if (grammar === win32) return relativePath(relative, sessionId)
  if (relative.split('/').includes('..')) refuse('workspace-file/outside-workspace', sessionId, '.')
  return relative || '.'
}

/**
 * Encode provider freshness without exposing provider-specific identity fields.
 * @param version - provider token.
 * @returns opaque wire token.
 */
function wireVersion(version: FsVersion): string {
  return createHash('sha256').update(version).digest('hex')
}

/** Maximum parallel directory-entry metadata reads per Workspace file listing by default. */
export const DEFAULT_WORKSPACE_FILE_STAT_CONCURRENCY = 32

interface Limits { maxBytes: number; maxLines: number; maxEntries: number; statConcurrency: number; maxUploadBytes: number }
interface ReadOptions {
  maxBytes: number | undefined
  maxLines: number | undefined
  maxEntries: number | undefined
  statConcurrency?: number | undefined
  maxUploadBytes?: number | undefined
  authorize(sessionId: SessionId, mode?: 'read' | 'write'): Promise<{ authority: CollaborationAuthority | undefined } | { error: RpcError }>
  validateRoot(cwd: string, authority: CollaborationAuthority | undefined): Promise<string>
  principalSignal(signal: AbortSignal, authority: CollaborationAuthority | undefined): AbortSignal
  /**
   * Resolve a session's live Agent — resuming a cold one — for sessions whose
   * durable SSH binding puts the workspace behind a realm filesystem only the
   * mounted composition can reach. Resuming re-runs the caller's SSH
   * admission inside the agent setup, so a cold read cannot bypass the grant
   * check. Sessions without a binding never consult it.
   * @param sessionId - the Session whose workspace is being read.
   * @returns the Agent carrying the realm mount, or its caller-facing refusal.
   */
  agent?(sessionId: SessionId): Promise<{ agent: Agent } | { error: RpcError }>
}
interface LocatedFile {
  fs: FileSystem
  cwd: string
  root: FsTarget
  target: FsTarget
  info: FsInfo
  path: string
  sessionId: SessionId
}

function bound(value: number | undefined, maximum: number, sessionId: SessionId, path: string): number {
  const resolved = value ?? maximum
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > maximum) {
    throw new FileFailure({ code: 'workspace-file/too-large', message: `The requested window must be within 1..${String(maximum)}.`, details: { sessionId, path, limit: maximum } })
  }
  return resolved
}

async function headerOf(ctx: Context, sessionId: SessionId, signal: AbortSignal): Promise<SessionHeader | undefined> {
  return ctx.sessions.get(sessionId)?.header ?? await ctx.get('sessionPersistence')?.readHeader(sessionId, signal)
}

async function locate(
  ctx: Context, fs: FileSystem, cwd: string, path: string, sessionId: SessionId, signal: AbortSignal, literal: boolean,
): Promise<LocatedFile> {
  const lookupPath = literal ? `./${path}` : path
  const root = await fs.resolve('.', { cwd, signal })
  const target = await fs.resolve(lookupPath, { cwd, signal })
  if (!fs.contains(root, target)) refuse('workspace-file/outside-workspace', sessionId, path)
  await ctx.serial('workspace-files/authorize', sessionId, fs.processPath(target))
  const inspection = await fs.inspectPath(target, lookupPath, cwd, signal)
  if (inspection.kind === 'symlink') {
    // Each directory link must stay inside the same authorized root. A file link
    // remains opaque. Reads below use the original resolved target, never the alias.
    let prefix = '.'
    for (const segment of path.split('/')) {
      prefix += '/' + segment
      const info = await fs.lstat(prefix, { cwd }, signal)
      if (info === undefined) refuse('workspace-file/not-found', sessionId, path)
      if (info.type !== 'symlink') continue
      const directory = await fs.resolve(prefix, { cwd, signal })
      if (!fs.contains(root, directory)) refuse('workspace-file/outside-workspace', sessionId, path)
      await ctx.serial('workspace-files/authorize', sessionId, fs.processPath(directory))
      if ((await fs.stat(directory, signal))?.type !== 'directory') refuse('workspace-file/outside-workspace', sessionId, path)
    }
    const canonical = fs.processPath(target)
    const base = fs.processPath(root)
    const normalized = (/^[A-Za-z]:|^\\\\/u.test(base) ? win32 : posix).relative(base, canonical).replaceAll('\\', '/')
    const verified = await fs.inspectPath(target, normalized ? './' + normalized : '.', base, signal)
    if (verified.kind !== 'found') refuse(PATH_INSPECTION_FAILURES[verified.kind], sessionId, path)
    return { fs, cwd, root, target, info: verified.info, path, sessionId }
  }
  if (inspection.kind !== 'found') refuse(PATH_INSPECTION_FAILURES[inspection.kind], sessionId, path)
  return { fs, cwd, root, target, info: inspection.info, path, sessionId }
}

function metadata(file: LocatedFile): WorkspaceFileStat {
  if (file.info.type === 'other') refuse('workspace-file/not-regular-file', file.sessionId, file.path)
  return { path: file.path, type: file.info.type, version: wireVersion(file.info.version),
    ...(file.info.type !== 'file' || file.info.size === undefined ? {} : { bytes: file.info.size }) }
}

function readFailure(error: unknown, sessionId: SessionId, path: string, signal: AbortSignal, maxBytes: number): RpcError {
  if (signal.aborted || (error instanceof FsError && error.code === 'FS_ABORTED')) {
    return { code: 'cancelled', message: 'Workspace file operation was cancelled.', details: {} }
  }
  if (error instanceof FileFailure) return error.error
  if (error instanceof OfficeKitError) return { code: 'document-error', message: 'Office preview conversion failed.', details: { reason: error.code } }
  // A realm-boundary admission failure (a thrown RemoteError escaping the
  // agent resolver) keeps its wire code so callers can tell denial from
  // failure. 'ssh/forbidden' lives in dsh-ssh's RemoteErrorDetailsMap
  // augmentation, which this package does not import — widen to string.
  const remote = remoteErrorOf(error)
  const remoteCode: string | undefined = remote?.code
  if (remoteCode === 'ssh/forbidden' && remote !== undefined) {
    return { code: 'ssh/forbidden', message: remote.message, details: {} }
  }
  if (error instanceof CollaborationError) return collaborationRefusal(error, 'read', sessionId)
  if (error instanceof FsError) {
    if (error.code === 'FS_PERMISSION_DENIED' || error.code === 'FS_SANDBOX_DENIED') return { code: 'collaboration-forbidden', message: 'Workspace file access is not permitted.', details: { sessionId, action: 'read', reason: 'forbidden' } }
    const codes: Partial<Record<FsError['code'], FileFailureCode>> = {
      FS_NOT_FOUND: 'workspace-file/not-found', FS_NOT_DIRECTORY: 'workspace-file/not-directory',
      FS_NOT_REGULAR_FILE: 'workspace-file/not-regular-file', FS_NOT_TEXT: 'workspace-file/not-text',
      FS_STALE_VERSION: 'workspace-file/stale-version',
    }
    if (error.code === 'FS_TOO_LARGE') return { code: 'workspace-file/too-large', message: 'Workspace file exceeds the requested byte limit.', details: { sessionId, path, limit: maxBytes } }
    const code = codes[error.code]
    if (code !== undefined) return { code, message: FILE_FAILURE_MESSAGES[code], details: { sessionId, path } }
  }
  // Provider diagnostics may include absolute paths or credentials; only the error category crosses RPC.
  return { code: 'internal', message: 'Workspace file operation failed. Retry after checking the workspace provider.', details: {} }
}

/**
 * Create the file domain owned by the ApiProxy Cordis plugin.
 * @param ctx - Host services and lifetime.
 * @param options - validated limits, current-principal authorization, and project root policy.
 * @returns unary methods using the existing RPC error and cancellation behavior.
 */
export function createWorkspaceFilesApi(ctx: Context, options: ReadOptions):
WorkspaceFilesApi & {
  readMedia: NonNullable<DownloadsApi['workspaceMedia']>
  downloadFile: NonNullable<DownloadsApi['workspaceFile']>
  uploadFile: NonNullable<DownloadsApi['workspaceFileUpload']>
} {
  const limits: Limits = {
    maxBytes: options.maxBytes ?? DEFAULT_WORKSPACE_FILE_MAX_BYTES,
    maxLines: options.maxLines ?? DEFAULT_WORKSPACE_FILE_MAX_LINES,
    maxEntries: options.maxEntries ?? DEFAULT_WORKSPACE_FILE_MAX_ENTRIES,
    statConcurrency: options.statConcurrency ?? DEFAULT_WORKSPACE_FILE_STAT_CONCURRENCY,
    maxUploadBytes: options.maxUploadBytes ?? DEFAULT_WORKSPACE_FILE_UPLOAD_MAX_BYTES,
  }
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1 || value >= Number.MAX_SAFE_INTEGER) throw new RangeError(`workspaceFiles: ${name} must be a positive safe integer below MAX_SAFE_INTEGER`)
  }
  const lifetime = new AbortController()
  const pending = new Set<Promise<unknown>>()
  ctx.effect(() => async () => {
    lifetime.abort()
    await Promise.allSettled([...pending])
  }, 'apiproxy: Workspace file reads')

  async function resolveWorkspaceContext(
    sessionId: SessionId,
    mode: 'read' | 'write',
    baseSignal: AbortSignal,
    onSignal: (signal: AbortSignal) => void,
  ): Promise<
    | { authority: CollaborationAuthority | undefined; signal: AbortSignal; fs: FileSystem; cwd: string; headerCwd: string }
    | { error: RpcError }
  > {
    baseSignal.throwIfAborted()
    const authorized = await options.authorize(sessionId, mode)
    if ('error' in authorized) return { error: authorized.error }
    const signal = options.principalSignal(baseSignal, authorized.authority)
    onSignal(signal)
    signal.throwIfAborted()
    const header = await headerOf(ctx, sessionId, signal)
    if (header?.cwd === undefined) throw new FileFailure({ code: 'workspace-file/unknown-session', message: 'Session workspace is unavailable.', details: { sessionId } })
    let fs: FileSystem
    let cwd: string
    if (header.sshTarget === undefined) {
      const host = ctx.get('fs')
      if (host === undefined) throw new Error('FS unavailable')
      fs = host
      cwd = await options.validateRoot(header.cwd, authorized.authority)
    } else {
      // The workspace lives on the session's remote execution realm. Reads
      // reach it through the session's mounted agent — a cold session
      // resumes first, re-running this caller's SSH admission — and the
      // realm provider's own resolve/contains enforce the remote boundary,
      // so the host project-root check does not apply to a remote cwd.
      if (options.agent === undefined) {
        throw new FileFailure({ code: 'workspace-file/unknown-session', message: 'Session workspace is unavailable.', details: { sessionId } })
      }
      const found = await options.agent(sessionId)
      if ('error' in found) return { error: found.error }
      const remote = environmentForAgent(ctx, found.agent, 'fs')
      if (remote === undefined) throw new Error('SSH-bound session has no realm filesystem')
      fs = remote
      cwd = header.cwd
    }
    return { authority: authorized.authority, signal, fs, cwd, headerCwd: header.cwd }
  }

  function resolveLiteralEntry(input: string, path: string, cwd: string, sessionId: SessionId): boolean {
    const localEntry = /^[A-Za-z][\w+.-]*:/u.test(path)
    if (localEntry && (!cwd.startsWith('/') || input !== `./${path}` || !/^[A-Za-z][\w+.-]*:[^/]/u.test(path))) {
      unsupportedAddress(sessionId)
    }
    return localEntry
  }

  async function read<T>(sessionId: SessionId, input: string, external: AbortSignal | undefined,
    operation: (file: LocatedFile, signal: AbortSignal) => Promise<T>,
    fromCwd?: typeof workspaceMediaPath, maxBytes = limits.maxBytes): Promise<RpcResult<T>> {
    const completed = new AbortController()
    let signal = AbortSignal.any([lifetime.signal, completed.signal, ...external === undefined ? [] : [external]])
    let path = '.'
    const work = (async (): Promise<RpcResult<T>> => {
      try {
        if (fromCwd === undefined) path = relativePath(input, sessionId)
        const resolved = await resolveWorkspaceContext(sessionId, 'read', signal, (next) => { signal = next })
        if ('error' in resolved) return { ok: false, error: resolved.error }
        const { authority, fs, cwd, headerCwd } = resolved
        if (fromCwd !== undefined) path = fromCwd(headerCwd, input, sessionId)
        const literal = fromCwd !== undefined || resolveLiteralEntry(input, path, cwd, sessionId)
        const file = await locate(ctx, fs, cwd, path, sessionId, signal, literal)
        const value = await operation(file, signal)
        const current = await locate(ctx, fs, cwd, path, sessionId, signal, literal)
        if (current.target.targetKey !== file.target.targetKey || current.info.version !== file.info.version) refuse('workspace-file/stale-version', sessionId, path)
        // Access may be revoked while provider I/O is in flight. No bytes are returned until this recheck succeeds.
        if (authority !== undefined) {
          try { await authority.authorize(sessionId, 'read') } catch (error: unknown) {
            return { ok: false, error: collaborationRefusal(error, 'read', sessionId) }
          }
        }
        signal.throwIfAborted()
        return { ok: true, value }
      } catch (error: unknown) {
        return { ok: false, error: readFailure(error, sessionId, path, signal, maxBytes) }
      }
    })()
    pending.add(work)
    try { return await work } finally { completed.abort(); pending.delete(work) }
  }

  async function downloadFile(
    request: { sessionId: SessionId; path: string; head?: boolean },
    external: AbortSignal,
  ): Promise<Response> {
    const { sessionId, path: input, head = false } = request
    let signal = AbortSignal.any([lifetime.signal, external])
    let path = '.'
    const setup = (async (): Promise<Response> => {
      try {
        path = relativePath(input, sessionId)
        const resolved = await resolveWorkspaceContext(sessionId, 'read', signal, (next) => { signal = next })
        if ('error' in resolved) {
          return new Response(head ? null : resolved.error.message, { status: httpStatusForError(resolved.error) })
        }
        const { authority, fs, cwd } = resolved
        const literal = resolveLiteralEntry(input, path, cwd, sessionId)
        const file = await locate(ctx, fs, cwd, path, sessionId, signal, literal)
        if (file.info.type !== 'file') refuse('workspace-file/not-regular-file', sessionId, file.path)
        if (authority !== undefined) await authority.authorize(sessionId, 'read')
        signal.throwIfAborted()
        const fileName = posix.basename(file.path)
        const headers = new Headers({
          'content-type': mediaTypeForFilename(fileName),
          'content-disposition': attachmentContentDisposition(fileName),
          'x-dsh-workspace-source': createHash('sha256').update(JSON.stringify([cwd, file.target.targetKey])).digest('hex'),
          'x-dsh-workspace-version': wireVersion(file.info.version),
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
          ...(file.info.size === undefined ? {} : { 'content-length': String(file.info.size) }),
        })
        if (head) return new Response(null, { status: 200, headers })
        const chunkSize = Math.min(WORKSPACE_DOWNLOAD_CHUNK_BYTES, limits.maxBytes)
        const streamCancel = new AbortController()
        const streamSignal = AbortSignal.any([signal, streamCancel.signal])
        const streamDone = Promise.withResolvers<undefined>()
        pending.add(streamDone.promise)
        const finishStream = (): void => {
          pending.delete(streamDone.promise)
          streamDone.resolve(undefined)
        }
        let offset = 0
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              streamSignal.throwIfAborted()
              if (file.info.size !== undefined && offset >= file.info.size) {
                controller.close()
                finishStream()
                return
              }
              const chunk = await file.fs.readByteRange(
                file.target,
                { offset, length: chunkSize, expectedVersion: file.info.version },
                streamSignal,
              )
              if (chunk.byteLength === 0) {
                controller.close()
                finishStream()
                return
              }
              offset += chunk.byteLength
              controller.enqueue(chunk)
              if (chunk.byteLength < chunkSize || (file.info.size !== undefined && offset >= file.info.size)) {
                controller.close()
                finishStream()
              }
            } catch (error: unknown) {
              finishStream()
              controller.error(error)
            }
          },
          cancel() {
            streamCancel.abort()
            finishStream()
          },
        })
        return new Response(body, { status: 200, headers })
      } catch (error: unknown) {
        const failure = readFailure(error, sessionId, path, signal, limits.maxBytes)
        return new Response(head ? null : failure.message, { status: httpStatusForError(failure) })
      }
    })()
    pending.add(setup)
    try { return await setup } finally { pending.delete(setup) }
  }

  async function uploadFile(
    request: {
      sessionId: SessionId
      directory: string
      name: string
      body: ReadableStream<Uint8Array> | null
      contentLength?: number
    },
    external: AbortSignal,
  ): Promise<Response> {
    const { sessionId, directory: dirInput, name, body, contentLength } = request
    const completed = new AbortController()
    let signal = AbortSignal.any([lifetime.signal, completed.signal, external])
    let path = '.'
    const work = (async (): Promise<Response> => {
      try {
        if (contentLength !== undefined && contentLength > limits.maxUploadBytes) {
          throw new FileFailure({
            code: 'workspace-file/too-large',
            message: `Uploaded file exceeds the ${String(limits.maxUploadBytes)} byte limit.`,
            details: { sessionId, path, limit: limits.maxUploadBytes },
          })
        }
        const validName = validateUploadFileName(name)
        path = relativePath(dirInput, sessionId)
        const resolved = await resolveWorkspaceContext(sessionId, 'write', signal, (next) => { signal = next })
        if ('error' in resolved) {
          return new Response(resolved.error.message, { status: httpStatusForError(resolved.error) })
        }
        const { authority, fs, cwd } = resolved
        const dir = await locate(ctx, fs, cwd, path, sessionId, signal, false)
        if (dir.info.type !== 'directory') refuse('workspace-file/not-directory', sessionId, dir.path)
        const bytes = await readBoundedUploadBytes(body, limits.maxUploadBytes, sessionId, dir.path, signal)
        if (authority !== undefined) {
          try { await authority.authorize(sessionId, 'write') } catch (error: unknown) {
            const refusal = collaborationRefusal(error, 'write', sessionId)
            return new Response(refusal.message, { status: httpStatusForError(refusal) })
          }
        }
        signal.throwIfAborted()
        for (const candidate of candidateUploadNames(validName)) {
          const rel = dir.path === '.' ? candidate : `${dir.path}/${candidate}`
          const target = await fs.resolve(`./${rel}`, { cwd, signal })
          if (!fs.contains(dir.root, target)) refuse('workspace-file/outside-workspace', sessionId, rel)
          await ctx.serial('workspace-files/authorize', sessionId, fs.processPath(target))
          const existing = await fs.lstat(rel, { cwd }, signal)
          if (existing !== undefined) continue
          try {
            const outcome = await fs.writeBytes(target, bytes, { kind: 'createIfAbsent' }, signal)
            const agent = ctx.get('agents')?.get(sessionId)
            if (agent !== undefined) {
              ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, { agent })
            }
            const payload: WorkspaceFileUploadResult = {
              path: rel,
              name: candidate,
              bytes: bytes.byteLength,
              version: wireVersion(outcome.version),
            }
            return Response.json(payload, { status: 201, headers: { 'cache-control': 'no-store' } })
          } catch (error: unknown) {
            if (error instanceof FsError && (error.code === 'FS_NOT_OBSERVED' || error.code === 'FS_NOT_REGULAR_FILE')) {
              continue
            }
            throw error
          }
        }
        return new Response('A unique filename could not be allocated in this directory.', { status: 409 })
      } catch (error: unknown) {
        const failure = readFailure(error, sessionId, path, signal, limits.maxUploadBytes)
        return new Response(failure.message, { status: httpStatusForError(failure) })
      }
    })()
    pending.add(work)
    try { return await work } finally { completed.abort(); pending.delete(work) }
  }

  async function unary<T>(request: RpcRequest<{ sessionId: SessionId; path?: string }>, signal: AbortSignal | undefined,
    operation: (file: LocatedFile, signal: AbortSignal) => Promise<T>): Promise<RpcResponse<T>> {
    const { sessionId, path = '.' } = request.payload
    return { rpcId: request.rpcId, result: await read(sessionId, path, signal, operation) }
  }

  return {
    downloadFile,
    uploadFile,
    readMedia: ({ sessionId, path, head, maxBytes }, signal) => read(sessionId, path, signal, async (file, abort) => {
      if (file.info.type !== 'file') refuse('workspace-file/not-regular-file', sessionId, file.path)
      const size = file.info.size
      const target = { path: file.path, ...(size === undefined ? {} : { size }) }
      if (size !== undefined && size > maxBytes) {
        throw new FsError('Workspace preview exceeds the byte limit.', 'FS_TOO_LARGE')
      }
      if (head) return target
      const bytes = await file.fs.readByteRange(file.target, {
        offset: 0, length: size ?? maxBytes + 1, expectedVersion: file.info.version,
      }, abort)
      if (bytes.byteLength > maxBytes) throw new FsError('Workspace preview exceeds the byte limit.', 'FS_TOO_LARGE')
      return { ...target, bytes }
    }, workspaceMediaPath, maxBytes),
    renderOffice: (request, signal) => unary(request, signal, async (file, abort) => {
      if (file.info.type !== 'file') refuse('workspace-file/not-regular-file', file.sessionId, file.path)
      const version = wireVersion(file.info.version)
      if (request.payload.version !== undefined && request.payload.version !== version) refuse('workspace-file/stale-version', file.sessionId, file.path)
      const extension = file.path.split('.').at(-1)?.toLowerCase()
      if (extension !== 'doc' && extension !== 'docx' && extension !== 'xls' && extension !== 'xlsx'
        && extension !== 'ppt' && extension !== 'pptx') throw new OfficeKitError('unsupported-format', 'Unsupported Office document extension.')
      const converter = ctx.get('officeKit')
      if (converter === undefined) throw new OfficeKitError('unavailable', 'Office conversion is not mounted on this runtime.')
      // Content authorization precedes even a cache hit; metadata visibility alone is insufficient.
      await file.fs.readByteRange(file.target, { offset: 0, length: 1, expectedVersion: file.info.version }, abort)
      const result = await converter.convert({ extension, priority: request.payload.priority ?? 'foreground', source: {
        key: OfficeSourceKey(JSON.stringify([file.sessionId, file.target.targetKey])), version,
        ...(file.info.size === undefined ? {} : { bytes: file.info.size }),
        read: async (upstream, maxBytes) => {
          const bytes = new Uint8Array(maxBytes + 1)
          let offset = 0
          while (offset < bytes.length) {
            upstream.throwIfAborted()
            const length = Math.min(limits.maxBytes, bytes.length - offset)
            const part = await file.fs.readByteRange(file.target, { offset, length, expectedVersion: file.info.version }, upstream)
            bytes.set(part, offset)
            offset += part.length
            if (part.length < length) break
          }
          upstream.throwIfAborted()
          return { bytes: bytes.subarray(0, offset), version }
        },
      } }, abort)
      return { path: file.path, version, bytes: Buffer.from(result.pdf).toString('base64'),
        missingFonts: result.missingFonts, generation: result.generation }
    }),
    list: (request, signal) => unary(request, signal, async (file, abort) => {
      if (file.info.type !== 'directory') refuse('workspace-file/not-directory', file.sessionId, file.path)
      const limit = bound(request.payload.maxEntries, limits.maxEntries, file.sessionId, file.path)
      const children = await file.fs.listDir(file.target, abort, limit + 1)
      const candidates: Array<{ name: string; path: string; target: FsTarget }> = []
      for (const child of children.slice(0, limit)) {
        if (child.name === '.' || child.name === '..' || /[\\/\0]/u.test(child.name)) continue
        if (!file.fs.contains(file.root, child.target)) continue
        candidates.push({
          name: child.name,
          target: child.target,
          path: file.path === '.' ? child.name : `${file.path}/${child.name}`,
        })
      }
      const results = new Array<WorkspaceFileEntry | undefined>(candidates.length)
      let cursor = 0
      const failure = new AbortController()
      const signal = AbortSignal.any([abort, failure.signal])
      const workers = Array.from({ length: Math.min(limits.statConcurrency, candidates.length) }, async () => {
        while (cursor < candidates.length) {
          signal.throwIfAborted()
          const index = cursor++
          const item = candidates[index]
          /* v8 ignore next -- index stays within candidates.length by the loop guard */
          if (item === undefined) break
          try {
            await ctx.serial('workspace-files/authorize', file.sessionId, file.fs.processPath(item.target))
          } catch (error: unknown) {
            const denial = readFailure(error, file.sessionId, item.path, signal, limits.maxBytes)
            if (denial.code === 'collaboration-forbidden' && denial.details.reason === 'forbidden') continue
            throw error
          }
          let info = await file.fs.lstat(item.path, { cwd: file.cwd }, signal)
          if (info === undefined || info.type === 'other') continue
          if (info.type === 'symlink') {
            const target = await file.fs.resolve('./' + item.path, { cwd: file.cwd, signal })
            if (!file.fs.contains(file.root, target) || file.fs.contains(target, file.target)) continue
            try {
              await ctx.serial('workspace-files/authorize', file.sessionId, file.fs.processPath(target))
            } catch (error: unknown) {
              const denial = readFailure(error, file.sessionId, item.path, signal, limits.maxBytes)
              if (denial.code === 'collaboration-forbidden' && denial.details.reason === 'forbidden') continue
              throw error
            }
            info = await file.fs.stat(target, signal)
            if (info?.type !== 'directory') continue
          }
          results[index] = {
            name: item.name,
            path: item.path,
            type: info.type,
            version: wireVersion(info.version),
            ...(info.type !== 'file' || info.size === undefined ? {} : { bytes: info.size }),
          }
        }
      })
      try {
        await Promise.all(workers)
      } catch (error) {
        failure.abort(error)
        await Promise.allSettled(workers)
        throw error
      }
      const entries = results.filter((entry): entry is WorkspaceFileEntry => entry !== undefined)
      return { path: file.path, entries, truncated: children.length > limit }
    }),
    stat: (request, signal) => unary(request, signal, file => Promise.resolve(metadata(file))),
    read: (request, signal) => unary(request, signal, async (file, abort) => {
      if (file.info.type !== 'file') refuse('workspace-file/not-regular-file', file.sessionId, file.path)
      const offset = request.payload.offset ?? 1
      if (!Number.isSafeInteger(offset) || offset < 1) throw new FileFailure({ code: 'bad-request', message: 'Text offsets start at line 1.', details: { issues: [] } })
      const limit = bound(request.payload.limit, limits.maxLines, file.sessionId, file.path)
      if (request.payload.version !== undefined && request.payload.version !== wireVersion(file.info.version)) refuse('workspace-file/stale-version', file.sessionId, file.path)
      const parts: string[] = []
      let line = 1
      let bytes = 0
      let eof = true
      const stream = await file.fs.streamText(file.target, abort, file.info.version)
      outer: for await (const chunk of stream) {
        abort.throwIfAborted()
        let start = 0
        while (start < chunk.length) {
          // Only text after the requested lines proves another page exists.
          if (line - offset >= limit) { eof = false; break outer }
          const newline = chunk.indexOf('\n', start)
          const end = newline < 0 ? chunk.length : newline + 1
          if (line >= offset) {
            const part = chunk.slice(start, end)
            if (part.includes('\0')) refuse('workspace-file/not-text', file.sessionId, file.path)
            bytes += Buffer.byteLength(part)
            if (bytes > limits.maxBytes) throw new FileFailure({ code: 'workspace-file/too-large', message: 'Workspace text page exceeds its byte limit.', details: { sessionId: file.sessionId, path: file.path, limit: limits.maxBytes } })
            parts.push(part)
          }
          start = end
          if (newline >= 0) line += 1
        }
      }
      return { path: file.path, offset, limit, text: parts.join(''), eof, version: wireVersion(file.info.version) }
    }),
    readBytes: (request, signal) => unary(request, signal, async (file, abort) => {
      if (file.info.type !== 'file') refuse('workspace-file/not-regular-file', file.sessionId, file.path)
      const offset = request.payload.offset ?? 0
      if (!Number.isSafeInteger(offset) || offset < 0) throw new FileFailure({ code: 'bad-request', message: 'Byte offsets start at 0.', details: { issues: [] } })
      const length = bound(request.payload.length, limits.maxBytes, file.sessionId, file.path)
      if (request.payload.version !== undefined && request.payload.version !== wireVersion(file.info.version)) refuse('workspace-file/stale-version', file.sessionId, file.path)
      const maxFileBytes = request.payload.maxFileBytes
      if (maxFileBytes !== undefined && file.info.size !== undefined && file.info.size > maxFileBytes) {
        throw new FileFailure({ code: 'workspace-file/too-large', message: 'Workspace file exceeds the preview byte limit',
          details: { sessionId: file.sessionId, path: file.path, limit: maxFileBytes } })
      }
      const bytes = await file.fs.readByteRange(file.target, { offset, length, expectedVersion: file.info.version }, abort)
      return { path: file.path, offset, bytes: Buffer.from(bytes).toString('base64'),
        eof: file.info.size === undefined ? bytes.length < length : offset >= file.info.size - bytes.length,
        version: wireVersion(file.info.version) }
    }),
  }
}

type FileChange = Extract<HostFrame, { type: 'host/workspace-file-changed' }>
interface ChangeOptions {
  authority: CollaborationAuthority | undefined
  signal: AbortSignal
  publish(change: FileChange): void
  fail(error: unknown): void
  validateRoot(cwd: string, authority: CollaborationAuthority | undefined): Promise<string>
}

/**
 * Forward Agent observations through one bounded, coalescing Host-stream queue.
 * Every drained frame re-runs `readableSessionIds` and `authorize`, so access
 * committed by any Gateway instance converges within one coalesced batch —
 * no cross-process invalidation bus.
 * @param ctx - current Host plugin context.
 * @param options - stream authority, lifetime, and publication callbacks.
 * @returns disposer that removes the listener synchronously and settles once in-flight drain work finishes.
 */
export function subscribeWorkspaceFileChanges(ctx: Context, options: ChangeOptions): () => Promise<void> {
  const lifetime = new AbortController()
  const signal = AbortSignal.any([lifetime.signal, options.signal])
  const pending = new Map<string, { session: Session; agentCtx: Context | undefined; target: FsTarget; observation: FsObservation }>()
  let draining = false
  let activeDrain: Promise<void> | undefined
  const drain = (): void => {
    if (draining) return
    draining = true
    activeDrain = (async () => {
      try {
        while (pending.size > 0 && !signal.aborted) {
          /* v8 ignore next -- Map.size > 0 and its iterator are one synchronous invariant. */
          const first = pending.entries().next().value
          /* v8 ignore next -- the non-empty Map cannot yield no first entry. */
          if (first === undefined) break
          const [key, { session, agentCtx, target, observation }] = first
          pending.delete(key)
          if (ctx.sessions.get(session.id) !== session || session.header.cwd === undefined) continue
          if (options.authority !== undefined) {
            const readable = await options.authority.readableSessionIds([session.id])
            signal.throwIfAborted()
            if (!readable.has(session.id)) continue
          }
          // An SSH-bound session's observations arrive from its realm provider
          // under the emitting agent's mount; the host filesystem cannot compare
          // remote targets, so no realm fs means the frame is dropped, never
          // checked against host paths.
          const fs = session.header.sshTarget === undefined
            ? ctx.get('fs')
            : agentCtx === undefined ? undefined : environmentForAgent(ctx, { ctx: agentCtx }, 'fs')
          if (fs === undefined) continue
          const cwd = session.header.sshTarget === undefined
            ? await options.validateRoot(session.header.cwd, options.authority)
            : session.header.cwd
          signal.throwIfAborted()
          const root = await fs.resolve('.', { cwd, signal })
          signal.throwIfAborted()
          if (!fs.contains(root, target)) continue
          const base = fs.processPath(root)
          /* v8 ignore next -- coverage runs on one host spelling; the cross-platform path form is exercised by the specs */
          const path = (/^[A-Za-z]:|^\\\\/u.test(base) ? win32 : posix).relative(base, fs.processPath(target)).replaceAll('\\', '/')
          if (path === '' || path.startsWith('../')) continue
          await ctx.serial('workspace-files/authorize', session.id, fs.processPath(target))
          signal.throwIfAborted()
          if (options.authority !== undefined) await options.authority.authorize(session.id, 'read')
          signal.throwIfAborted()
          options.publish({ type: 'host/workspace-file-changed', sessionId: session.id, path,
            present: observation.kind === 'present', ...(observation.kind === 'present' ? { version: wireVersion(observation.version) } : {}) })
        }
      } catch (error: unknown) {
        if (!signal.aborted) options.fail(error)
        pending.clear()
        lifetime.abort()
      } finally {
        draining = false
        activeDrain = undefined
      }
    })()
  }
  const stop = ctx.on('fs/observed', (target, observation, actor) => {
    if (signal.aborted || actor === undefined) return
    const subject: { agent?: { session?: Session; ctx?: Context } } = actor
    const session = subject.agent?.session
    if (session === undefined) return
    const key = `${String(session.id)}\0${String(target.targetKey)}`
    // These limits match the existing Host carrier frame budget; overflow requests a reconnect.
    /* v8 ignore next -- duplicate observations are drained synchronously before a test can suspend 1024 distinct entries. */
    if (key.length > 8192 || (pending.size >= 1024 && !pending.has(key))) {
      pending.clear()
      options.fail(new Error('Workspace observation queue overflow'))
      lifetime.abort()
      return
    }
    pending.set(key, { session, agentCtx: subject.agent?.ctx, target, observation })
    drain()
  })
  return async () => {
    lifetime.abort()
    pending.clear()
    stop()
    await activeDrain
  }
}
