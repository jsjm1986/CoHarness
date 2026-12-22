/**
 * downloads domain contract: host-only download surfaces — the GET-download
 * channel family, the mirror of the SSE-stream `events` domain. No wire
 * envelope: the carrier's GET routes answer these directly, and the browser
 * `IApiClient` never exposes them.
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RpcResult } from './rpc.ts'

/** A bounded file preview after Session and workspace authorization. */
export interface WorkspaceMedia {
  readonly path: string
  readonly size?: number
  readonly bytes?: Uint8Array
}

/** Metadata returned after uploading one file into a Session workspace. */
export interface WorkspaceFileUploadResult {
  readonly path: string
  readonly name: string
  readonly bytes: number
  readonly version: string
}

/** Host-only download surfaces (no wire envelope; absent from IApiClient). */
export interface DownloadsApi {
  /**
   * Read one regular file within a Session workspace.
   * @param request - the Session, absolute display path, and response limits.
   * @param signal - cancellation for authorization and provider I/O.
   * @returns the authorized metadata and, for a GET, file bytes or a typed refusal.
   */
  workspaceMedia?(
    request: { sessionId: SessionId; path: string; head: boolean; maxBytes: number },
    signal: AbortSignal,
  ): Promise<RpcResult<WorkspaceMedia>>
  /**
   * Stream one regular Workspace file as an attachment response.
   * @param request - the Session, Workspace-relative path, and whether this is a HEAD preflight.
   * @param signal - cancellation for authorization and chunked reads.
   * @returns the attachment response or an HTTP status refusal.
   */
  workspaceFile?(
    request: { sessionId: SessionId; path: string; head?: boolean },
    signal: AbortSignal,
  ): Promise<Response>
  /**
   * Store one uploaded file inside an authorized Session workspace directory.
   * @param request - target Session, Workspace-relative directory, requested filename, and raw body stream.
   * @param signal - cancellation for authorization, body intake, and atomic write.
   * @returns 201 JSON metadata ({@link WorkspaceFileUploadResult}) or an HTTP status refusal.
   */
  workspaceFileUpload?(
    request: {
      sessionId: SessionId
      directory: string
      name: string
      body: ReadableStream<Uint8Array> | null
      contentLength?: number
    },
    signal: AbortSignal,
  ): Promise<Response>
  /**
   * Stream one session-log ZIP — the root artifact verbatim plus each subagent
   * descendant's — as an attachment response. The carrier's GET route answers
   * this directly; the browser never calls it.
   * @param request - the root session id and whether to include descendants.
   * @param signal - cancellation for the underlying reads.
   * @returns the ZIP attachment response; missing services answer 500 and a
   * missing root session 404 before any byte is produced.
   */
  sessionLog(
    request: { sessionId: SessionId; includeDescendants?: boolean },
    signal: AbortSignal,
  ): Promise<Response>
}
