/** Authorized file reads on the request's explicit connection target. */
import { WorkspaceResourceError } from '@deepseek-ai/dsh-client-runtime/client'
import type { WorkspaceResourceOpenRequest } from '@deepseek-ai/dsh-client-runtime/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { ReadWorkspaceDocument } from './components/WorkspaceDocumentPreview.tsx'
import type { ReadWorkspacePreview, ReadWorkspaceBytesPreview } from './components/WorkspaceFilePreview.tsx'
import type { ReadWorkspaceFileData } from './contract/html/read-relative.ts'

/** Create readers sharing the application's existing connection pool.
 * @param connection - authorized base connection and target resolver.
 * @returns version-checked text and byte readers.
 */
export function createWorkspacePreviewReaders(connection: ConnectionHandle | undefined): {
  readDocument: ReadWorkspaceDocument
  readPreview: ReadWorkspacePreview
  readBytesPreview: ReadWorkspaceBytesPreview
  readFileBytes: ReadWorkspaceFileData
} {
  const readFileBytes: ReadWorkspaceFileData = async (request, signal) => {
    if (connection === undefined) throw new WorkspaceResourceError('access-revoked', 'Workspace connection requires a live runtime')
    const { runtimeTarget, sessionId, path } = request.resource
    const targetConnection = runtimeTarget.kind === 'base'
      ? connection
      : connection.forTarget?.(runtimeTarget)
    if (targetConnection === undefined) throw new WorkspaceResourceError('access-revoked', 'Workspace runtime is unavailable')
    const tooLarge = (): WorkspaceResourceError =>
      new WorkspaceResourceError('workspace-file/too-large', 'Workspace file exceeds the preview byte limit')
    let version = request.version
    const windows: string[] = []
    let total = 0
    for (;;) {
      signal.throwIfAborted()
      const response = await targetConnection.api.workspaceFiles.readBytes(
        { sessionId, path, offset: total, maxFileBytes: request.maxBytes,
          ...(version === undefined ? {} : { version }) }, signal,
      )
      if (!response.result.ok) throw new WorkspaceResourceError(response.result.error.code, response.result.error.message)
      signal.throwIfAborted()
      const window = response.result.value
      if (version !== undefined && version !== window.version) {
        throw new WorkspaceResourceError('workspace-file/stale-version', 'Workspace file changed during preview')
      }
      version ??= window.version
      const binary = atob(window.bytes)
      // The bound covers decoded bytes; an overflowing window never lands.
      if (total + binary.length > request.maxBytes) throw tooLarge()
      windows.push(binary)
      total += binary.length
      if (window.eof) break
      if (binary.length === 0) throw new Error('Workspace byte window made no progress before EOF')
    }
    return { bytes: btoa(windows.join('')), version }
  }
  return {
    readDocument: async ({ resource, version, bytes }, signal) => {
      if (resource.path.toLowerCase().endsWith('.pdf')) {
        if (bytes === undefined || bytes === 0) throw new Error('PDF preview requires a non-empty file with a known size.')
        if (version === undefined) throw new Error('PDF preview requires a source version.')
        const file = await readFileBytes({ resource, version, maxBytes: bytes }, signal)
        const padding = file.bytes.endsWith('==') ? 2 : file.bytes.endsWith('=') ? 1 : 0
        if (file.bytes.length / 4 * 3 - padding !== bytes) throw new Error('PDF preview requires the complete file contents.')
        return { ...file, missingFonts: [] }
      }
      if (connection === undefined) throw new WorkspaceResourceError('access-revoked', 'Workspace connection requires a live runtime')
      const { runtimeTarget, sessionId, path } = resource
      const target = runtimeTarget.kind === 'base' ? connection : connection.forTarget?.(runtimeTarget)
      if (target === undefined) throw new WorkspaceResourceError('access-revoked', 'Workspace runtime is unavailable')
      const response = await target.api.workspaceFiles.renderOffice({ sessionId, path,
        ...(version === undefined ? {} : { version }), priority: 'foreground' }, signal)
      if (!response.result.ok) {
        const error = response.result.error
        throw new WorkspaceResourceError(error.code === 'document-error' ? `office/${error.details.reason}` : error.code, error.message)
      }
      return response.result.value
    },
    readPreview: async (
      request: { resource: WorkspaceResourceOpenRequest; offset: number; version: string }, signal: AbortSignal,
    ) => {
      if (connection === undefined) throw new Error('Workspace file preview requires a connection')
      const { runtimeTarget, sessionId, path } = request.resource
      const targetConnection = runtimeTarget.kind === 'base'
        ? connection
        : connection.forTarget?.(runtimeTarget)
      if (targetConnection === undefined) {
        throw new WorkspaceResourceError('access-revoked', 'Workspace runtime is unavailable')
      }
      const response = await targetConnection.api.workspaceFiles.read(
        { sessionId, path, offset: request.offset, version: request.version }, signal,
      )
      if (!response.result.ok) throw new WorkspaceResourceError(response.result.error.code, response.result.error.message)
      return response.result.value
    },
    readBytesPreview: async (
      request: { resource: WorkspaceResourceOpenRequest; offset: number; length: number; version: string }, signal: AbortSignal,
    ) => {
      if (connection === undefined) throw new WorkspaceResourceError('access-revoked', 'Workspace connection requires a live runtime')
      const { runtimeTarget, sessionId, path } = request.resource
      const targetConnection = runtimeTarget.kind === 'base' ? connection : connection.forTarget?.(runtimeTarget)
      if (targetConnection === undefined) throw new WorkspaceResourceError('access-revoked', 'Workspace runtime is unavailable')
      const response = await targetConnection.api.workspaceFiles.readBytes(
        { sessionId, path, offset: request.offset, length: request.length, version: request.version }, signal,
      )
      if (!response.result.ok) throw new WorkspaceResourceError(response.result.error.code, response.result.error.message)
      return response.result.value
    },
    readFileBytes,
  }
}
