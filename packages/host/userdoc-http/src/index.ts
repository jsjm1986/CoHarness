/** Streaming HTTP consumer for user-uploaded documents. @module @deepseek-ai/dsh-host-userdoc-http */

import type { IncomingMessage, OutgoingHttpHeader, OutgoingHttpHeaders } from 'node:http'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-collaboration'
import type {} from '@deepseek-ai/dsh-gateway-runtime'
import {
  decodeUserDocIdentity,
  DOCUMENT_NOT_FOUND_CODE,
  DOCUMENT_STORE_UNAVAILABLE_CODE,
  DOCUMENT_UPLOAD_HASH_CODE,
  DOCUMENT_UPLOAD_NOT_FOUND_CODE,
  DOCUMENT_UPLOAD_PROTOCOL_CODE,
  DOCUMENT_UPLOAD_RANGE_CODE,
  DOCUMENT_UPLOAD_SIZE_CODE,
  DOCUMENT_LIST_QUERY_CODE,
  DOCUMENT_TRASHED_CODE,
  DOCUMENT_TRASH_CONFLICT_CODE,
  INVALID_DOCUMENT_DIRECTORY_CODE,
  INVALID_DOCUMENT_NAME_CODE,
  INVALID_DOCUMENT_REF_CODE,
  defaultUserDocDirectoryPage,
  USERDOC_PAGE_DEFAULT,
  USERDOC_PAGE_LIMIT,
  UserDocDirectoryId,
  UserDocError,
  userDocErrorStatus,
  UserDocId,
  UserDocIncarnationId,
  UserDocTrashId,
  UserDocUploadOwnerId,
  type BeginUserDocUpload,
  type UserDocUploadChunk,
  type UserDocUploadIdType,
  type UserDocUploadSession,
  type UserDocErrorCode,
  type UserDocRef,
  type UserDocIdentity,
  type UserDocDirectoryRef,
  type UserDocTrashRef,
  type UserDocTrashPage,
  type UserDocListQuery,
  type UserDocListSort,
  type UserDocListType,
  type UserDocStore,
  type UserDocSelection,
  type UserDocTrashSelection,
} from '@deepseek-ai/dsh-userdoc'
import type {} from '@deepseek-ai/dsh-client-connection'

/** Prefix owned by the document HTTP consumer below Connection's trusted route. */
export const USERDOC_HTTP_PATH = '/api/documents'
/** Base64url JSON identity of the exact file object opened for a content response. */
export const USERDOC_IDENTITY_HEADER = 'x-dsh-document-identity'
/** Versioned cross-scope snapshot-copy endpoint below the document subtree. */
export const USERDOC_TRANSFER_PATH = `${USERDOC_HTTP_PATH}/transfer`
/** Metadata-only transfer planning endpoint. */
export const USERDOC_TRANSFER_PLAN_PATH = `${USERDOC_TRANSFER_PATH}/plan`
/** Permission-rechecking transfer commit endpoint. */
export const USERDOC_TRANSFER_COMMIT_PATH = `${USERDOC_TRANSFER_PATH}/commit`
/** Independent retry endpoint for failed transfer items. */
export const USERDOC_TRANSFER_RETRY_PATH = `${USERDOC_TRANSFER_PATH}/retry`
/** Alternate-scope listing endpoint used by the composer picker. */
export const USERDOC_TRANSFER_LIST_PATH = `${USERDOC_TRANSFER_PATH}/list`
/** Target-folder metadata endpoint for snapshot copies. */
export const USERDOC_TRANSFER_DIRECTORIES_PATH = `${USERDOC_TRANSFER_PATH}/directories`
/** Target-folder creation endpoint for snapshot copies. */
export const USERDOC_TRANSFER_DIRECTORY_CREATE_PATH = `${USERDOC_TRANSFER_PATH}/directories/create`
/** Metadata-only organization overview; file bytes never cross this route. */
export const USERDOC_CATALOG_OVERVIEW_PATH = `${USERDOC_HTTP_PATH}/overview`
/** Current-scope audited metadata history endpoint. */
export const USERDOC_CATALOG_HISTORY_PATH = `${USERDOC_HTTP_PATH}/history`
/** Resumable upload-session creation route. */
export const USERDOC_UPLOADS_PATH = `${USERDOC_HTTP_PATH}/uploads`
/** Recoverable document-trash listing and mutation route. */
export const USERDOC_TRASH_PATH = `${USERDOC_HTTP_PATH}/trash`
/** Restore one document from provider trash. */
export const USERDOC_RESTORE_PATH = `${USERDOC_HTTP_PATH}/restore`
/** Permanently purge one document from provider trash. */
export const USERDOC_PURGE_PATH = `${USERDOC_HTTP_PATH}/purge`

export const name = 'host-userdoc-http'
export const inject = ['connection', 'userDocs']

/**
 * Document-store method surface the HTTP handlers call. `UserDocStore`
 * satisfies it; a filesystem engine without a service context may too.
 */
export type UserDocStoreApi = Pick<UserDocStore,
  'limits' | 'resolveTarget' | 'save'
  | 'beginUpload' | 'inspectUpload' | 'writeUploadChunk' | 'completeUpload' | 'cancelUpload'
  | 'list' | 'listDirectory' | 'listDirectories'
  | 'listTrash' | 'trash' | 'restore' | 'purge'
  | 'createDirectory' | 'renameDirectory' | 'removeDirectory' | 'move'
  | 'stat' | 'read' | 'openRead' | 'remove'
> & {
  /** Optional provider paging; absent stores fall back to in-process paging. */
  listDirectoryPage?: UserDocStore['listDirectoryPage']
  listTrashPage?: UserDocStore['listTrashPage']
  warm?: () => Promise<void>
}

/**
 * Request surface the document handlers read. `IncomingMessage` satisfies it;
 * the Gateway broker supplies a synthetic request for metadata routes whose
 * entire input is the URL.
 */
export interface UserDocRequest {
  method?: string | undefined
  url?: string | undefined
  readonly headers: IncomingMessage['headers']
  once(event: string | symbol, listener: (...args: unknown[]) => void): unknown
  removeListener(event: string | symbol, listener: (...args: unknown[]) => void): unknown
  resume(): unknown
  [Symbol.asyncIterator](): AsyncIterator<unknown>
}

/**
 * Response surface the document handlers write to. `ServerResponse` satisfies
 * it; the Gateway broker supplies an in-memory capture for JSON operations and
 * the live socket response for streamed downloads.
 */
export interface UserDocResponse {
  writeHead(statusCode: number, headers?: OutgoingHttpHeaders | OutgoingHttpHeader[]): unknown
  write(chunk: unknown): unknown
  end(chunkOrCallback?: unknown, encodingOrCallback?: BufferEncoding | (() => void), callback?: () => void): unknown
  once(event: string | symbol, listener: (...args: unknown[]) => void): unknown
  removeListener(event: string | symbol, listener: (...args: unknown[]) => void): unknown
  readonly writableEnded: boolean
  readonly destroyed: boolean
  destroy(error?: Error): unknown
}

/**
 * Minimal host surface the document HTTP handlers need beyond the store.
 * A Cordis Context satisfies it through `ctx.userDocs` and `ctx.get`; the
 * Gateway broker supplies the same surface around a filesystem engine so
 * document requests stay resident while the scope runtime is stopped.
 * `get` resolves optional services by name (`gatewayRuntime`, `collaboration`).
 */
export interface UserDocHttpHost {
  readonly userDocs: UserDocStoreApi
  readonly get?: (name: string) => unknown
  /**
   * Optional owner of deferred, ordered catalog delivery; absent owners deliver within the request.
   * @param operation - advisory delivery whose original request authority must remain captured.
   */
  readonly deferCatalogSync?: (operation: () => Promise<void>) => void
  /**
   * Admit a deferred catalog write when it is queued, retaining its writer through ordered delivery.
   * @param operation - includes the preceding delivery wait and this write; original request authority remains captured.
   * @returns after delivery settles; refusal rejects without releasing the preceding delivery's ownership.
   */
  readonly admitCatalogWrite?: (operation: () => Promise<void>) => Promise<void>
}

/**
 * Adapt a Cordis context to the host surface the handlers consume.
 * @param ctx - composition context exposing `userDocs` and optional `get`.
 * @returns the service adapter; wrap it in {@link UserDocHttpScope} to own deferred catalog delivery.
 */
export function userDocHttpHost(ctx: Context): UserDocHttpHost {
  return {
    userDocs: ctx.userDocs,
    get: (name) => {
      const service: unknown = ctx.get(name)
      return service
    },
  }
}

/** One document HTTP consumer's admission, accepted requests and deferred catalog delivery. */
export class UserDocHttpScope {
  private readonly host: UserDocHttpHost
  private readonly operations = new Set<Promise<void>>()
  private catalog = Promise.resolve()
  private closing: Promise<void> | undefined

  /** @param host - document store and service lookup retained until scope disposal settles. */
  constructor(host: UserDocHttpHost) {
    const admitCatalogWrite = host.admitCatalogWrite ?? (operation => operation())
    this.host = {
      ...host,
      deferCatalogSync: (operation) => {
        const previous = this.catalog
        const pending = admitCatalogWrite(async () => {
          await previous
          await operation()
        }).catch(() => {
          // Catalog reconciliation is advisory; a later ownership decision rechecks its target.
        })
        this.catalog = Promise.all([previous, pending]).then(() => undefined)
      },
    }
  }

  /**
   * Serve an admitted request while retaining its deferred catalog work.
   * @param request - browser request or a trusted Gateway metadata request.
   * @param response - writable response owned by this request.
   * @returns after the HTTP handler settles; closed scopes respond with HTTP 503.
   */
  handle(request: UserDocRequest, response: UserDocResponse): Promise<void> {
    if (this.closing !== undefined) {
      failure(response, new UserDocError('The document service is stopping.', DOCUMENT_STORE_UNAVAILABLE_CODE))
      return Promise.resolve()
    }
    const pending = Promise.resolve().then(() => handleUserDocHttp(this.host, request, response))
    this.operations.add(pending)
    return pending.finally(() => { this.operations.delete(pending) })
  }

  /**
   * Close request admission while retaining accepted handlers and catalog delivery.
   * @returns after accepted handlers and their queued catalog deliveries finish.
   */
  dispose(): Promise<void> {
    return this.closing ??= (async () => {
      await Promise.allSettled([...this.operations])
      await this.catalog
    })()
  }
}

type DocumentAction = 'read' | 'write'

/** Stable HTTP refusal for a project participant without the requested mode. */
class DocumentAuthorizationError extends Error {
  readonly code = 'COLLABORATION_FORBIDDEN'

  constructor(action: DocumentAction) {
    super(action === 'read'
      ? 'You do not have permission to read project documents.'
      : 'You do not have permission to modify project documents.')
    this.name = 'DocumentAuthorizationError'
  }
}

/** Stable failure when a managed document request cannot obtain its authority. */
class DocumentAuthorizationUnavailableError extends Error {
  readonly code = 'COLLABORATION_UNAVAILABLE'

  constructor() {
    super('Document authorization is temporarily unavailable.')
    this.name = 'DocumentAuthorizationUnavailableError'
  }
}

/** Stable HTTP failure returned by the Gateway document broker. */
class DocumentTransferHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'DocumentTransferHttpError'
  }
}

/** Catalog authorization failure returned by the Gateway for project mutations. */
class DocumentCatalogAuthorizationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'DocumentCatalogAuthorizationError'
  }
}

function isDocumentAdminRequest(host: UserDocHttpHost): boolean {
  const runtime = runtimeForCatalog(host)
  const current = runtime === undefined
    ? undefined
    : (runtime as unknown as { current?: () => { claims?: { user?: { role?: string }; purpose?: string } } | undefined }).current
  const claims = typeof current === 'function' ? current.call(runtime)?.claims : undefined
  return claims?.user?.role === 'admin' && claims.purpose === 'document-admin'
}

/** Enforce project document access without changing standalone/local mode. */
function authorizeDocumentAction(host: UserDocHttpHost, action: DocumentAction, allowDocumentAdmin = false): void {
  if (isDocumentAdminRequest(host)) {
    if (allowDocumentAdmin) return
    throw new DocumentAuthorizationError(action)
  }
  // Handler unit tests and lightweight local compositions may provide only the
  // document store; an actual Cordis Context always exposes `get`.
  const get = host.get
  if (typeof get !== 'function') return
  const runtime = runtimeForCatalog(host)
  const collaboration = get.call(host, 'collaboration') as Context['collaboration'] | undefined
  if (runtime?.identity.kind === 'project' && collaboration === undefined) {
    throw new DocumentAuthorizationUnavailableError()
  }
  if (collaboration === undefined) return
  let authority: ReturnType<typeof collaboration.capture>
  try {
    authority = collaboration.capture()
  } catch (error) {
    if (error instanceof DocumentAuthorizationError || error instanceof DocumentAuthorizationUnavailableError) throw error
    throw new DocumentAuthorizationUnavailableError()
  }
  if (authority.participant.scope.kind !== 'project') return
  if (action === 'write' && authority.participant.scope.mode !== 'rw') {
    throw new DocumentAuthorizationError(action)
  }
}

function runtimeForCatalog(host: UserDocHttpHost): Context['gatewayRuntime'] | undefined {
  const get = host.get
  if (typeof get !== 'function') return undefined
  const runtime = get.call(host, 'gatewayRuntime') as Context['gatewayRuntime'] | undefined
  if (runtime === undefined && get.call(host, 'executionAuthorityRequired') === true) {
    throw new DocumentAuthorizationUnavailableError()
  }
  return runtime
}

interface DocumentCatalogSelection {
  readonly docId: string
  readonly incarnationId: string
  readonly revision: number
  readonly state: 'active' | 'trash'
  readonly trashId?: string
}

interface DocumentCatalogTarget {
  readonly docId: string
  readonly incarnationId?: string
  readonly revision?: number
  readonly trashId?: string
}

type DocumentCatalogExpected = Omit<DocumentCatalogTarget, 'docId'>

interface DocumentCatalogRemoval extends DocumentCatalogTarget {
  readonly state?: 'trash' | 'missing' | 'purged'
  readonly trashedAt?: number
  readonly purgeAfter?: number
}

/** Resolve upload ownership from authenticated request context, independently of browser metadata. */
function uploadOwnerId(host: UserDocHttpHost): UserDocUploadOwnerId | undefined {
  try {
    const get = host.get
    const collaboration = typeof get === 'function' ? get.call(host, 'collaboration') as Context['collaboration'] | undefined : undefined
    if (collaboration !== undefined) {
      return UserDocUploadOwnerId(`user:${String(collaboration.capture().participant.userId)}`)
    }
    const runtime = runtimeForCatalog(host)
    if (runtime === undefined) return undefined
    const actor = runtime.identity.kind === 'user' ? runtime.current()?.claims.user.id : undefined
    if (actor === undefined) throw new DocumentAuthorizationUnavailableError()
    return UserDocUploadOwnerId(`user:${String(actor)}`)
  } catch {
    throw new DocumentAuthorizationUnavailableError()
  }
}

async function syncCatalog(
  host: UserDocHttpHost,
  documents: readonly UserDocRef[],
  replace: boolean,
  source: 'upload' | 'transfer' | 'legacy' | 'admin' = 'legacy',
  removed: readonly (string | DocumentCatalogRemoval)[] = [],
  required = false,
): Promise<void> {
  const runtime = runtimeForCatalog(host)
  if (runtime === undefined) return
  try {
    const response = await runtime.request('/internal/runtime/documents/catalog/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        replace,
        source,
        documents: documents.map(document => ({
          docId: document.docId,
          name: document.name,
          bytes: document.bytes,
          mediaType: document.mediaType,
          modifiedAt: document.modifiedAt,
          directoryId: String(document.docId).split('/').slice(0, -1).join('/'),
          ...(document.identity === undefined ? {} : { identity: document.identity }),
        })),
        ...(removed.length === 0 ? {} : { removed }),
      }),
      principal: true,
    })
    if (required && !response.ok) {
      let body: unknown
      try { body = await responseJson(response) } catch { body = undefined }
      const value = object(body)
      throw new DocumentCatalogAuthorizationError(response.status,
        typeof value?.error === 'string' ? value.error : 'DOCUMENT_CATALOG_UNAVAILABLE',
        typeof value?.message === 'string' ? value.message : 'Document metadata could not be synchronized.')
    }
  } catch (error) {
    if (required) {
      if (error instanceof DocumentCatalogAuthorizationError) throw error
      throw new DocumentCatalogAuthorizationError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document metadata could not be synchronized.')
    }
    // Runtime writes remain available during a temporary catalog outage; the
    // next full listing reconciles metadata before an ownership decision.
  }
}

async function queueCatalogSync(
  host: UserDocHttpHost,
  documents: readonly UserDocRef[],
  replace: boolean,
  source: 'upload' | 'transfer' | 'legacy' | 'admin' = 'legacy',
  removed: readonly (string | DocumentCatalogRemoval)[] = [],
): Promise<void> {
  const operation = () => syncCatalog(host, documents, replace, source, removed)
  if (host.deferCatalogSync === undefined) await operation()
  else host.deferCatalogSync(operation)
}

/** Reconcile one mutation target before the ownership check can observe a cold catalog. */
async function reconcileCatalogTarget(host: UserDocHttpHost, docId: UserDocId): Promise<void> {
  try {
    const ref = await host.userDocs.stat(docId)
    await syncCatalog(host, [ref], false, 'legacy')
  } catch {
    // The following authorization call reports the authoritative retryable error.
  }
}

async function reconcileCatalogTrash(host: UserDocHttpHost, docId: UserDocId, trashId?: string): Promise<void> {
  try {
    const matches = (await host.userDocs.listTrash()).filter(item => item.docId === docId
      && (trashId === undefined || item.trashId === trashId))
    if (matches.length > 0) await syncCatalog(host, [], false, 'legacy', matches.map(trashRemoval))
  } catch {
    // Authorization below reports the catalog or provider's stable retryable error.
  }
}

async function authorizeCatalogMutation(
  host: UserDocHttpHost,
  action: 'delete' | 'move' | 'ownership' | 'restore' | 'purge',
  targets: readonly (string | DocumentCatalogTarget)[],
): Promise<readonly DocumentCatalogSelection[]> {
  const runtime = runtimeForCatalog(host)
  if (runtime === undefined) return []
  if (targets.length === 0 || targets.length > 2_000) {
    throw new UserDocError('The document selection is invalid.', DOCUMENT_TRASH_CONFLICT_CODE)
  }
  let response: Response
  try {
    response = await runtime.request('/internal/runtime/documents/catalog/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 1, action, documents: targets.map(target =>
        typeof target === 'string' ? { docId: target } : target) }),
      principal: true,
    })
  } catch {
    throw new DocumentCatalogAuthorizationError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document ownership could not be verified.')
  }
  if (response.ok) {
    let value: unknown
    try { value = await responseJson(response) } catch { value = undefined }
    const result = object(value)
    if (result?.version !== 1 || result.allowed !== true || !Array.isArray(result.selections)
      || result.selections.length !== targets.length) {
      throw new DocumentCatalogAuthorizationError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document ownership could not be verified.')
    }
    const selections: DocumentCatalogSelection[] = []
    for (const [index, item] of result.selections.entries()) {
      const row = object(item)
      const requested = targets[index]
      const requestedId = typeof requested === 'string' ? requested : requested?.docId
      if (row === undefined || typeof row.docId !== 'string' || row.docId !== requestedId || typeof row.incarnationId !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(row.incarnationId)
        || typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 1
        || row.state !== 'active' && row.state !== 'trash'
        || row.state === 'trash' && (typeof row.trashId !== 'string'
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(row.trashId))) {
        throw new DocumentCatalogAuthorizationError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document catalog returned an incomplete authorization.')
      }
      selections.push({ docId: row.docId, incarnationId: row.incarnationId, revision: row.revision,
        state: row.state, ...(row.state === 'trash' ? { trashId: row.trashId as string } : {}) })
    }
    return selections
  }
  let body: unknown
  try { body = await responseJson(response) } catch { body = undefined }
  const value = object(body)
  const code = typeof value?.error === 'string' ? value.error : 'DOCUMENT_CATALOG_UNAVAILABLE'
  const message = typeof value?.message === 'string' ? value.message : 'Document ownership could not be verified.'
  throw new DocumentCatalogAuthorizationError(response.status, code, message)
}

/** Authorize a trash request while preserving idempotence for an existing entry. */
async function authorizeTrashRequest(
  host: UserDocHttpHost, docId: UserDocId, target: DocumentCatalogExpected = {},
): Promise<{ readonly alreadyTrashed?: UserDocTrashRef; readonly selection?: DocumentCatalogSelection }> {
  try {
    const [selection] = await authorizeCatalogMutation(host, 'delete', [{ docId, ...target }])
    return { ...(selection === undefined ? {} : { selection }) }
  } catch (error) {
    if (!(error instanceof DocumentCatalogAuthorizationError)
      || error.code !== 'DOCUMENT_OWNERSHIP_UNKNOWN' && error.code !== 'DOCUMENT_IDENTITY_STALE') throw error
    return authorizeRetainedTrash(host, docId, target, error)
  }
}

async function authorizeRetainedTrash(
  host: UserDocHttpHost, docId: UserDocId, target: DocumentCatalogExpected, failure: unknown,
): Promise<{ alreadyTrashed: UserDocTrashRef; selection?: DocumentCatalogSelection }> {
  let existing: UserDocTrashRef | undefined
  try {
    const matches = (await host.userDocs.listTrash()).filter(item => item.docId === docId
      && (target.trashId === undefined || item.trashId === target.trashId)
      && (target.incarnationId === undefined || item.identity?.incarnationId === target.incarnationId)
      && (target.revision === undefined || item.identity?.revision === target.revision))
    existing = matches.length === 1 ? matches[0] : undefined
  } catch {
    throw failure
  }
  if (existing === undefined) throw failure
  // A trash-state ownership check is the safe idempotent equivalent of the
  // active-state delete check; it still rejects another user's entry.
  const [selection] = await authorizeCatalogMutation(host, 'restore', [{ docId,
    ...(existing.identity === undefined
      ? target.incarnationId === undefined ? {} : { incarnationId: target.incarnationId, revision: target.revision }
      : { incarnationId: existing.identity.incarnationId, revision: existing.identity.revision }),
    ...(existing.trashId === undefined ? {} : { trashId: existing.trashId }) }])
  await assertActiveDocumentAbsent(host, docId)
  return { alreadyTrashed: existing, ...(selection === undefined ? {} : { selection }) }
}

function trashRemoval(document: UserDocTrashRef): DocumentCatalogRemoval {
  return {
    docId: document.docId,
    ...(document.identity === undefined ? {} : {
      incarnationId: document.identity.incarnationId,
      revision: document.identity.revision,
    }),
    ...(document.trashId === undefined ? {} : { trashId: document.trashId }),
    state: 'trash',
    trashedAt: document.trashedAt,
    purgeAfter: document.purgeAfter,
  }
}

function activeSelection(selection: DocumentCatalogSelection): UserDocSelection
function activeSelection(selection: DocumentCatalogSelection | undefined): UserDocSelection | undefined
function activeSelection(selection: DocumentCatalogSelection | undefined): UserDocSelection | undefined {
  if (selection === undefined) return undefined
  if (selection.state !== 'active') throw new DocumentAuthorizationUnavailableError()
  return { docId: UserDocId(selection.docId), incarnationId: UserDocIncarnationId(selection.incarnationId), revision: selection.revision }
}

function retainedSelection(selection: DocumentCatalogSelection | undefined): UserDocTrashSelection | undefined {
  if (selection === undefined) return undefined
  if (selection.state !== 'trash' || selection.trashId === undefined) throw new DocumentAuthorizationUnavailableError()
  return { docId: UserDocId(selection.docId), incarnationId: UserDocIncarnationId(selection.incarnationId), revision: selection.revision,
    trashId: UserDocTrashId(selection.trashId) }
}

function missingRemoval(selection: DocumentCatalogSelection | undefined): DocumentCatalogRemoval | undefined {
  if (selection === undefined || selection.state !== 'active') return undefined
  return { docId: selection.docId, incarnationId: selection.incarnationId, revision: selection.revision + 1, state: 'missing' }
}

function purgeRemoval(selection: DocumentCatalogSelection | undefined): DocumentCatalogRemoval | undefined {
  if (selection === undefined || selection.state !== 'trash' || selection.trashId === undefined) return undefined
  return { docId: selection.docId, incarnationId: selection.incarnationId, revision: selection.revision + 1,
    trashId: selection.trashId, state: 'purged' }
}

function optionalTrashId(url: URL): string | undefined {
  const value = url.searchParams.get('trashId')
  if (value === null) return undefined
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) {
    throw new UserDocError('Document trash identity is invalid.', DOCUMENT_TRASH_CONFLICT_CODE)
  }
  return value
}

function optionalDocumentIdentity(url: URL): Pick<DocumentCatalogExpected, 'incarnationId' | 'revision'> {
  const incarnationId = url.searchParams.get('incarnationId') ?? undefined
  const rawRevision = url.searchParams.get('revision') ?? undefined
  if (incarnationId === undefined && rawRevision === undefined) return {}
  const revision = rawRevision === undefined ? NaN : Number(rawRevision)
  if (incarnationId === undefined || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(incarnationId)
    || !Number.isSafeInteger(revision) || revision < 1) {
    throw new UserDocError('Document identity selection is invalid.', DOCUMENT_TRASH_CONFLICT_CODE)
  }
  return { incarnationId, revision }
}

async function documentsUnderDirectory(
  host: UserDocHttpHost, directoryId: ReturnType<typeof UserDocDirectoryId>,
): Promise<readonly UserDocRef[]> {
  const prefix = `${String(directoryId)}/`
  const documents = (await host.userDocs.list()).filter(document => String(document.docId).startsWith(prefix))
  if (documents.length > 2_000) {
    throw new UserDocError('The folder contains too many documents to authorize safely.', DOCUMENT_TRASH_CONFLICT_CODE)
  }
  return documents
}

async function assertActiveDocumentAbsent(host: UserDocHttpHost, docId: UserDocId): Promise<void> {
  try { await host.userDocs.stat(docId) } catch (error) {
    if (error instanceof UserDocError && error.code === DOCUMENT_NOT_FOUND_CODE) return
    throw error
  }
  throw new UserDocError('An older item remains in trash at this path. The active item was not deleted.', DOCUMENT_TRASH_CONFLICT_CODE)
}

interface ErrorBody { error: { code: string; message: string } }

const TRANSFER_BODY_LIMIT = 256 * 1024
const UPLOAD_METADATA_BODY_LIMIT = 64 * 1024
/** Maximum JSON retained from one runtime metadata response before validation. */
const RUNTIME_JSON_RESPONSE_LIMIT = 8 * 1024 * 1024
const RANGE_PATTERN = /^bytes ([0-9]+)-([0-9]+)\/([0-9]+)$/u
/** Keep untrusted offset cursors from forcing pathological in-memory slices. */
const DOCUMENT_PAGE_MAX_OFFSET = 1_000_000

function json(res: UserDocResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(value))
}

function errorStatus(code: UserDocErrorCode): number {
  return userDocErrorStatus(code)
}

function failure(res: UserDocResponse, error: unknown): void {
  if (error instanceof DocumentCatalogAuthorizationError) {
    json(res, error.status, { error: { code: error.code, message: error.message } } satisfies ErrorBody)
    return
  }
  if (error instanceof DocumentAuthorizationError) {
    json(res, 403, { error: { code: error.code, message: error.message } } satisfies ErrorBody)
    return
  }
  if (error instanceof DocumentAuthorizationUnavailableError) {
    json(res, 503, { error: { code: error.code, message: error.message } } satisfies ErrorBody)
    return
  }
  if (error instanceof DocumentTransferHttpError) {
    json(res, error.status, { error: { code: error.code, message: error.message } } satisfies ErrorBody)
    return
  }
  if (error instanceof UserDocError) {
    const code = error.code
    json(res, errorStatus(code), { error: { code, message: error.message } } satisfies ErrorBody)
    return
  }
  json(res, 500, { error: { code: 'INTERNAL', message: 'Document operation failed.' } } satisfies ErrorBody)
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Read one runtime JSON response without allowing an unbounded body to reach JSON.parse. */
async function responseJson(response: Response): Promise<unknown> {
  const declared = response.headers.get('content-length')
  if (declared !== null) {
    const length = Number(declared)
    if (!Number.isSafeInteger(length) || length < 0 || length > RUNTIME_JSON_RESPONSE_LIMIT) {
      await Promise.resolve(response.body?.cancel()).catch(() => {})
      throw new DocumentTransferHttpError(502, 'DOCUMENT_RESPONSE_TOO_LARGE', 'The document runtime response is too large.')
    }
  }
  if (response.body === null) return undefined
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > RUNTIME_JSON_RESPONSE_LIMIT) {
        await reader.cancel().catch(() => {})
        throw new DocumentTransferHttpError(502, 'DOCUMENT_RESPONSE_TOO_LARGE', 'The document runtime response is too large.')
      }
      chunks.push(next.value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new DocumentTransferHttpError(502, 'DOCUMENT_RESPONSE_INVALID', 'The document runtime response is not valid UTF-8.')
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new DocumentTransferHttpError(502, 'DOCUMENT_RESPONSE_INVALID', 'The document runtime response is not valid JSON.')
  }
}

/**
 * Yield request body chunks without handing the request to `for await`: an
 * early exit from a `for await` loop returns the stream's iterator, which
 * destroys the socket and emits `aborted` — the Gateway then suppresses the
 * error response as a client disconnect and the request hangs.
 */
async function* bodyChunks(req: UserDocRequest): AsyncGenerator<unknown, void, undefined> {
  const iterator: AsyncIterator<unknown> = req[Symbol.asyncIterator]()
  for (;;) {
    const step = await iterator.next()
    if (step.done === true) return
    yield step.value
  }
}

async function readJsonBody(req: UserDocRequest): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for await (const chunk of bodyChunks(req)) {
      const value = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array)
      bytes += value.byteLength
      if (bytes > UPLOAD_METADATA_BODY_LIMIT) {
        throw new UserDocError('Upload metadata is too large.', DOCUMENT_UPLOAD_SIZE_CODE)
      }
      chunks.push(value)
    }
  } catch (error) {
    req.resume()
    throw error
  }
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new UserDocError('Upload metadata is not valid JSON.', DOCUMENT_UPLOAD_SIZE_CODE)
  }
  const value = object(decoded)
  if (value === undefined) throw new UserDocError('Upload metadata is invalid.', DOCUMENT_UPLOAD_SIZE_CODE)
  return value
}

function uploadIdFrom(value: string): UserDocUploadIdType {
  let decoded: string
  try { decoded = decodeURIComponent(value) } catch { throw new UserDocError('Upload identifier is invalid.', DOCUMENT_UPLOAD_NOT_FOUND_CODE) }
  if (!/^[0-9a-f-]{36}$/u.test(decoded)) throw new UserDocError('Upload identifier is invalid.', DOCUMENT_UPLOAD_NOT_FOUND_CODE)
  return decoded as UserDocUploadIdType
}

function parseUploadBegin(value: Record<string, unknown>): BeginUserDocUpload {
  if (typeof value.name !== 'string' || value.name.length > 4096) {
    throw new UserDocError('Upload name is invalid.', INVALID_DOCUMENT_NAME_CODE)
  }
  if (value.name === '') throw new UserDocError('Upload name is missing.', INVALID_DOCUMENT_NAME_CODE)
  if (value.version !== 1 || typeof value.directory !== 'string' || value.directory.length > 4096
    || !Number.isSafeInteger(value.bytes) || (value.bytes as number) < 0
    || typeof value.fingerprint !== 'string' || value.fingerprint === '' || value.fingerprint.length > 512) {
    throw new UserDocError('Upload metadata is invalid.', DOCUMENT_UPLOAD_SIZE_CODE)
  }
  return {
    name: value.name,
    directoryId: UserDocDirectoryId(value.directory),
    bytes: value.bytes as number,
    fingerprint: value.fingerprint,
  }
}

function parseUploadRange(value: string | undefined): { start: number; end: number; total: number } {
  const match = value === undefined ? null : RANGE_PATTERN.exec(value)
  if (match === null) throw new UserDocError('Upload Content-Range is invalid.', DOCUMENT_UPLOAD_RANGE_CODE)
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  if (![start, end, total].every(Number.isSafeInteger) || start < 0 || end < start || total < 0) {
    throw new UserDocError('Upload Content-Range is invalid.', DOCUMENT_UPLOAD_RANGE_CODE)
  }
  return { start, end, total }
}

function parseUploadIndex(value: string | undefined): number {
  if (value === undefined || !/^[0-9]+$/u.test(value)) throw new UserDocError('Upload chunk index is invalid.', DOCUMENT_UPLOAD_RANGE_CODE)
  const index = Number(value)
  if (!Number.isSafeInteger(index)) throw new UserDocError('Upload chunk index is invalid.', DOCUMENT_UPLOAD_RANGE_CODE)
  return index
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function uploadStatus(res: UserDocResponse, session: UserDocUploadSession): void {
  const safe = session.ref === undefined ? session : { ...session, ref: publicRef(session.ref) }
  json(res, session.state === 'complete' ? 200 : session.state === 'verifying' ? 202 : 200, safe)
}

function transferScope(value: unknown): Record<string, unknown> {
  const candidate = object(value)
  if (candidate?.kind === 'personal') return { kind: 'personal' }
  if (candidate?.kind === 'project' && typeof candidate.projectId === 'number'
    && Number.isSafeInteger(candidate.projectId) && candidate.projectId > 0) {
    return { kind: 'project', projectId: candidate.projectId }
  }
  throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid document transfer scope.')
}

function transferSummary(value: unknown): { kind: 'personal' | 'project'; label: string } {
  const candidate = object(value)
  if ((candidate?.kind !== 'personal' && candidate?.kind !== 'project')
    || typeof candidate.label !== 'string' || candidate.label === '' || candidate.label.length > 200
    || /[\u0000-\u001f\u007f]/u.test(candidate.label)) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer returned invalid scope metadata.')
  }
  return { kind: candidate.kind, label: candidate.label }
}

function safeTransferDocId(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= 4096
    && !/[\u0000-\u001f\u007f]/u.test(value)
    && value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..' && !segment.includes('\\'))
}

function safeIdentityMetadata(item: Record<string, unknown>, message: string): { readonly identity?: UserDocIdentity } {
  if (item.identity === undefined) return {}
  const identity = decodeUserDocIdentity(item.identity)
  if (identity === undefined) throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', message)
  return { identity }
}

function safeTransferResponse(value: unknown): Record<string, unknown> {
  const candidate = object(value)
  if (candidate?.version !== 1 || typeof candidate.transferId !== 'string' || candidate.transferId === ''
    || candidate.transferId.length > 128
    || !Array.isArray(candidate.items) || candidate.items.length > 50) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer returned an invalid response.')
  }
  const source = transferSummary(candidate.source)
  const target = transferSummary(candidate.target)
  const items = candidate.items.map((entry) => {
    const item = object(entry)
    const sourceInfo = object(item?.source)
    if (item?.status === 'copied') {
      const targetInfo = object(item.target)
      if (sourceInfo === undefined || typeof sourceInfo.name !== 'string' || sourceInfo.name === '' || sourceInfo.name.length > 255
        || /[\\/\u0000-\u001f\u007f]/u.test(sourceInfo.name)
        || typeof sourceInfo.bytes !== 'number' || !Number.isSafeInteger(sourceInfo.bytes) || sourceInfo.bytes < 0
        || typeof sourceInfo.mediaType !== 'string' || sourceInfo.mediaType === '' || sourceInfo.mediaType.length > 255
        || /[\u0000-\u001f\u007f]/u.test(sourceInfo.mediaType)
        || targetInfo === undefined || !safeTransferDocId(targetInfo.docId)
        || typeof targetInfo.name !== 'string' || targetInfo.name === '' || targetInfo.name.length > 255
        || /[\\/\u0000-\u001f\u007f]/u.test(targetInfo.name)
        || typeof targetInfo.bytes !== 'number' || !Number.isSafeInteger(targetInfo.bytes) || targetInfo.bytes < 0
        || typeof targetInfo.mediaType !== 'string' || targetInfo.mediaType === '' || targetInfo.mediaType.length > 255
        || /[\u0000-\u001f\u007f]/u.test(targetInfo.mediaType)
        || typeof targetInfo.modifiedAt !== 'number' || !Number.isFinite(targetInfo.modifiedAt)) {
        throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer returned invalid file metadata.')
      }
      return {
        status: 'copied',
        ...(item.historyUnconfirmed===true?{ historyUnconfirmed:true }:{}),
        source: { name: sourceInfo.name, bytes: sourceInfo.bytes, mediaType: sourceInfo.mediaType },
        target: {
          docId: targetInfo.docId,
          name: targetInfo.name,
          bytes: targetInfo.bytes,
          mediaType: targetInfo.mediaType,
          modifiedAt: targetInfo.modifiedAt,
          ...safeIdentityMetadata(targetInfo, 'Cross-scope document transfer returned invalid file metadata.'),
        },
      }
    }
    const error = object(item?.error)
    if (item?.status !== 'failed' || sourceInfo === undefined || typeof sourceInfo.name !== 'string'
      || sourceInfo.name === '' || sourceInfo.name.length > 255 || /[\\/\u0000-\u001f\u007f]/u.test(sourceInfo.name)
      || error === undefined || typeof error.code !== 'string'
      || typeof error.message !== 'string' || error.message.length > 240
      || /[\u0000-\u001f\u007f]|[/\\]/u.test(error.message)) {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer returned invalid file metadata.')
    }
    return { status: 'failed', source: { name: sourceInfo.name }, error: { code: error.code, message: error.message } }
  })
  let targets: unknown
  if (candidate.targets !== undefined) {
    if (!Array.isArray(candidate.targets) || candidate.targets.length < 2 || candidate.targets.length > 20) {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer returned invalid target results.')
    }
    targets = candidate.targets.map((entry) => {
      const item = object(entry)
      if (typeof item?.transferId !== 'string' || item.transferId === '' || !Array.isArray(item.items)) {
        throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer returned invalid target results.')
      }
      const targetSummary = transferSummary(item.target)
      const nested = safeTransferResponse({
        version: 1,
        transferId: item.transferId,
        source: candidate.source,
        target: item.target,
        items: item.items,
      })
      return { transferId: item.transferId, target: targetSummary, items: nested.items }
    })
  }
  return { version: 1, transferId: candidate.transferId, source, target, items, ...(targets === undefined ? {} : { targets }) }
}

function safeTransferCapabilities(value: unknown): Record<string, unknown> {
  const candidate = object(value)
  if (candidate?.version !== 1 || !Array.isArray(candidate.targets) || candidate.targets.length > 50) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document capabilities are invalid.')
  }
  const targets = candidate.targets.map((entry) => {
    const item = object(entry)
    if (typeof item?.canRead !== 'boolean' || typeof item.canWrite !== 'boolean'
      || typeof item.label !== 'string' || item.label === '' || item.label.length > 200
      || /[\u0000-\u001f\u007f]/u.test(item.label)) {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document capabilities are invalid.')
    }
    let scopeValue: Record<string, unknown>
    try {
      scopeValue = transferScope(item.scope)
    } catch {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document capabilities are invalid.')
    }
    return { scope: scopeValue, label: item.label, canRead: item.canRead, canWrite: item.canWrite }
  })
  return { version: 1, current: transferSummary(candidate.current), targets }
}

function safeTransferDocumentMeta(entry: unknown, message: string): Record<string, unknown> {
  const item = object(entry)
  if (!safeTransferDocId(item?.docId) || typeof item.name !== 'string' || item.name === '' || item.name.length > 255
    || /[\\/\u0000-\u001f\u007f]/u.test(item.name)
    || typeof item.bytes !== 'number' || !Number.isSafeInteger(item.bytes) || item.bytes < 0
    || typeof item.mediaType !== 'string' || item.mediaType === '' || item.mediaType.length > 255
    || /[\u0000-\u001f\u007f]/u.test(item.mediaType)
    || typeof item.modifiedAt !== 'number' || !Number.isFinite(item.modifiedAt)) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', message)
  }
  return { docId: item.docId, name: item.name, bytes: item.bytes, mediaType: item.mediaType, modifiedAt: item.modifiedAt,
    ...safeIdentityMetadata(item, message) }
}

function safeTransferList(value: unknown): Record<string, unknown> {
  const candidate = object(value)
  if (candidate?.version !== 1 || !Array.isArray(candidate.documents) || candidate.documents.length > 100) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document listing is invalid.')
  }
  const documents = candidate.documents.map(entry =>
    safeTransferDocumentMeta(entry, 'Cross-scope document listing contains invalid metadata.'))
  let limits: unknown
  if (candidate.limits !== undefined) {
    const row = object(candidate.limits)
    const upload = object(row?.upload)
    if (row === undefined || upload === undefined
      || (row.maxFileBytes !== null && (!Number.isSafeInteger(row.maxFileBytes) || (row.maxFileBytes as number) < 1))
      || !Number.isSafeInteger(row.maxFilesPerMessage) || (row.maxFilesPerMessage as number) < 1
      || !Number.isSafeInteger(row.maxMessageBytes) || (row.maxMessageBytes as number) < 1
      || !Number.isSafeInteger(row.maxInlineTextBytes) || (row.maxInlineTextBytes as number) < 1
      || upload.protocol !== 'resumable-v1' || !Number.isSafeInteger(upload.chunkBytes) || (upload.chunkBytes as number) < 1
      || !Number.isSafeInteger(upload.sessionTtlMs) || (upload.sessionTtlMs as number) < 1 || upload.resumable !== true) {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document listing contains invalid limits.')
    }
    limits = {
      maxFileBytes: row.maxFileBytes,
      maxFilesPerMessage: row.maxFilesPerMessage,
      maxMessageBytes: row.maxMessageBytes,
      maxInlineTextBytes: row.maxInlineTextBytes,
      upload: {
        protocol: 'resumable-v1', chunkBytes: upload.chunkBytes, sessionTtlMs: upload.sessionTtlMs, resumable: true,
      },
    }
  }
  const safeRelativeString = (key: string, max: number, allowEmpty = true): string | undefined => {
    const item = candidate[key]
    return typeof item === 'string' && item.length <= max
      && !/[\u0000-\u001f\u007f]/u.test(item)
      && (item === '' ? allowEmpty : item.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..' && !segment.includes('\\')))
      ? item : undefined
  }
  const directoryId = candidate.directoryId === undefined ? undefined : safeRelativeString('directoryId', 4096)
  const parentDirectoryId = candidate.parentDirectoryId === undefined ? undefined : safeRelativeString('parentDirectoryId', 4096)
  if ((candidate.directoryId !== undefined && directoryId === undefined)
    || (candidate.parentDirectoryId !== undefined && parentDirectoryId === undefined)) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document listing contains invalid directory metadata.')
  }
  const directories = candidate.directories === undefined ? undefined : Array.isArray(candidate.directories)
    ? candidate.directories.map((entry) => {
      const item = object(entry)
      if (!safeTransferDocId(item?.directoryId) || typeof item.name !== 'string' || item.name === '' || item.name.length > 255
        || /[\\/\u0000-\u001f\u007f]/u.test(item.name)) {
        throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document listing contains invalid directory metadata.')
      }
      return { directoryId: item.directoryId, name: item.name }
    })
    : (() => { throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document listing contains invalid directories.') })()
  const totalDirectories = candidate.totalDirectories
  if (totalDirectories !== undefined && (typeof totalDirectories !== 'number'
    || !Number.isSafeInteger(totalDirectories) || totalDirectories < (directories?.length ?? 0))) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document listing has an invalid folder count.')
  }
  const totalDocuments = candidate.totalDocuments === undefined ? undefined
    : typeof candidate.totalDocuments === 'number' && Number.isSafeInteger(candidate.totalDocuments) && candidate.totalDocuments >= documents.length
      ? candidate.totalDocuments
      : (() => { throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document listing has invalid paging metadata.') })()
  const nextCursor = candidate.nextCursor === undefined ? undefined
    : typeof candidate.nextCursor === 'string' && candidate.nextCursor.length > 0 && candidate.nextCursor.length <= 4096
      ? candidate.nextCursor
      : (() => { throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document listing has an invalid cursor.') })()
  return {
    version: 1,
    scope: transferSummary(candidate.scope),
    documents,
    ...(limits === undefined ? {} : { limits }),
    ...(directoryId === undefined ? {} : { directoryId }),
    ...(parentDirectoryId === undefined ? {} : { parentDirectoryId }),
    ...(directories === undefined ? {} : { directories }),
    ...(totalDirectories === undefined ? {} : { totalDirectories }),
    ...(totalDocuments === undefined ? {} : { totalDocuments }),
    ...(nextCursor === undefined ? {} : { nextCursor }),
  }
}

function safeTransferDirectories(value: unknown): Record<string, unknown> {
  const candidate = object(value)
  if (candidate?.version !== 1 || !Array.isArray(candidate.directories) || candidate.directories.length > 2000) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document directories are invalid.')
  }
  const directories = candidate.directories.map((entry) => {
    const item = object(entry)
    if (!safeTransferDocId(item?.directoryId) || typeof item.name !== 'string' || item.name === '' || item.name.length > 255
        || /[\\/\u0000-\u001f\u007f]/u.test(item.name)) {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document directories are invalid.')
    }
    return { directoryId: item.directoryId, name: item.name }
  })
  return { version: 1, scope: transferSummary(candidate.scope), directories }
}

function safeTransferPlan(value: unknown): Record<string, unknown> {
  const candidate = object(value)
  if (candidate?.version !== 1 || typeof candidate.planId !== 'string' || candidate.planId === ''
    || typeof candidate.expiresAt !== 'number' || !Number.isFinite(candidate.expiresAt)
    || !Array.isArray(candidate.documents) || candidate.documents.length > 50) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Transfer plan is invalid.')
  }
  const source = transferSummary(candidate.source)
  const target = transferSummary(candidate.target)
  const directory = candidate.directory === undefined ? undefined : candidate.directory
  if (directory !== undefined && (typeof directory !== 'string' || !safeRelativeDocumentId(directory, true))) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Transfer plan contains invalid directory metadata.')
  }
  const safeDocuments = (entries: unknown[]): Record<string, unknown>[] =>
    entries.map(entry => safeTransferDocumentMeta(entry, 'Transfer plan contains invalid metadata.'))
  const documents = safeDocuments(candidate.documents)
  let targets: unknown
  if (candidate.targets !== undefined) {
    if (!Array.isArray(candidate.targets) || candidate.targets.length < 2 || candidate.targets.length > 20) {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Transfer plan targets are invalid.')
    }
    targets = candidate.targets.map((entry) => {
      const item = object(entry)
      if (item === undefined || !Array.isArray(item.documents)) {
        throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Transfer plan targets are invalid.')
      }
      return { target: transferSummary(item.target), documents: safeDocuments(item.documents) }
    })
  }
  return {
    version: 1,
    planId: candidate.planId,
    source,
    target,
    ...(directory === undefined ? {} : { directory }),
    documents,
    expiresAt: candidate.expiresAt,
    ...(targets === undefined ? {} : { targets }),
  }
}

function safeCatalogOverview(value: unknown): Record<string, unknown> {
  const candidate = object(value)
  if (candidate?.version !== 1 || !Array.isArray(candidate.documents) || candidate.documents.length > 5000) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document metadata overview is invalid.')
  }
  const documents = candidate.documents.map((entry) => {
    const row = object(entry)
    const scope = object(row?.scope)
    const owner = row?.owner === null ? null : object(row?.owner)
    if (row === undefined || (scope?.kind !== 'personal' && scope?.kind !== 'project')
      || typeof scope.label !== 'string' || scope.label === '' || scope.label.length > 200
      || /[\u0000-\u001f\u007f]/u.test(scope.label)
      || (scope.id !== undefined && (typeof scope.id !== 'number' || !Number.isSafeInteger(scope.id) || scope.id <= 0))
      || (scope.kind === 'project' && (typeof scope.id !== 'number' || !Number.isSafeInteger(scope.id) || scope.id <= 0))
      || (scope.mode !== undefined && scope.mode !== 'ro' && scope.mode !== 'rw')
      || !safeTransferDocId(row.catalogId) || !safeTransferDocId(row.docId)
      || typeof row.directoryId !== 'string' || !safeRelativeDocumentId(row.directoryId, true)
      || typeof row.name !== 'string' || row.name === '' || row.name.length > 255
      || /[\\/\u0000-\u001f\u007f]/u.test(row.name)
      || typeof row.bytes !== 'number' || !Number.isSafeInteger(row.bytes) || row.bytes < 0
      || typeof row.mediaType !== 'string' || row.mediaType === ''
      || typeof row.modifiedAt !== 'number' || !Number.isFinite(row.modifiedAt)
      || (owner !== null && (owner === undefined || typeof owner.id !== 'number' || !Number.isSafeInteger(owner.id)
        || typeof owner.displayName !== 'string' || owner.displayName.length > 200
        || /[\u0000-\u001f\u007f]/u.test(owner.displayName)))
      || (row.ownerSource !== undefined && row.ownerSource !== 'upload' && row.ownerSource !== 'transfer'
        && row.ownerSource !== 'legacy' && row.ownerSource !== 'admin')
      || (row.state !== 'active' && row.state !== 'trash' && row.state !== 'purged' && row.state !== 'deleted')
      || (row.trashedAt !== undefined && row.trashedAt !== null && (typeof row.trashedAt !== 'number' || !Number.isFinite(row.trashedAt)))
      || (row.restoredAt !== undefined && row.restoredAt !== null && (typeof row.restoredAt !== 'number' || !Number.isFinite(row.restoredAt)))
      || (row.purgeAfter !== undefined && row.purgeAfter !== null && (typeof row.purgeAfter !== 'number' || !Number.isFinite(row.purgeAfter)))
      || (row.purgedAt !== undefined && row.purgedAt !== null && (typeof row.purgedAt !== 'number' || !Number.isFinite(row.purgedAt)))) {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document metadata overview is invalid.')
    }
    return {
      catalogId: row.catalogId,
      scope: { kind: scope.kind, label: scope.label, ...(scope.id === undefined ? {} : { id: scope.id }),
        ...(scope.mode === 'ro' || scope.mode === 'rw' ? { mode: scope.mode } : {}) },
      docId: row.docId, directoryId: row.directoryId, name: row.name, bytes: row.bytes,
      mediaType: row.mediaType, modifiedAt: row.modifiedAt, owner,
      ownerSource: typeof row.ownerSource === 'string' ? row.ownerSource : 'legacy',
      state: row.state,
      ...(row.trashedAt === undefined ? {} : { trashedAt: row.trashedAt }),
      ...(row.restoredAt === undefined ? {} : { restoredAt: row.restoredAt }),
      ...(row.purgeAfter === undefined ? {} : { purgeAfter: row.purgeAfter }),
      ...(row.purgedAt === undefined ? {} : { purgedAt: row.purgedAt }),
      legacy: row.legacy === true, lineageRootId: typeof row.lineageRootId === 'string' ? row.lineageRootId : null,
    }
  })
  let metrics: unknown
  if (candidate.metrics !== undefined) {
    const value = object(candidate.metrics)
    const keys = ['total', 'active', 'deleted', 'personal', 'project', 'bytes', 'operations24h', 'failures24h'] as const
    const lifecycleKeys = ['trash', 'purged'] as const
    if (value === undefined || keys.some(key => typeof value[key] !== 'number' || !Number.isSafeInteger(value[key]) || value[key] < 0)
      || lifecycleKeys.some(key => value[key] !== undefined && (typeof value[key] !== 'number' || !Number.isSafeInteger(value[key]) || value[key] < 0))) {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document metadata metrics are invalid.')
    }
    metrics = Object.fromEntries([
      ...keys.map(key => [key, value[key]]),
      ...lifecycleKeys.filter(key => value[key] !== undefined).map(key => [key, value[key]]),
    ])
  } else {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document metadata metrics are missing.')
  }
  const totalDocuments = candidate.totalDocuments === undefined ? undefined
    : typeof candidate.totalDocuments === 'number' && Number.isSafeInteger(candidate.totalDocuments)
      && candidate.totalDocuments >= documents.length ? candidate.totalDocuments : (() => {
        throw new DocumentTransferHttpError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document metadata paging is invalid.')
      })()
  const nextCursor = candidate.nextCursor === undefined ? undefined
    : typeof candidate.nextCursor === 'string' && candidate.nextCursor.length > 0 && candidate.nextCursor.length <= 4096
      ? candidate.nextCursor : (() => {
        throw new DocumentTransferHttpError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document metadata cursor is invalid.')
      })()
  return {
    version: 1,
    documents,
    ...(metrics === undefined ? {} : { metrics }),
    ...(totalDocuments === undefined ? {} : { totalDocuments }),
    ...(nextCursor === undefined ? {} : { nextCursor }),
  }
}

function safeRelativeDocumentId(value: unknown, allowEmpty: boolean): value is string {
  return typeof value === 'string' && value.length <= 4096
    && (value === '' ? allowEmpty : value.split('/').every(segment => segment !== '' && segment !== '.'
      && segment !== '..' && !segment.includes('\\') && !/[\u0000-\u001f\u007f]/u.test(segment)))
}

function safeCatalogHistory(value: unknown): Record<string, unknown> {
  const candidate = object(value)
  if (candidate?.version !== 1 || !Array.isArray(candidate.items) || candidate.items.length > 500) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document history is invalid.')
  }
  const items = candidate.items.map((entry) => {
    const item = object(entry)
    const actor = item?.actor === null ? null : object(item?.actor)
    if (item === undefined || typeof item.id !== 'number' || !Number.isSafeInteger(item.id) || item.id <= 0
      || typeof item.eventKind !== 'string' || item.eventKind === '' || item.eventKind.length > 64
      || (item.operationId !== null && item.operationId !== undefined && typeof item.operationId !== 'string')
      || (item.catalogId !== null && item.catalogId !== undefined && typeof item.catalogId !== 'string')
      || (item.documentName !== null && item.documentName !== undefined && (typeof item.documentName !== 'string' || item.documentName.length > 255))
      || typeof item.createdAt !== 'number' || !Number.isFinite(item.createdAt)
      || (actor !== null && (actor === undefined || typeof actor.id !== 'number' || !Number.isSafeInteger(actor.id)
        || typeof actor.displayName !== 'string' || actor.displayName.length > 200))) {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document history is invalid.')
    }
    return {
      id: item.id, eventKind: item.eventKind,
      actor: actor === null ? null : { id: actor.id, displayName: actor.displayName },
      operationId: item.operationId ?? null,
      detail: null,
      createdAt: item.createdAt,
      catalogId: item.catalogId ?? null,
      documentName: item.documentName ?? null,
    }
  })
  return { version: 1, items }
}

/* jscpd:ignore-start -- each HTTP phase validates a distinct wire response and owns its abort semantics. */
async function readTransferPayload(req: UserDocRequest): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for await (const chunk of bodyChunks(req)) {
      const value = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array)
      bytes += value.byteLength
      if (bytes > TRANSFER_BODY_LIMIT) {
        throw new DocumentTransferHttpError(413, 'DOCUMENT_TRANSFER_TOO_LARGE', 'Document transfer request is too large.')
      }
      chunks.push(value)
    }
  } catch (error) {
    req.resume()
    throw error
  }
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid document transfer JSON.')
  }
  const value = object(decoded)
  if (value === undefined || value.version !== 1 || !Array.isArray(value.documents)
    || value.documents.length === 0 || value.documents.length > 50) {
    throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid document transfer request.')
  }
  const documents = value.documents.map((candidate) => {
    const item = object(candidate)
    if (!safeTransferDocId(item?.docId)) {
      throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid source document id.')
    }
    return { docId: item.docId }
  })
  const directory = value.directory
  if (directory !== undefined && (typeof directory !== 'string' || directory.length > 4096
    || (directory !== '' && !directory.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..' && !segment.includes('\\'))))) {
    throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid target document directory.')
  }
  const planId = value.planId
  if (planId !== undefined && (typeof planId !== 'string' || planId === '' || planId.length > 128)) {
    throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid transfer plan id.')
  }
  let targets: Record<string, unknown>[] | undefined
  if (value.targets !== undefined) {
    if (!Array.isArray(value.targets) || value.targets.length < 2 || value.targets.length > 20) {
      throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid transfer targets.')
    }
    targets = value.targets.map(target => transferScope(target))
  }
  return {
    version: 1,
    ...(planId === undefined ? {} : { planId }),
    source: transferScope(value.source),
    target: transferScope(value.target),
    ...(targets === undefined ? {} : { targets }),
    ...(directory === undefined ? {} : { directory }),
    documents,
  }
}

async function readTransferPayloadForScope(req: UserDocRequest): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for await (const chunk of bodyChunks(req)) {
      const value = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array)
      bytes += value.byteLength
      if (bytes > TRANSFER_BODY_LIMIT) {
        throw new DocumentTransferHttpError(413, 'DOCUMENT_TRANSFER_TOO_LARGE', 'Document scope listing request is too large.')
      }
      chunks.push(value)
    }
  } catch (error) {
    req.resume()
    throw error
  }
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid document scope listing JSON.')
  }
  const value = object(decoded)
  if (value === undefined || value.version !== 1) {
    throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid document scope listing request.')
  }
  const optionalString = (key: string, max: number): string | undefined => {
    const candidate = value[key]
    if (candidate === undefined) return undefined
    if (typeof candidate !== 'string' || candidate.length > max) {
      throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', `Invalid document scope listing ${key}.`)
    }
    return candidate
  }
  const directory = optionalString('directory', 4096)
  const cursor = optionalString('cursor', 4096)
  const query = optionalString('query', 255)
  const type = optionalString('type', 16)
  const sort = optionalString('sort', 32)
  const state = optionalString('state', 16)
  if (value.documentsOnly !== undefined && typeof value.documentsOnly !== 'boolean') {
    throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid directory listing mode.')
  }
  const rawLimit = value.limit
  if (rawLimit !== undefined && (!Number.isSafeInteger(rawLimit) || (rawLimit as number) < 1 || (rawLimit as number) > 100)) {
    throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid document scope listing limit.')
  }
  if (type !== undefined && !['all', 'image', 'pdf', 'text', 'other'].includes(type)) {
    throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid document scope listing type.')
  }
  if (sort !== undefined && !['date-desc', 'date-asc', 'name-asc', 'name-desc', 'size-desc', 'size-asc'].includes(sort)) {
    throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid document scope listing sort.')
  }
  if (state !== undefined && state !== 'active' && state !== 'trash') {
    throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid document scope listing state.')
  }
  return {
    version: 1,
    scope: transferScope(value.scope),
    ...(directory === undefined ? {} : { directory }),
    ...(cursor === undefined ? {} : { cursor }),
    ...(rawLimit === undefined ? {} : { limit: rawLimit }),
    ...(value.documentsOnly === true ? { documentsOnly: true } : {}),
    ...(query === undefined ? {} : { query }),
    ...(type === undefined ? {} : { type }),
    ...(sort === undefined ? {} : { sort }),
    ...(state === undefined ? {} : { state }),
  }
}

async function readTransferDirectoryCreatePayload(req: UserDocRequest): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for await (const chunk of bodyChunks(req)) {
      const value = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array)
      bytes += value.byteLength
      if (bytes > TRANSFER_BODY_LIMIT) throw new DocumentTransferHttpError(413, 'DOCUMENT_TRANSFER_TOO_LARGE', 'Document transfer request is too large.')
      chunks.push(value)
    }
  } catch (error) {
    // A rejected oversized body may still have unread keep-alive bytes. Drain
    // them before returning the error so the HTTP parser cannot attach them to
    // the next request on the same socket.
    req.resume()
    throw error
  }
  let decoded: unknown
  try { decoded = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown } catch {
    throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid document directory JSON.')
  }
  const value = object(decoded)
  if (value === undefined || value.version !== 1 || typeof value.name !== 'string' || !safeTransferDocId(value.name)
    || value.name.includes('/') || value.name.length > 255 || typeof value.directory !== 'string' || value.directory.length > 4096) {
    throw new DocumentTransferHttpError(400, 'INVALID_DOCUMENT_TRANSFER', 'Invalid document directory request.')
  }
  return { version: 1, scope: transferScope(value.scope), directory: value.directory, name: value.name }
}

async function transferDocuments(
  host: UserDocHttpHost,
  req: UserDocRequest,
  res: UserDocResponse,
): Promise<void> {
  const get = host.get
  const runtime = typeof get === 'function'
    ? get.call(host, 'gatewayRuntime') as Context['gatewayRuntime'] | undefined
    : undefined
  if (runtime === undefined) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer is unavailable.')
  }
  const payload = await readTransferPayload(req)
  const abort = abortFor(req, res)
  try {
    let response: Response
    try {
      response = await runtime.request('/internal/runtime/documents/transfer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: abort.signal,
        principal: true,
      })
    } catch (_error) {
      if (abort.signal.aborted) return
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer is unavailable.')
    }
    let body: unknown
    try {
      body = await responseJson(response)
    } catch {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer returned an invalid response.')
    }
    if (!response.ok) {
      const value = object(body)
      const code = typeof value?.error === 'string' ? value.error : 'DOCUMENT_TRANSFER_FAILED'
      const message = typeof value?.message === 'string' ? value.message : 'Document transfer failed.'
      throw new DocumentTransferHttpError(response.status, code, message)
    }
    if (!abort.signal.aborted) json(res, 200, safeTransferResponse(body))
  } finally {
    abort.dispose()
  }
}

async function transferPhase(host: UserDocHttpHost, req: UserDocRequest, res: UserDocResponse, path: string, plan: boolean): Promise<void> {
  const runtime = runtimeForCatalog(host)
  if (runtime === undefined) throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer is unavailable.')
  const payload = await readTransferPayload(req)
  const abort = abortFor(req, res)
  try {
    let response: Response
    try {
      response = await runtime.request(path, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: abort.signal, principal: true,
      })
    } catch {
      if (abort.signal.aborted) return
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer is unavailable.')
    }
    let body: unknown
    try { body = await responseJson(response) } catch { throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer returned an invalid response.') }
    if (!response.ok) {
      const value = object(body)
      throw new DocumentTransferHttpError(response.status, typeof value?.error === 'string' ? value.error : 'DOCUMENT_TRANSFER_FAILED', typeof value?.message === 'string' ? value.message : 'Document transfer failed.')
    }
    if (!abort.signal.aborted) json(res, 200, plan ? safeTransferPlan(body) : safeTransferResponse(body))
  } finally {
    abort.dispose()
  }
}

async function transferCapabilities(host: UserDocHttpHost, req: UserDocRequest, res: UserDocResponse): Promise<void> {
  const get = host.get
  const runtime = typeof get === 'function'
    ? get.call(host, 'gatewayRuntime') as Context['gatewayRuntime'] | undefined
    : undefined
  if (runtime === undefined) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer is unavailable.')
  }
  const abort = abortFor(req, res)
  try {
    let response: Response
    try {
      response = await runtime.request('/internal/runtime/documents/transfer/capabilities', {
        method: 'GET',
        signal: abort.signal,
        principal: true,
      })
    } catch {
      if (abort.signal.aborted) return
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer is unavailable.')
    }
    let body: unknown
    try {
      body = await responseJson(response)
    } catch {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer returned an invalid response.')
    }
    if (!response.ok) {
      const value = object(body)
      const code = typeof value?.error === 'string' ? value.error : 'DOCUMENT_TRANSFER_FAILED'
      const message = typeof value?.message === 'string' ? value.message : 'Document transfer failed.'
      throw new DocumentTransferHttpError(response.status, code, message)
    }
    if (!abort.signal.aborted) json(res, 200, safeTransferCapabilities(body))
  } finally {
    abort.dispose()
  }
}

async function transferList(host: UserDocHttpHost, req: UserDocRequest, res: UserDocResponse): Promise<void> {
  const get = host.get
  const runtime = typeof get === 'function'
    ? get.call(host, 'gatewayRuntime') as Context['gatewayRuntime'] | undefined
    : undefined
  if (runtime === undefined) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document transfer is unavailable.')
  }
  const payload = await readTransferPayloadForScope(req)
  const abort = abortFor(req, res)
  try {
    let response: Response
    try {
      response = await runtime.request('/internal/runtime/documents/transfer/list', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: abort.signal,
        principal: true,
      })
    } catch {
      if (abort.signal.aborted) return
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document listing is unavailable.')
    }
    let body: unknown
    try {
      body = await responseJson(response)
    } catch {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document listing returned an invalid response.')
    }
    if (!response.ok) {
      const value = object(body)
      const code = typeof value?.error === 'string' ? value.error : 'DOCUMENT_TRANSFER_FAILED'
      const message = typeof value?.message === 'string' ? value.message : 'Document listing failed.'
      throw new DocumentTransferHttpError(response.status, code, message)
    }
    if (!abort.signal.aborted) json(res, 200, safeTransferList(body))
  } finally {
    abort.dispose()
  }
}

async function transferDirectories(host: UserDocHttpHost, req: UserDocRequest, res: UserDocResponse): Promise<void> {
  const runtime = runtimeForCatalog(host)
  if (runtime === undefined) throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document directories are unavailable.')
  const payload = await readTransferPayloadForScope(req)
  const abort = abortFor(req, res)
  try {
    let response: Response
    try {
      response = await runtime.request('/internal/runtime/documents/transfer/directories', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: abort.signal, principal: true,
      })
    } catch {
      if (abort.signal.aborted) return
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document directories are unavailable.')
    }
    let body: unknown
    try { body = await responseJson(response) } catch { throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope document directories are invalid.') }
    if (!response.ok) {
      const value = object(body)
      throw new DocumentTransferHttpError(response.status, typeof value?.error === 'string' ? value.error : 'DOCUMENT_TRANSFER_FAILED', typeof value?.message === 'string' ? value.message : 'Document directory listing failed.')
    }
    if (!abort.signal.aborted) json(res, 200, safeTransferDirectories(body))
  } finally {
    abort.dispose()
  }
}

async function transferDirectoryCreate(host: UserDocHttpHost, req: UserDocRequest, res: UserDocResponse): Promise<void> {
  const runtime = runtimeForCatalog(host)
  if (runtime === undefined) throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope folder creation is unavailable.')
  const payload = await readTransferDirectoryCreatePayload(req)
  const abort = abortFor(req, res)
  try {
    let response: Response
    try {
      response = await runtime.request('/internal/runtime/documents/transfer/directories/create', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: abort.signal, principal: true,
      })
    } catch {
      if (abort.signal.aborted) return
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope folder creation is unavailable.')
    }
    let body: unknown
    try { body = await responseJson(response) } catch { throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope folder creation returned an invalid response.') }
    if (!response.ok) {
      const value = object(body)
      throw new DocumentTransferHttpError(response.status, typeof value?.error === 'string' ? value.error : 'DOCUMENT_TRANSFER_FAILED', typeof value?.message === 'string' ? value.message : 'Folder creation failed.')
    }
    const value = object(body)
    const directory = object(value?.directory)
    if (value?.version !== 1 || directory === undefined || !safeTransferDocId(directory.directoryId)
      || typeof directory.name !== 'string' || directory.name === '') {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_TRANSFER_UNAVAILABLE', 'Cross-scope folder creation returned invalid metadata.')
    }
    abort.signal.throwIfAborted()
    json(res, 201, {
      version: 1,
      scope: transferSummary(value.scope),
      directory: { directoryId: directory.directoryId, name: directory.name },
    })
  } finally {
    abort.dispose()
  }
}

async function catalogOverview(host: UserDocHttpHost, req: UserDocRequest, res: UserDocResponse): Promise<void> {
  const runtime = runtimeForCatalog(host)
  if (runtime === undefined) {
    throw new DocumentTransferHttpError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document metadata overview is unavailable.')
  }
  const abort = abortFor(req, res)
  try {
    let response: Response
    try {
      const runtimePath = new URL(req.url ?? '/', 'http://host')
      const query = new URLSearchParams()
      for (const key of ['q', 'type', 'sort', 'cursor', 'limit'] as const) {
        const value = runtimePath.searchParams.get(key)
        if (value !== null) query.set(key === 'q' ? 'query' : key, value)
      }
      response = await runtime.request(`/internal/runtime/documents/catalog/overview${query.toString() === '' ? '' : `?${query.toString()}`}`, {
        method: 'GET', signal: abort.signal, principal: true,
      })
    } catch {
      if (abort.signal.aborted) return
      throw new DocumentTransferHttpError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document metadata overview is unavailable.')
    }
    let body: unknown
    try { body = await responseJson(response) } catch {
      throw new DocumentTransferHttpError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document metadata overview is invalid.')
    }
    if (!response.ok) {
      const value = object(body)
      const code = typeof value?.error === 'string' ? value.error : 'DOCUMENT_CATALOG_UNAVAILABLE'
      const message = typeof value?.message === 'string' ? value.message : 'Document metadata overview is unavailable.'
      throw new DocumentTransferHttpError(response.status, code, message)
    }
    if (!abort.signal.aborted) json(res, 200, safeCatalogOverview(body))
  } finally {
    abort.dispose()
  }
}

async function catalogHistory(host: UserDocHttpHost, req: UserDocRequest, res: UserDocResponse): Promise<void> {
  const runtime = runtimeForCatalog(host)
  if (runtime === undefined) throw new DocumentTransferHttpError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document history is unavailable.')
  const abort = abortFor(req, res)
  try {
    let response: Response
    try { response = await runtime.request('/internal/runtime/documents/catalog/history', { method: 'GET', signal: abort.signal, principal: true }) } catch {
      if (abort.signal.aborted) return
      throw new DocumentTransferHttpError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document history is unavailable.')
    }
    let body: unknown
    try { body = await responseJson(response) } catch { throw new DocumentTransferHttpError(503, 'DOCUMENT_CATALOG_UNAVAILABLE', 'Document history is invalid.') }
    if (!response.ok) {
      const value = object(body)
      throw new DocumentTransferHttpError(response.status, typeof value?.error === 'string' ? value.error : 'DOCUMENT_CATALOG_UNAVAILABLE', typeof value?.message === 'string' ? value.message : 'Document history is unavailable.')
    }
    if (!abort.signal.aborted) json(res, 200, safeCatalogHistory(body))
  } finally {
    abort.dispose()
  }
}
/* jscpd:ignore-end */

function query(req: UserDocRequest): URL {
  return new URL(req.url ?? USERDOC_HTTP_PATH, 'http://dsh.internal')
}

function requiredQuery(url: URL, name: string): string {
  const value = url.searchParams.get(name)
  if (value === null || value === '') {
    throw new UserDocError(`Missing ${name}.`, INVALID_DOCUMENT_REF_CODE)
  }
  return value
}

function directoryQuery(url: URL): ReturnType<typeof UserDocDirectoryId> {
  return UserDocDirectoryId(url.searchParams.get('directory') ?? '')
}

interface ParsedListQuery {
  readonly documentsOnly: boolean
  readonly limit: number
  readonly offset: number
  readonly providerCursor?: string
  readonly query: string
  readonly type: UserDocListType
  readonly sort: UserDocListSort
  readonly fingerprint: string
}

function listType(value: string | null): UserDocListType {
  if (value === null || value === '') return 'all'
  if (value === 'all' || value === 'image' || value === 'pdf' || value === 'text' || value === 'other') return value
  throw new UserDocError('Document type filter is invalid.', DOCUMENT_LIST_QUERY_CODE)
}

function listSort(value: string | null): UserDocListSort {
  if (value === null || value === '') return 'date-desc'
  if (value === 'date-desc' || value === 'date-asc' || value === 'name-asc'
    || value === 'name-desc' || value === 'size-desc' || value === 'size-asc') return value
  throw new UserDocError('Document sort is invalid.', DOCUMENT_LIST_QUERY_CODE)
}

function pageCursor(cursor: string | null, fingerprint: string): {
  readonly offset: number
  readonly providerCursor?: string
} {
  if (cursor === null || cursor === '') return { offset: 0 }
  if (cursor.length > 4096) throw new UserDocError('Document cursor is invalid.', DOCUMENT_LIST_QUERY_CODE)
  let decoded: unknown
  try {
    const encoded = Buffer.from(cursor, 'base64url')
    if (encoded.toString('base64url') !== cursor) throw new Error('non-canonical cursor')
    decoded = JSON.parse(encoded.toString('utf8')) as unknown
  } catch {
    throw new UserDocError('Document cursor is invalid.', DOCUMENT_LIST_QUERY_CODE)
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
    throw new UserDocError('Document cursor is invalid.', DOCUMENT_LIST_QUERY_CODE)
  }
  const value = decoded as { version?: unknown; kind?: unknown; offset?: unknown; cursor?: unknown; fingerprint?: unknown }
  if (value.fingerprint !== fingerprint) {
    throw new UserDocError('Document cursor is invalid.', DOCUMENT_LIST_QUERY_CODE)
  }
  if ((value.version === undefined || value.version === 1) && value.kind !== 'provider'
    && Number.isSafeInteger(value.offset) && (value.offset as number) >= 0
    && (value.offset as number) <= DOCUMENT_PAGE_MAX_OFFSET) {
    return { offset: value.offset as number }
  }
  if (value.version === 1 && value.kind === 'provider' && typeof value.cursor === 'string'
    && value.cursor !== '' && value.cursor.length <= 2048) {
    return { offset: 0, providerCursor: value.cursor }
  }
  throw new UserDocError('Document cursor is invalid.', DOCUMENT_LIST_QUERY_CODE)
}

function cursorForOffset(offset: number, fingerprint: string): string {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > DOCUMENT_PAGE_MAX_OFFSET) {
    throw new UserDocError('Document cursor is invalid.', DOCUMENT_LIST_QUERY_CODE)
  }
  return Buffer.from(JSON.stringify({ version: 1, kind: 'offset', offset, fingerprint }), 'utf8').toString('base64url')
}

function cursorForProvider(cursor: string, fingerprint: string): string {
  if (cursor === '' || cursor.length > 2048) {
    throw new UserDocError('Document provider returned an invalid cursor.', DOCUMENT_LIST_QUERY_CODE)
  }
  return Buffer.from(JSON.stringify({ version: 1, kind: 'provider', cursor, fingerprint }), 'utf8').toString('base64url')
}

function documentBucket(mediaType: string): UserDocListType {
  if (mediaType.startsWith('image/')) return 'image'
  if (mediaType === 'application/pdf') return 'pdf'
  if (mediaType.startsWith('text/') || mediaType === 'application/json' || mediaType === 'application/xml'
    || mediaType === 'application/x-yaml' || mediaType === 'application/javascript'
    || mediaType.endsWith('+json') || mediaType.endsWith('+xml')) return 'text'
  return 'other'
}

function inlinePreviewMedia(mediaType: string): boolean {
  return mediaType.startsWith('image/') || mediaType === 'application/pdf'
    || mediaType.startsWith('text/') || mediaType === 'application/json'
    || mediaType === 'application/xml' || mediaType === 'application/x-yaml'
    || mediaType === 'application/javascript' || mediaType.endsWith('+json') || mediaType.endsWith('+xml')
}

function parseListQuery(url: URL, state: 'active' | 'trash' = 'active'): ParsedListQuery {
  const rawLimit = url.searchParams.get('limit')
  const limit = rawLimit === null || rawLimit === '' ? USERDOC_PAGE_DEFAULT : Number(rawLimit)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > USERDOC_PAGE_LIMIT) {
    throw new UserDocError('Document page size is invalid.', DOCUMENT_LIST_QUERY_CODE)
  }
  const query = url.searchParams.get('q') ?? ''
  if (query.length > 255) throw new UserDocError('Document search is too long.', DOCUMENT_LIST_QUERY_CODE)
  const requestedState = url.searchParams.get('state')
  if (requestedState !== null && requestedState !== '' && requestedState !== state) {
    throw new UserDocError('Document list state is invalid for this route.', DOCUMENT_LIST_QUERY_CODE)
  }
  const type = listType(url.searchParams.get('type'))
  const sort = listSort(url.searchParams.get('sort'))
  const documentsOnly = state === 'active' && url.searchParams.get('documentsOnly') === 'true'
  const fingerprint = JSON.stringify({
    directory: url.searchParams.get('directory') ?? '',
    ...(documentsOnly ? { documentsOnly } : {}),
    query,
    type,
    sort,
    state,
  })
  const decodedCursor = pageCursor(url.searchParams.get('cursor'), fingerprint)
  return {
    documentsOnly,
    limit,
    offset: decodedCursor.offset,
    ...(decodedCursor.providerCursor === undefined ? {} : { providerCursor: decodedCursor.providerCursor }),
    query,
    type,
    sort,
    fingerprint,
  }
}

interface PageableDocumentRow {
  readonly docId: UserDocId
  readonly name: string
  readonly bytes: number
  readonly mediaType: string
}

function pageRows<T extends PageableDocumentRow>(
  rows: readonly T[],
  options: ParsedListQuery,
  dateOf: (row: T) => number,
): { documents: T[]; totalDocuments: number; nextCursor?: string } {
  const needle = options.query.trim().toLowerCase()
  const filtered = rows.filter((document) => {
    if (needle !== '' && !document.name.toLowerCase().includes(needle)) return false
    return options.type === 'all' || documentBucket(document.mediaType) === options.type
  })
  const ordered = [...filtered].sort((left, right) => {
    let result = 0
    if (options.sort.startsWith('date')) result = dateOf(left) - dateOf(right)
    else if (options.sort.startsWith('name')) result = left.name.localeCompare(right.name)
    else result = left.bytes - right.bytes
    const direction = options.sort.endsWith('asc') ? 1 : -1
    if (result !== 0) return direction * result
    return left.docId.localeCompare(right.docId)
  })
  const documents = ordered.slice(options.offset, options.offset + options.limit)
  const nextOffset = options.offset + documents.length
  return {
    documents,
    totalDocuments: ordered.length,
    ...(nextOffset < ordered.length ? { nextCursor: cursorForOffset(nextOffset, options.fingerprint) } : {}),
  }
}

async function pageListing(
  store: UserDocStoreApi, directoryId: UserDocDirectoryId, options: ParsedListQuery, signal: AbortSignal,
) {
  const query: UserDocListQuery = {
    ...(options.providerCursor === undefined ? {} : { cursor: options.providerCursor }),
    ...(options.documentsOnly ? { documentsOnly: true } : {}),
    limit: options.limit, query: options.query, type: options.type, sort: options.sort, state: 'active',
  }
  const page = typeof store.listDirectoryPage === 'function'
    ? await store.listDirectoryPage(directoryId, query, signal)
    : await defaultUserDocDirectoryPage(store, directoryId, {
      ...query, cursor: options.providerCursor ?? String(options.offset),
    }, signal)
  return wrapProviderCursor(page, options)
}

function pageTrashListing(documents: readonly UserDocTrashRef[], options: ParsedListQuery): UserDocTrashPage {
  return pageRows(documents, options, document => document.trashedAt)
}

function wrapProviderCursor<T extends { readonly nextCursor?: string }>(
  page: T,
  options: ParsedListQuery,
): Omit<T, 'nextCursor'> & { readonly nextCursor?: string } {
  const { nextCursor, ...rest } = page
  return {
    ...rest,
    ...(nextCursor === undefined ? {} : { nextCursor: cursorForProvider(nextCursor, options.fingerprint) }),
  }
}

function requiredDirectoryQuery(url: URL, name: string): ReturnType<typeof UserDocDirectoryId> {
  return UserDocDirectoryId(requiredQuery(url, name))
}

interface RequestAbort {
  readonly signal: AbortSignal
  /** Remove request/response listeners after the operation settles. */
  dispose(): void
}

function abortFor(req: UserDocRequest, res: UserDocResponse): RequestAbort {
  const controller = new AbortController()
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    req.removeListener('aborted', abort)
    res.removeListener('close', onResponseClose)
    res.removeListener('finish', onResponseFinish)
  }
  const abort = (): void => {
    if (!controller.signal.aborted) controller.abort(new Error('HTTP client disconnected.'))
    dispose()
  }
  const onResponseClose = (): void => { if (!res.writableEnded) abort(); else dispose() }
  const onResponseFinish = (): void => { dispose() }
  req.once('aborted', abort)
  res.once('close', onResponseClose)
  res.once('finish', onResponseFinish)
  if (res.destroyed) abort()
  return { signal: controller.signal, dispose }
}

/* jscpd:ignore-start -- each node:http carrier keeps its own backpressure
 * wait; sharing one would add a package dependency edge for a small socket
 * utility (client-connection's http-bridge carries the same loop). */
/** Wait for a backpressured response to drain or close without retaining the losing listener. */
async function waitForResponseWritable(res: UserDocResponse): Promise<'drain' | 'close'> {
  if (res.destroyed || res.writableEnded) return 'close'
  return new Promise<'drain' | 'close'>((resolve) => {
    let settled = false
    const finish = (event: 'drain' | 'close'): void => {
      if (settled) return
      settled = true
      res.removeListener('drain', onDrain)
      res.removeListener('close', onClose)
      resolve(event)
    }
    const onDrain = (): void => { finish('drain') }
    const onClose = (): void => { finish('close') }
    res.once('drain', onDrain)
    res.once('close', onClose)
    if (res.destroyed || res.writableEnded) finish('close')
  })
}
/* jscpd:ignore-end */

function publicRef(ref: UserDocRef): UserDocRef {
  // A browser only needs the opaque id and display metadata. The real path is
  // retained inside the runtime for prompt/file-tool access and never crosses
  // the HTTP response boundary.
  return { ...ref, path: '' }
}

function publicDirectoryRef(ref: UserDocDirectoryRef): UserDocDirectoryRef {
  return { ...ref, path: '' }
}

async function beginUpload(host: UserDocHttpHost, req: UserDocRequest, res: UserDocResponse): Promise<void> {
  authorizeDocumentAction(host, 'write')
  const input = parseUploadBegin(await readJsonBody(req))
  uploadStatus(res, await host.userDocs.beginUpload(input, uploadOwnerId(host)))
}

async function inspectUpload(host: UserDocHttpHost, res: UserDocResponse, rawId: string): Promise<void> {
  authorizeDocumentAction(host, 'write')
  const session = await host.userDocs.inspectUpload(uploadIdFrom(rawId), undefined, uploadOwnerId(host))
  if (session.state === 'complete' && session.ref !== undefined) await syncCatalog(host, [session.ref], false, 'upload', [], true)
  uploadStatus(res, session)
}

async function writeUploadChunk(
  host: UserDocHttpHost,
  req: UserDocRequest,
  res: UserDocResponse,
  rawId: string,
  rawIndex: string,
): Promise<void> {
  authorizeDocumentAction(host, 'write')
  const uploadId = uploadIdFrom(rawId)
  const index = parseUploadIndex(rawIndex)
  const ownerId = uploadOwnerId(host)
  const abort = abortFor(req, res)
  try {
    const session = await host.userDocs.inspectUpload(uploadId, abort.signal, ownerId)
    abort.signal.throwIfAborted()
    if (session.state !== 'uploading') {
      req.resume()
      uploadStatus(res, session)
      return
    }
    const range = parseUploadRange(singleHeader(req.headers['content-range']))
    const expectedLength = range.end - range.start + 1
    const declared = singleHeader(req.headers['content-length'])
    const contentLength = declared === undefined ? NaN : Number(declared)
    if (!Number.isSafeInteger(contentLength) || contentLength !== expectedLength
      || expectedLength > session.chunkBytes) {
      req.resume()
      throw new UserDocError('Upload chunk length is invalid.', DOCUMENT_UPLOAD_RANGE_CODE)
    }
    const sha256 = singleHeader(req.headers['x-dsh-chunk-sha256'])
    if (typeof sha256 !== 'string') {
      req.resume()
      throw new UserDocError('Upload chunk hash is missing.', DOCUMENT_UPLOAD_HASH_CODE)
    }
    const updated = await host.userDocs.writeUploadChunk(uploadId, {
      index,
      start: range.start,
      end: range.end,
      total: range.total,
      sha256: sha256.toLowerCase(),
      body: Readable.toWeb(Readable.from(req)) as ReadableStream<Uint8Array>,
    } satisfies UserDocUploadChunk, abort.signal, ownerId)
    if (!abort.signal.aborted) uploadStatus(res, updated)
  } catch (error) {
    req.resume()
    if (!res.writableEnded && !abort.signal.aborted) failure(res, error)
  } finally {
    abort.dispose()
  }
}

async function completeUpload(host: UserDocHttpHost, req: UserDocRequest, res: UserDocResponse, rawId: string): Promise<void> {
  authorizeDocumentAction(host, 'write')
  const value = await readJsonBody(req)
  if (value.version !== 1 || typeof value.sha256 !== 'string') {
    throw new UserDocError('Final upload metadata is invalid.', DOCUMENT_UPLOAD_HASH_CODE)
  }
  const session = await host.userDocs.completeUpload(uploadIdFrom(rawId), value.sha256.toLowerCase(), undefined, uploadOwnerId(host))
  if (session.state === 'complete' && session.ref !== undefined) await syncCatalog(host, [session.ref], false, 'upload', [], true)
  uploadStatus(res, session)
}

async function cancelUpload(host: UserDocHttpHost, res: UserDocResponse, rawId: string): Promise<void> {
  authorizeDocumentAction(host, 'write')
  await host.userDocs.cancelUpload(uploadIdFrom(rawId), undefined, uploadOwnerId(host))
  res.writeHead(204, { 'cache-control': 'no-store' })
  res.end()
}

function removedOneShotUpload(req: UserDocRequest, res: UserDocResponse): void {
  req.resume()
  json(res, 426, {
    error: {
      code: DOCUMENT_UPLOAD_PROTOCOL_CODE,
      message: 'Use the resumable document upload protocol.',
    },
  } satisfies ErrorBody)
}

/**
 * Read a folder `name` query parameter with the same leaf semantics the
 * document-name rule applies to uploads: a value containing a separator is a
 * malformed name, not a path to be trimmed to its leaf.
 */
function folderNameQuery(url: URL): string {
  const name = requiredQuery(url, 'name')
  if (name.includes('/') || name.includes('\\')) {
    throw new UserDocError('Document directory name is invalid.', INVALID_DOCUMENT_DIRECTORY_CODE)
  }
  return name
}

async function createFolder(host: UserDocHttpHost, res: UserDocResponse, url: URL): Promise<void> {
  authorizeDocumentAction(host, 'write')
  const created = await host.userDocs.createDirectory(directoryQuery(url), folderNameQuery(url))
  json(res, 201, publicDirectoryRef(created))
}

/** A later listing can reconcile metadata after the store commits the change. */
async function reportCatalogUpdate(
  res: UserDocResponse,
  ref: UserDocRef | UserDocDirectoryRef,
  synchronize: () => Promise<void>,
): Promise<void> {
  try {
    await synchronize()
  } catch {
    json(res, 200, { ...ref, catalogSyncPending: true })
    return
  }
  json(res, 200, ref)
}

async function renameFolder(host: UserDocHttpHost, res: UserDocResponse, url: URL): Promise<void> {
  authorizeDocumentAction(host, 'write')
  const directoryId = requiredDirectoryQuery(url, 'id')
  const descendants = await documentsUnderDirectory(host, directoryId)
  const selections = descendants.length === 0 ? [] : await authorizeCatalogMutation(host, 'move', descendants.map(document => document.docId))
  const expected = runtimeForCatalog(host) === undefined ? undefined : selections.map(selection => activeSelection(selection))
  const renamed = expected === undefined ? await host.userDocs.renameDirectory(directoryId, folderNameQuery(url))
    : await host.userDocs.renameDirectory(directoryId, folderNameQuery(url), expected)
  await reportCatalogUpdate(res, publicDirectoryRef(renamed), async () =>
    syncCatalog(host, await host.userDocs.list(), true, 'legacy', [], true))
}

async function deleteFolder(host: UserDocHttpHost, res: UserDocResponse, url: URL): Promise<void> {
  authorizeDocumentAction(host, 'write')
  const directoryId = requiredDirectoryQuery(url, 'id')
  const descendants = await documentsUnderDirectory(host, directoryId)
  if (descendants.length > 0) await authorizeCatalogMutation(host, 'delete', descendants.map(document => document.docId))
  await host.userDocs.removeDirectory(directoryId)
  res.writeHead(204, { 'cache-control': 'no-store' })
  res.end()
}

async function moveDocument(host: UserDocHttpHost, res: UserDocResponse, url: URL): Promise<void> {
  authorizeDocumentAction(host, 'write')
  const docId = UserDocId(requiredQuery(url, 'id'))
  await reconcileCatalogTarget(host, docId)
  const [selection] = await authorizeCatalogMutation(host, 'move', [docId])
  const expected = activeSelection(selection)
  const moved = expected === undefined ? await host.userDocs.move(docId, directoryQuery(url))
    : await host.userDocs.move(docId, directoryQuery(url), expected)
  await reportCatalogUpdate(res, publicRef(moved), () =>
    syncCatalog(host, [moved], false, 'legacy', [], true))
}

async function download(host: UserDocHttpHost, req: UserDocRequest, res: UserDocResponse, url: URL): Promise<void> {
  authorizeDocumentAction(host, 'read')
  const docId = UserDocId(requiredQuery(url, 'id'))
  const requestState: { disconnected: unknown } = { disconnected: false }
  const responseDestroyed = (): boolean => (res as unknown as { destroyed?: unknown }).destroyed === true
  let opened: Awaited<ReturnType<UserDocStore['openRead']>> | undefined
  const abort = (): void => {
    requestState.disconnected = true
    void opened?.body.cancel().catch(() => {})
  }
  const onResponseClose = (): void => { if (!res.writableEnded) abort() }
  req.once('aborted', abort)
  res.once('close', onResponseClose)
  try {
    if (responseDestroyed()) return
    opened = await host.userDocs.openRead(docId)
    if (requestState.disconnected === true || responseDestroyed()) return
    const inline = url.searchParams.get('inline') === '1' && inlinePreviewMedia(opened.ref.mediaType)
    if (url.searchParams.get('inline') === '1' && !inline) {
      await opened.body.cancel()
      res.writeHead(415, { 'cache-control': 'no-store' })
      res.end()
      return
    }
    const frameAncestors = inline && opened.ref.mediaType === 'application/pdf' ? "'self'" : "'none'"
    const headers = {
      'content-type': opened.ref.mediaType,
      'content-length': String(opened.ref.bytes),
      'last-modified': new Date(opened.ref.modifiedAt).toUTCString(),
      'content-disposition': inline ? 'inline' : `attachment; filename*=UTF-8''${encodeURIComponent(opened.ref.name)}`,
      'x-content-type-options': 'nosniff',
      ...(opened.ref.identity === undefined ? {} : {
        [USERDOC_IDENTITY_HEADER]: Buffer.from(JSON.stringify(opened.ref.identity)).toString('base64url'),
      }),
      ...(inline ? {
        'content-security-policy': `default-src 'none'; img-src 'self' data:; frame-ancestors ${frameAncestors}; sandbox`,
      } : {}),
      // Stored bytes are the contract: no-transform keeps the response
      // compression layer from hiding content-length or rewriting the body.
      'cache-control': 'private, no-store, no-transform',
    }
    res.writeHead(200, headers)
    if (req.method === 'HEAD') {
      await opened.body.cancel()
      res.end()
      return
    }
    for await (const chunk of opened.body as unknown as AsyncIterable<Uint8Array>) {
      if (requestState.disconnected === true || responseDestroyed()) break
      if (!res.write(chunk) && await waitForResponseWritable(res) === 'close') break
      if (requestState.disconnected === true || responseDestroyed()) break
    }
    if (requestState.disconnected !== true && !responseDestroyed() && !res.writableEnded) res.end()
  } catch (error) {
    // Opening the document happens before any response headers are committed;
    // let the outer route map provider errors to its stable JSON envelope.
    if (opened === undefined) throw error
    if (requestState.disconnected !== true && !responseDestroyed()) res.destroy(error as Error)
  } finally {
    req.removeListener('aborted', abort)
    res.removeListener('close', onResponseClose)
    if (requestState.disconnected === true || responseDestroyed()) await opened?.body.cancel().catch(() => {})
  }
}

async function listTrashDocuments(host: UserDocHttpHost, req: UserDocRequest, res: UserDocResponse): Promise<void> {
  authorizeDocumentAction(host, 'read')
  const abort = abortFor(req, res)
  try {
    const paged = req.url !== undefined && new URL(req.url, 'http://dsh.internal').searchParams.toString() !== ''
    if (!paged) {
      const documents = await host.userDocs.listTrash(abort.signal)
      if (!abort.signal.aborted) json(res, 200, { version: 1, documents })
      return
    }
    const url = query(req)
    const options = parseListQuery(url, 'trash')
    const listPage = host.userDocs.listTrashPage
    let page: UserDocTrashPage
    if (typeof listPage === 'function') {
      const providerPage = await listPage.call(host.userDocs, {
        ...(options.providerCursor === undefined ? {} : { cursor: options.providerCursor }),
        limit: options.limit,
        query: options.query,
        type: options.type,
        sort: options.sort,
        state: 'trash',
      }, abort.signal)
      page = wrapProviderCursor(providerPage, options)
    } else {
      const documents = await host.userDocs.listTrash(abort.signal)
      page = pageTrashListing(documents, options)
    }
    if (!abort.signal.aborted) json(res, 200, { version: 1, ...page })
  } finally {
    abort.dispose()
  }
}

async function trashDocument(host: UserDocHttpHost, res: UserDocResponse, url: URL): Promise<void> {
  authorizeDocumentAction(host, 'write', true)
  const docId = UserDocId(requiredQuery(url, 'id'))
  const identity = optionalDocumentIdentity(url)
  const trashId = optionalTrashId(url)
  const target = { ...identity, ...(trashId === undefined ? {} : { trashId }) }
  await reconcileCatalogTarget(host, docId)
  await reconcileCatalogTrash(host, docId, trashId)
  const authorization = await authorizeTrashRequest(host, docId, target)
  if (authorization.alreadyTrashed !== undefined) {
    json(res, 200, { version: 1, document: authorization.alreadyTrashed })
    return
  }
  let trashed: UserDocTrashRef
  try {
    const expected = activeSelection(authorization.selection)
    trashed = expected === undefined ? await host.userDocs.trash(docId) : await host.userDocs.trash(docId, undefined, expected)
  } catch (error) {
    if (!(error instanceof UserDocError) || error.code !== DOCUMENT_TRASHED_CODE) throw error
    const selected = authorization.selection
    const existing = await authorizeRetainedTrash(host, docId, {
      ...target,
      ...(selected === undefined ? {} : { incarnationId: selected.incarnationId, revision: selected.revision }),
    }, error)
    trashed = existing.alreadyTrashed
  }
  await syncCatalog(host, [], false, 'legacy', [trashRemoval(trashed)], true)
  json(res, 200, { version: 1, document: trashed })
}

async function restoreDocument(host: UserDocHttpHost, res: UserDocResponse, url: URL): Promise<void> {
  authorizeDocumentAction(host, 'write', true)
  const docId = UserDocId(requiredQuery(url, 'id'))
  const identity = optionalDocumentIdentity(url)
  const trashId = optionalTrashId(url)
  await reconcileCatalogTrash(host, docId, trashId)
  const [selection] = await authorizeCatalogMutation(host, 'restore', [{ docId, ...identity, ...(trashId === undefined ? {} : { trashId }) }])
  const directory = url.searchParams.get('directory') ?? undefined
  const name = url.searchParams.get('name') ?? undefined
  const expected = retainedSelection(selection)
  const restored = expected === undefined ? await host.userDocs.restore(
    docId,
    directory === undefined ? undefined : UserDocDirectoryId(directory),
    name,
  ) : await host.userDocs.restore(docId, directory === undefined ? undefined : UserDocDirectoryId(directory), name, undefined, expected)
  // Restore consumed the trash entry. A later listing can reconcile its metadata.
  let catalogSyncPending = false
  try {
    await syncCatalog(host, [restored], false, 'legacy', [], true)
  } catch (error) {
    if (!(error instanceof DocumentCatalogAuthorizationError || error instanceof DocumentAuthorizationUnavailableError)) throw error
    catalogSyncPending = true
  }
  json(res, 200, { version: 1, document: publicRef(restored), ...(catalogSyncPending ? { catalogSyncPending } : {}) })
}

async function purgeDocument(host: UserDocHttpHost, res: UserDocResponse, url: URL): Promise<void> {
  authorizeDocumentAction(host, 'write', true)
  const docId = UserDocId(requiredQuery(url, 'id'))
  const identity = optionalDocumentIdentity(url)
  const trashId = optionalTrashId(url)
  await reconcileCatalogTrash(host, docId, trashId)
  const [selection] = await authorizeCatalogMutation(host, 'purge', [{ docId, ...identity, ...(trashId === undefined ? {} : { trashId }) }])
  const removal = purgeRemoval(selection)
  if (runtimeForCatalog(host) !== undefined && removal === undefined) {
    throw new DocumentAuthorizationUnavailableError()
  }
  const expected = retainedSelection(selection)
  if (expected === undefined) await host.userDocs.purge(docId)
  else await host.userDocs.purge(docId, undefined, expected)
  const runtime = runtimeForCatalog(host)
  if (runtime?.request !== undefined) {
    // oxlint-disable-next-line typescript/no-non-null-assertion -- runtime catalog admission above requires the selected purge removal.
    await syncCatalog(host, [], false, 'legacy', [removal!], true)
  } else {
    await queueCatalogSync(host, [], false, 'legacy', [docId])
  }
  res.writeHead(204, { 'cache-control': 'no-store' })
  res.end()
}

/**
 * Handle the document subtree after Connection has admitted the request authority.
 * @param host - document store plus catalog/attachment hooks the route reports through.
 * @param req - incoming HTTP request; a minimal `{ method, url, headers, body }` face is accepted.
 * @param res - response that the route owns; a minimal `{ writeHead, end, ... }` face is accepted.
 */
export async function handleUserDocHttp(host: UserDocHttpHost, req: UserDocRequest, res: UserDocResponse): Promise<void> {
  const url = query(req)
  try {
    if (url.pathname === USERDOC_UPLOADS_PATH && req.method === 'POST') {
      await beginUpload(host, req, res)
      return
    }
    const uploadChunk = new RegExp(`^${USERDOC_UPLOADS_PATH}/([^/]+)/chunks/([^/]+)$`, 'u').exec(url.pathname)
    if (uploadChunk !== null && req.method === 'PUT') {
      await writeUploadChunk(host, req, res, uploadChunk[1] ?? '', uploadChunk[2] ?? '')
      return
    }
    const uploadComplete = new RegExp(`^${USERDOC_UPLOADS_PATH}/([^/]+)/complete$`, 'u').exec(url.pathname)
    if (uploadComplete !== null && req.method === 'POST') {
      await completeUpload(host, req, res, uploadComplete[1] ?? '')
      return
    }
    const uploadSession = new RegExp(`^${USERDOC_UPLOADS_PATH}/([^/]+)$`, 'u').exec(url.pathname)
    if (uploadSession !== null && req.method === 'GET') {
      await inspectUpload(host, res, uploadSession[1] ?? '')
      return
    }
    if (uploadSession !== null && req.method === 'DELETE') {
      await cancelUpload(host, res, uploadSession[1] ?? '')
      return
    }
    if (url.pathname === USERDOC_TRASH_PATH && req.method === 'GET') {
      await listTrashDocuments(host, req, res)
      return
    }
    if (url.pathname === USERDOC_TRASH_PATH && req.method === 'POST') {
      await trashDocument(host, res, url)
      return
    }
    if (url.pathname === USERDOC_RESTORE_PATH && req.method === 'POST') {
      await restoreDocument(host, res, url)
      return
    }
    if (url.pathname === USERDOC_PURGE_PATH && req.method === 'DELETE') {
      await purgeDocument(host, res, url)
      return
    }
    if (url.pathname === USERDOC_HTTP_PATH && req.method === 'GET') {
      authorizeDocumentAction(host, 'read')
      const abort = abortFor(req, res)
      try {
        const paged = url.searchParams.has('cursor') || url.searchParams.has('limit')
          || url.searchParams.has('q') || url.searchParams.has('type') || url.searchParams.has('sort')
          || url.searchParams.has('state') || url.searchParams.has('documentsOnly')
        const listOptions = paged ? parseListQuery(url, 'active') : undefined
        if (url.searchParams.has('directory')) {
          const directoryId = directoryQuery(url)
          const listing = listOptions === undefined
            ? await host.userDocs.listDirectory(directoryId, abort.signal)
            : await pageListing(host.userDocs, directoryId, listOptions, abort.signal)
          if (!abort.signal.aborted) {
            const response = listOptions === undefined ? {
              ...listing,
              totalDocuments: listing.documents.length,
            } : listing
            json(res, 200, {
              limits: host.userDocs.limits,
              ...response,
              ...(listOptions !== undefined && 'nextCursor' in response && response.nextCursor !== undefined
                ? { nextCursor: response.nextCursor }
                : {}),
              documents: response.documents.map(publicRef),
              directories: response.directories.map(publicDirectoryRef),
            })
            // Catalog reconciliation is metadata maintenance and must not delay
            // the document page that the user is waiting to see.
            await queueCatalogSync(host, listing.documents, false)
          }
        } else {
          const documents = listOptions === undefined ? await host.userDocs.list(abort.signal) : undefined
          if (!abort.signal.aborted) {
            const response = listOptions === undefined
              ? {
                documents: documents ?? [],
                totalDocuments: documents?.length ?? 0,
              }
              : typeof host.userDocs.listDirectoryPage === 'function'
                ? await pageListing(host.userDocs, UserDocDirectoryId(''), listOptions, abort.signal)
                : {
                  directoryId: UserDocDirectoryId(''), directories: [],
                  ...pageRows(await host.userDocs.list(abort.signal), listOptions, document => document.modifiedAt),
                }
            abort.signal.throwIfAborted()
            json(res, 200, {
              limits: host.userDocs.limits,
              ...response,
              documents: response.documents.map(publicRef),
              ...('directories' in response ? { directories: response.directories.map(publicDirectoryRef) } : {}),
            })
            // A full reconciliation runs after the response; mutation
            // authorization remains synchronous on its dedicated path.
            await queueCatalogSync(host, documents ?? response.documents, listOptions === undefined)
          }
        }
      } finally {
        abort.dispose()
      }
      return
    }
    if (url.pathname === `${USERDOC_HTTP_PATH}/directories` && req.method === 'GET') {
      authorizeDocumentAction(host, 'read')
      const abort = abortFor(req, res)
      try {
        const directories = await host.userDocs.listDirectories(abort.signal)
        if (!abort.signal.aborted) json(res, 200, { directories: directories.map(publicDirectoryRef) })
      } finally {
        abort.dispose()
      }
      return
    }
    if (url.pathname === USERDOC_TRANSFER_PATH && req.method === 'POST') {
      await transferDocuments(host, req, res)
      return
    }
    if (url.pathname === USERDOC_TRANSFER_PLAN_PATH && req.method === 'POST') {
      await transferPhase(host, req, res, '/internal/runtime/documents/transfer/plan', true)
      return
    }
    if (url.pathname === USERDOC_TRANSFER_COMMIT_PATH && req.method === 'POST') {
      await transferPhase(host, req, res, '/internal/runtime/documents/transfer/commit', false)
      return
    }
    if (url.pathname === USERDOC_TRANSFER_RETRY_PATH && req.method === 'POST') {
      await transferPhase(host, req, res, '/internal/runtime/documents/transfer/retry', false)
      return
    }
    if (url.pathname === USERDOC_TRANSFER_LIST_PATH && req.method === 'POST') {
      await transferList(host, req, res)
      return
    }
    if (url.pathname === USERDOC_TRANSFER_DIRECTORIES_PATH && req.method === 'POST') {
      await transferDirectories(host, req, res)
      return
    }
    if (url.pathname === USERDOC_TRANSFER_DIRECTORY_CREATE_PATH && req.method === 'POST') {
      await transferDirectoryCreate(host, req, res)
      return
    }
    if (url.pathname === USERDOC_CATALOG_OVERVIEW_PATH && req.method === 'GET') {
      authorizeDocumentAction(host, 'read')
      await catalogOverview(host, req, res)
      return
    }
    if (url.pathname === USERDOC_CATALOG_HISTORY_PATH && req.method === 'GET') {
      authorizeDocumentAction(host, 'read')
      await catalogHistory(host, req, res)
      return
    }
    if (url.pathname === `${USERDOC_TRANSFER_PATH}/capabilities` && req.method === 'GET') {
      await transferCapabilities(host, req, res)
      return
    }
    if (url.pathname === USERDOC_HTTP_PATH && req.method === 'POST') {
      authorizeDocumentAction(host, 'write')
      removedOneShotUpload(req, res)
      return
    }
    if (url.pathname === `${USERDOC_HTTP_PATH}/content` && (req.method === 'GET' || req.method === 'HEAD')) {
      await download(host, req, res, url)
      return
    }
    if (url.pathname === USERDOC_HTTP_PATH && req.method === 'DELETE') {
      authorizeDocumentAction(host, 'write')
      const docId = UserDocId(requiredQuery(url, 'id'))
      const identity = optionalDocumentIdentity(url)
      const trashId = optionalTrashId(url)
      await reconcileCatalogTarget(host, docId)
      await reconcileCatalogTrash(host, docId, trashId)
      const authorization = await authorizeTrashRequest(host, docId, {
        ...identity, ...(trashId === undefined ? {} : { trashId }),
      })
      if (authorization.alreadyTrashed !== undefined) {
        res.writeHead(204, { 'cache-control': 'no-store' })
        res.end()
        return
      }
      let removal: DocumentCatalogRemoval | undefined
      try {
        const expected = activeSelection(authorization.selection)
        removal = trashRemoval(expected === undefined ? await host.userDocs.trash(docId)
          : await host.userDocs.trash(docId, undefined, expected))
      } catch (error) {
        if (!(error instanceof UserDocError)
          || (error.code !== DOCUMENT_NOT_FOUND_CODE && error.code !== DOCUMENT_TRASHED_CODE
            && error.code !== DOCUMENT_UPLOAD_PROTOCOL_CODE)) throw error
        if (error.code === DOCUMENT_TRASHED_CODE) {
          await assertActiveDocumentAbsent(host, docId)
          const matches = (await host.userDocs.listTrash()).filter(item => item.docId === docId)
          const existing = matches.length === 1 ? matches[0] : undefined
          if (existing === undefined) throw error
          await authorizeCatalogMutation(host, 'restore', [{ docId,
            ...(existing.identity === undefined ? {} : {
              incarnationId: existing.identity.incarnationId, revision: existing.identity.revision,
            }),
            ...(existing.trashId === undefined ? {} : { trashId: existing.trashId }) }])
          removal = trashRemoval(existing)
        }
        if (error.code === DOCUMENT_UPLOAD_PROTOCOL_CODE) {
          const expected = activeSelection(authorization.selection)
          if (expected === undefined) await host.userDocs.remove(docId)
          else await host.userDocs.remove(docId, undefined, expected)
          removal = missingRemoval(authorization.selection)
        }
      }
      if (removal !== undefined) await syncCatalog(host, [], false, 'legacy', [removal], true)
      res.writeHead(204, { 'cache-control': 'no-store' })
      res.end()
      return
    }
    if (url.pathname === `${USERDOC_HTTP_PATH}/folders` && req.method === 'POST') {
      await createFolder(host, res, url)
      return
    }
    if (url.pathname === `${USERDOC_HTTP_PATH}/folders` && req.method === 'PATCH') {
      await renameFolder(host, res, url)
      return
    }
    if (url.pathname === `${USERDOC_HTTP_PATH}/folders` && req.method === 'DELETE') {
      await deleteFolder(host, res, url)
      return
    }
    if (url.pathname === `${USERDOC_HTTP_PATH}/move` && req.method === 'POST') {
      await moveDocument(host, res, url)
      return
    }
    res.writeHead(404)
    res.end('not found')
  } catch (error) {
    if (!res.writableEnded) failure(res, error)
  }
}

/** Register the streaming document subtree in the current Connection transport. */
export function apply(ctx: Context): void {
  const host = userDocHttpHost(ctx)
  const store = ctx.userDocs
  const warm = host.userDocs.warm
  if (typeof warm === 'function') {
    ctx.effect(() => {
      void warm.call(host.userDocs).catch(() => {
        // The first request will surface the authoritative runtime error and
        // the next boot/request retries initialization.
      })
      return () => {}
    }, 'host-userdoc-http: prewarm document store')
  }
  ctx.effect(function* () {
    const scope = new UserDocHttpScope(host)
    yield ctx.effect(() => {
      const release = store.retainConsumer(() => scope.dispose())
      return async () => {
        try { await scope.dispose() } finally { release() }
      }
    }, 'host-userdoc-http: drain requests and catalog')
    yield ctx.connection.http.handlePrefix(
      USERDOC_HTTP_PATH,
      (req, res) => scope.handle(req, res),
      { authority: 'trusted-host' },
    )
  })
}
