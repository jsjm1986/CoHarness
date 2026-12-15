/** User-uploaded document storage seam (`ctx.userDocs`). @module @deepseek-ai/dsh-userdoc */

import type { Context } from '@deepseek-ai/cordis'
import type {
  ResolveUserDocTarget,
  BeginUserDocUpload,
  StoredUserDoc,
  UserDocDirectoryListing,
  UserDocDirectoryPage,
  UserDocDirectoryRef,
  UserDocLimits,
  UserDocListQuery,
  UserDocListType,
  UserDocPage,
  UserDocPageQuery,
  UserDocReadRange,
  UserDocRef,
  UserDocTarget,
  UserDocUploadChunk,
  UserDocUploadSession,
  UserDocTrashRef,
  UserDocTrashPage,
  UserDocSelection,
  UserDocTrashSelection,
} from './types.ts'
import type { UserDocDirectoryId, UserDocId, UserDocUploadId, UserDocUploadOwnerId } from './brand.ts'
import { DOCUMENT_LIST_QUERY_CODE, UserDocError } from './error.ts'

export { decodeUserDocIdentity } from './identity.ts'

function documentTypeForMediaType(mediaType: string): UserDocListType {
  return mediaType.startsWith('image/') ? 'image'
    : mediaType === 'application/pdf' ? 'pdf'
      : mediaType.startsWith('text/') || mediaType.endsWith('+json') || mediaType.endsWith('+xml')
        || mediaType === 'application/json' || mediaType === 'application/xml'
        || mediaType === 'application/x-yaml' || mediaType === 'application/javascript' ? 'text' : 'other'
}

/** Maximum offset accepted by the compatibility page implementation. */
const MAX_PAGE_OFFSET = 1_000_000

/** Default page capacity when a caller does not specify a limit. */
export const USERDOC_PAGE_DEFAULT = 20

/** Maximum rows in one page of active or recoverable documents. */
export const USERDOC_PAGE_LIMIT = 100

function assertListQuery(query: UserDocListQuery): void {
  if (query.cursor !== undefined && (query.cursor.length === 0 || query.cursor.length > 4096)
    || query.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > USERDOC_PAGE_LIMIT)
    || query.query !== undefined && (query.query.length > 255 || /[\u0000-\u001f\u007f]/u.test(query.query))
    || query.type !== undefined && !['all', 'image', 'pdf', 'text', 'other'].includes(query.type)
    || query.sort !== undefined && !['date-desc', 'date-asc', 'name-asc', 'name-desc', 'size-desc', 'size-asc'].includes(query.sort)) {
    throw new UserDocError('Document list query is invalid.', DOCUMENT_LIST_QUERY_CODE)
  }
}

interface UserDocListItem {
  readonly docId: UserDocId
  readonly name: string
  readonly bytes: number
  readonly mediaType: string
}

function pageBounds(query: UserDocListQuery) {
  const offset = query.cursor === undefined ? 0 : Number(query.cursor)
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_PAGE_OFFSET) {
    throw new UserDocError('Document cursor is invalid.', DOCUMENT_LIST_QUERY_CODE)
  }
  return { offset, end: offset + (query.limit ?? USERDOC_PAGE_DEFAULT) }
}

function pageDocuments<T extends UserDocListItem>(
  items: readonly T[],
  query: UserDocListQuery,
  dateOf: (item: T) => number,
  { offset, end } = pageBounds(query),
  directoryCount = 0,
): { documents: T[]; totalDocuments: number; nextCursor?: string } {
  const needle = query.query?.trim().toLowerCase() ?? ''
  const type = query.type ?? 'all'
  const filtered = items.filter(document =>
    (needle === '' || document.name.toLowerCase().includes(needle))
    && (type === 'all' || documentTypeForMediaType(document.mediaType) === type))
  const sort = query.sort ?? 'date-desc'
  const ordered = [...filtered].sort((left, right) => {
    const result = sort.startsWith('name') ? left.name.localeCompare(right.name)
      : sort.startsWith('size') ? left.bytes - right.bytes : dateOf(left) - dateOf(right)
    const direction = sort.endsWith('asc') ? 1 : -1
    if (result !== 0) return direction * result
    return left.docId.localeCompare(right.docId)
  })
  return {
    documents: ordered.slice(Math.max(0, offset - directoryCount), Math.max(0, end - directoryCount)),
    totalDocuments: ordered.length,
    ...(end < directoryCount + ordered.length ? { nextCursor: String(end) } : {}),
  }
}

/**
 * Filter the store's active inventory before transporting a page to its consumer.
 * @param store - provider of the complete active inventory.
 * @param query - subtree, substring and bounds in the matching documents.
 * @param signal - optional cancellation for the inventory scan.
 * @returns the requested page and the number of matches across the subtree.
 */
export async function defaultUserDocPage(
  store: Pick<UserDocStore, 'list'>, query: UserDocPageQuery, signal?: AbortSignal,
): Promise<UserDocPage> {
  signal?.throwIfAborted()
  assertListQuery({ query: query.query, limit: query.limit })
  if (!Number.isSafeInteger(query.offset) || query.offset < 0 || query.offset > MAX_PAGE_OFFSET) {
    throw new UserDocError('Document offset is invalid.', DOCUMENT_LIST_QUERY_CODE)
  }
  const prefix = query.directoryId === '' ? '' : `${query.directoryId}/`
  const needle = query.query.trim().toLowerCase()
  const inventory = await store.list(signal)
  signal?.throwIfAborted()
  const matches = inventory.filter(row => row.docId.startsWith(prefix)
    && (needle === '' || row.name.toLowerCase().includes(needle) || row.docId.toLowerCase().includes(needle)))
  const time = (row: UserDocRef): number => Number.isFinite(row.modifiedAt) ? row.modifiedAt : -Number.MAX_SAFE_INTEGER
  matches.sort((left, right) => {
    const byTime = time(right) - time(left)
    if (byTime !== 0) return byTime
    if (left.name !== right.name) return left.name < right.name ? -1 : 1
    if (left.docId === right.docId) return 0
    return left.docId < right.docId ? -1 : 1
  })
  return { documents: matches.slice(query.offset, query.offset + query.limit), totalDocuments: matches.length }
}

/**
 * Apply the standard directory-page semantics to a context-free reader.
 * @param store - reader owning the directory scan.
 * @param directoryId - directory to inspect.
 * @param query - filtering, ordering and cursor options; absent uses the standard page.
 * @param signal - optional cancellation for the scan.
 * @returns a filtered page with its compatibility cursor.
 */
export async function defaultUserDocDirectoryPage(
  store: Pick<UserDocStore, 'listDirectory'>, directoryId: UserDocDirectoryId, query: UserDocListQuery = {}, signal?: AbortSignal,
): Promise<UserDocDirectoryPage> {
  signal?.throwIfAborted()
  if (query.state !== undefined && query.state !== 'active') {
    throw new UserDocError('Directory trash pages are not available from this provider.', DOCUMENT_LIST_QUERY_CODE)
  }
  assertListQuery(query)
  const bounds = pageBounds(query)
  const listing = await store.listDirectory(directoryId, signal)
  signal?.throwIfAborted()
  const needle = query.query?.trim().toLowerCase() ?? ''
  const directories = query.documentsOnly ? [] : listing.directories.filter(row => row.name.toLowerCase().includes(needle))
  return {
    ...listing,
    directories: directories.slice(bounds.offset, bounds.end),
    totalDirectories: directories.length,
    ...pageDocuments(listing.documents, query, document => document.modifiedAt, bounds, directories.length),
  }
}

/**
 * Apply the standard trash-page semantics to a context-free reader.
 * @param store - reader owning the trash scan.
 * @param query - filtering, ordering and cursor options; absent uses the standard page.
 * @param signal - optional cancellation for the scan.
 * @returns a filtered trash page with its compatibility cursor.
 */
export async function defaultUserDocTrashPage(
  store: Pick<UserDocStore, 'listTrash'>, query: UserDocListQuery = {}, signal?: AbortSignal,
): Promise<UserDocTrashPage> {
  signal?.throwIfAborted()
  if (query.state !== undefined && query.state !== 'trash') throw new UserDocError('Trash list query is invalid.', DOCUMENT_LIST_QUERY_CODE)
  assertListQuery(query)
  return pageDocuments(await store.listTrash(signal), query, document => document.trashedAt)
}

export {
  UserDocDirectoryId, UserDocId, UserDocRootId, UserDocIncarnationId, UserDocTrashId, UserDocUploadId, UserDocUploadOwnerId,
} from './brand.ts'
export {
  DOCUMENT_DELETE_FAILED_CODE,
  DOCUMENT_DIRECTORY_CONFLICT_CODE,
  DOCUMENT_DIRECTORY_NOT_EMPTY_CODE,
  DOCUMENT_DIRECTORY_NOT_FOUND_CODE,
  DOCUMENT_DIRECTORY_WRITE_FAILED_CODE,
  DOCUMENT_MIGRATION_FAILED_CODE,
  DOCUMENT_MOVE_FAILED_CODE,
  DOCUMENT_NAME_EXHAUSTED_CODE,
  DOCUMENT_NOT_FOUND_CODE,
  DOCUMENT_READ_FAILED_CODE,
  DOCUMENT_TARGET_CONFLICT_CODE,
  DOCUMENT_STORE_UNAVAILABLE_CODE,
  DOCUMENT_PERMISSION_DENIED_CODE,
  DOCUMENT_TRANSPORT_PROTOCOL_CODE,
  DOCUMENT_STORE_BUSY_CODE,
  DOCUMENT_UPLOAD_BUSY_CODE,
  DOCUMENT_LIST_QUERY_CODE,
  DOCUMENT_TRASHED_CODE,
  DOCUMENT_TRASH_CONFLICT_CODE,
  DOCUMENT_TRASH_NOT_FOUND_CODE,
  DOCUMENT_RESTORE_CONFLICT_CODE,
  DOCUMENT_UPLOAD_EXPIRED_CODE,
  DOCUMENT_UPLOAD_HASH_CODE,
  DOCUMENT_UPLOAD_NOT_FOUND_CODE,
  DOCUMENT_UPLOAD_PROTOCOL_CODE,
  DOCUMENT_UPLOAD_RANGE_CODE,
  DOCUMENT_UPLOAD_SIZE_CODE,
  DOCUMENT_UPLOAD_STATE_CODE,
  DOCUMENT_UPLOAD_STORAGE_CODE,
  DOCUMENTS_TOO_LARGE_CODE,
  DOCUMENT_TOO_LARGE_CODE,
  DOCUMENT_WRITE_FAILED_CODE,
  INVALID_DOCUMENT_NAME_CODE,
  INVALID_DOCUMENT_DIRECTORY_CODE,
  INVALID_DOCUMENT_REF_CODE,
  TOO_MANY_DOCUMENTS_CODE,
  USERDOC_ERROR_CODES,
  UserDocError,
  userDocErrorStatus,
} from './error.ts'
export type { UserDocErrorCode } from './error.ts'
export { userDocLocationUrl } from './location.ts'

export type {
  ResolveUserDocTarget,
  BeginUserDocUpload,
  StoredUserDoc,
  UserDocDirectoryId as UserDocDirectoryIdType,
  UserDocDirectoryListing,
  UserDocDirectoryPage,
  UserDocDirectoryRef,
  UserDocId as UserDocIdType,
  UserDocLimits,
  UserDocListQuery,
  UserDocListSort,
  UserDocListType,
  UserDocPage,
  UserDocPageQuery,
  UserDocReadRange,
  UserDocRef,
  UserDocIdentity,
  UserDocSelection,
  UserDocTrashSelection,
  UserDocPromptAttachment,
  UserDocPromptRepresentation,
  UserDocScope,
  UserDocComputerId,
  UserDocLocation,
  UserDocLocationPage,
  UserDocTransferCapabilities,
  UserDocTransferCapability,
  UserDocTransferListResponse,
  UserDocTransferDirectoriesResponse,
  UserDocCatalogHistory,
  UserDocCatalogHistoryItem,
  UserDocCatalogMetrics,
  UserDocCatalogOverview,
  UserDocCatalogRow,
  UserDocTransferListedDocument,
  UserDocTarget,
  UserDocTransferItem,
  UserDocTransferRequest,
  UserDocTransferPlanResponse,
  UserDocTransferResponse,
  UserDocTransferScopeSummary,
  UserDocTransferSelection,
  UserDocTransferTargetRef,
  UserDocTrashRef,
  UserDocTrashPage,
  UserDocUploadCapabilities,
  UserDocUploadChunk,
  UserDocUploadId as UserDocUploadIdType,
  UserDocUploadSession,
  UserDocUploadState,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    userDocs: UserDocStore
  }
}

/**
 * Storage for documents a user uploads into their own workspace.
 *
 * The stored form is an ordinary named file, not an opaque object: a document
 * lands at a real path the agent's filesystem and shell tools can read, which
 * is what lets one uploaded file serve every format without this seam knowing
 * any of them. Nothing here inspects, parses, or whitelists content —
 * `mediaType` is recorded and never acted upon, so an unrecognized format is
 * stored exactly like a recognized one and the agent decides how to read it.
 *
 * Writes are two explicit steps. `resolveTarget` sanitizes the untrusted
 * client name and computes the path; `save` streams bytes to that path. Naming
 * policy therefore has one auditable home, and `save` never defaults a target
 * of its own.
 */
export abstract class UserDocStore {
  private readonly consumerDrains = new Set<() => Promise<void>>()

  /** @param ctx - optional publication context for implementations without resources to drain. */
  constructor(ctx?: Context) {
    if (ctx !== undefined) ctx.provide('userDocs', this)
  }

  /**
   * Retain a consumer's admitted document operations through shared-owner shutdown.
   * @param drain - idempotent stop-and-join operation that keeps the store usable until it settles.
   * @returns a disposer to release the registration after the consumer has drained.
   */
  retainConsumer(drain: () => Promise<void>): () => void {
    this.consumerDrains.add(drain)
    return () => { this.consumerDrains.delete(drain) }
  }

  /**
   * Wait for admitted consumers before closing provider resources.
   * @param dispose - teardown for this provider after the store is withdrawn.
   * @returns after every retained consumer and the provider finish; preserves cleanup failures.
   */
  protected async disposeAfterConsumers(dispose: () => Promise<void>): Promise<void> {
    const settled = await Promise.allSettled([...this.consumerDrains].map(async drain => drain()))
    const errors = settled.filter(result => result.status === 'rejected').map((result): unknown => result.reason)
    try { await dispose() } catch (error) { errors.push(error) }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Document store cleanup failed.')
  }

  /** Deployment-resolved upload policy, shared with client-side intake pre-checks. */
  abstract readonly limits: UserDocLimits

  /**
   * Resolve one untrusted client file name to the absolute path a `save` will
   * create. Implementations sanitize the name, keep the result inside the
   * document root, and pick a leaf that no existing entry holds.
   * @param input - client-supplied name, treated as untrusted text.
   * @returns the resolved write target.
   * @throws UserDocError when no acceptable free name can be derived from the input.
   */
  abstract resolveTarget(input: ResolveUserDocTarget): Promise<UserDocTarget>

  /**
   * Stream one document to a resolved target and publish its reference.
   *
   * Implementations enforce a finite `maxFileBytes` while streaming, so an
   * oversized upload is cut off rather than buffered; `null` accepts every
   * document size supported by the transport and filesystem. Failed or
   * cancelled writes leave no partial file behind. The recorded `mediaType` is
   * derived from the stored name, never taken from a client header: a declared
   * type is unverifiable here, and nothing in this seam acts on the value anyway.
   * @param target - a target from this store's own `resolveTarget`.
   * @param body - the upload byte stream.
   * @param signal - optional cancellation for the streaming write.
   * @returns the durable reference to the stored document.
   * @throws UserDocError when a finite `maxFileBytes` is exceeded or the write fails.
   */
  abstract save(
    target: UserDocTarget,
    body: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<UserDocRef>

  /**
   * Create or reuse a resumable upload session.
   * @param input - untrusted browser metadata validated by the provider.
   * @param ownerId - authenticated actor; bound sessions reject a missing or different owner.
   * @returns the public upload session state.
   */
  abstract beginUpload(input: BeginUserDocUpload, ownerId?: UserDocUploadOwnerId): Promise<UserDocUploadSession>

  /**
   * Read one upload session's public state.
   * @param uploadId - opaque provider-produced identifier.
   * @param signal - optional cancellation.
   * @param ownerId - authenticated actor; bound sessions reject a missing or different owner.
   * @returns current upload state.
   */
  abstract inspectUpload(uploadId: UserDocUploadId, signal?: AbortSignal, ownerId?: UserDocUploadOwnerId): Promise<UserDocUploadSession>

  /**
   * Append one sequential chunk to an upload session.
   * @param uploadId - opaque provider-produced identifier.
   * @param chunk - validated range, digest, and raw body.
   * @param signal - optional cancellation.
   * @param ownerId - authenticated actor; bound sessions reject a missing or different owner.
   * @returns updated public upload state.
   */
  abstract writeUploadChunk(
    uploadId: UserDocUploadId,
    chunk: UserDocUploadChunk,
    signal?: AbortSignal,
    ownerId?: UserDocUploadOwnerId,
  ): Promise<UserDocUploadSession>

  /**
   * Start or repeat final verification and publication.
   * @param uploadId - opaque provider-produced identifier.
   * @param sha256 - final SHA-256 digest supplied by the browser.
   * @param signal - optional cancellation.
   * @param ownerId - authenticated actor; bound sessions reject a missing or different owner.
   * @returns verifying, complete, or failed public state.
   */
  abstract completeUpload(
    uploadId: UserDocUploadId,
    sha256: string,
    signal?: AbortSignal,
    ownerId?: UserDocUploadOwnerId,
  ): Promise<UserDocUploadSession>

  /**
   * Cancel and remove one incomplete upload session.
   * @param uploadId - opaque provider-produced identifier.
   * @param signal - optional cancellation.
   * @param ownerId - authenticated actor; bound sessions reject a missing or different owner.
   * @returns after temporary data is removed.
   */
  abstract cancelUpload(uploadId: UserDocUploadId, signal?: AbortSignal, ownerId?: UserDocUploadOwnerId): Promise<void>

  /**
   * List every stored document, newest modification first.
   * @param signal - optional cancellation for the directory scan.
   * @returns references to all stored documents; empty before the first upload.
   */
  abstract list(signal?: AbortSignal): Promise<UserDocRef[]>

  /**
   * Search an entire directory subtree by name or identifier.
   * @param query - directory, text and result bounds. A page can be shorter than requested.
   * @param signal - optional cancellation for the search.
   * @returns matching documents and the total before paging. Advance by the returned row count.
   */
  listPage(query: UserDocPageQuery, signal?: AbortSignal): Promise<UserDocPage> {
    return defaultUserDocPage(this, query, signal)
  }

  /**
   * List one directory's immediate children.
   * @param directoryId - store-scoped directory identifier; the empty identifier selects the root.
   * @param signal - optional cancellation for the directory scan.
   * @returns immediate directories and documents.
   * @throws UserDocError when the identifier is invalid or the directory is absent.
   */
  abstract listDirectory(
    directoryId: UserDocDirectoryId,
    signal?: AbortSignal,
  ): Promise<UserDocDirectoryListing>

  /**
   * Return one filtered page without requiring a consumer to materialize the
   * complete directory result. Providers may override this method with an
   * indexed implementation; the default keeps older providers functional.
   * @param directoryId - directory to inspect.
   * @param query - filtering, ordering and cursor options.
   * @param signal - optional cancellation.
   * @returns matching folders in name order followed by sorted documents, sharing one limit and opaque cursor.
   */
  async listDirectoryPage(
    directoryId: UserDocDirectoryId,
    query: UserDocListQuery = {},
    signal?: AbortSignal,
  ): Promise<UserDocDirectoryPage> {
    return defaultUserDocDirectoryPage(this, directoryId, query, signal)
  }

  /**
   * List recoverable documents retained in the provider trash.
   * @param signal - optional cancellation for the trash scan.
   * @returns recoverable document references.
   */
  abstract listTrash(signal?: AbortSignal): Promise<UserDocTrashRef[]>

  /**
   * Return one filtered page from recoverable trash.
   * @param query - filtering, ordering and cursor options.
   * @param signal - optional cancellation for the trash scan.
   * @returns a filtered trash page with an opaque offset cursor.
   */
  async listTrashPage(
    query: UserDocListQuery = {},
    signal?: AbortSignal,
  ): Promise<UserDocTrashPage> {
    return defaultUserDocTrashPage(this, query, signal)
  }

  /**
   * Move one document into recoverable trash.
   * A retained earlier file does not establish removal of a current replacement.
   * @param docId - store-scoped document identifier.
   * @param signal - optional cancellation for the move.
   * @param expected - optional exact active version; a mismatch refuses the mutation.
   * @returns the retained trash reference.
   * @throws UserDocError with DOCUMENT_TRASH_CONFLICT when the provider cannot
   * retain both an earlier trash entry and the active file at the same path.
   */
  abstract trash(docId: UserDocId, signal?: AbortSignal, expected?: UserDocSelection): Promise<UserDocTrashRef>

  /**
   * Restore one trashed document, optionally choosing a destination directory.
   * A local provider recreates a missing original directory before publication;
   * an occupied or link-shaped destination is rejected.
   * @param docId - store-scoped document identifier.
   * @param directoryId - optional destination directory; omitted keeps the original directory.
   * @param name - optional replacement leaf name.
   * @param signal - optional cancellation for the restore.
   * @param expected - optional exact recoverable trash action; a mismatch refuses restoration.
   * @returns the restored durable document reference.
   */
  abstract restore(
    docId: UserDocId,
    directoryId?: UserDocDirectoryId,
    name?: string,
    signal?: AbortSignal,
    expected?: UserDocTrashSelection,
  ): Promise<UserDocRef>

  /**
   * Permanently remove one trashed document.
   * @param docId - store-scoped document identifier.
   * @param signal - optional cancellation for the purge.
   * @param expected - optional exact recoverable trash action; a mismatch preserves its bytes.
   */
  abstract purge(docId: UserDocId, signal?: AbortSignal, expected?: UserDocTrashSelection): Promise<void>

  /**
   * List every directory below the document root.
   * @param signal - optional cancellation for the recursive scan.
   * @returns directory references ordered by identifier.
   */
  abstract listDirectories(signal?: AbortSignal): Promise<UserDocDirectoryRef[]>

  /**
   * Create one directory below an existing parent.
   * @param parentDirectoryId - parent directory; the empty identifier selects the root.
   * @param name - untrusted directory leaf name.
   * @returns the created directory reference.
   * @throws UserDocError when the name is invalid, the parent is absent, or the target exists.
   */
  abstract createDirectory(
    parentDirectoryId: UserDocDirectoryId,
    name: string,
  ): Promise<UserDocDirectoryRef>

  /**
   * Rename one directory within its current parent.
   * @param directoryId - non-root directory to rename.
   * @param name - untrusted replacement leaf name.
   * @param expected - optional complete authorized inventory checked before publication; omitted uses the provider's current selection.
   *   Ordinary edits after that verified selection reconcile independently of the directory rename.
   * @returns the renamed directory reference.
   * @throws UserDocError when the directory is absent, the name is invalid, or the target exists.
   */
  abstract renameDirectory(
    directoryId: UserDocDirectoryId, name: string, expected?: readonly UserDocSelection[],
  ): Promise<UserDocDirectoryRef>

  /**
   * Delete one empty, non-root directory.
   * @param directoryId - directory to delete.
   * @returns after the directory is gone.
   * @throws UserDocError when the directory is absent, non-empty, or identifies the root.
   */
  abstract removeDirectory(directoryId: UserDocDirectoryId): Promise<void>

  /**
   * Move one document into an existing directory without replacing an entry.
   * @param docId - document to move.
   * @param directoryId - destination directory; the empty identifier selects the root.
   * @param expected - optional exact active version; a mismatch preserves both paths.
   * @returns the moved document reference.
   * @throws UserDocError when either identifier is invalid or the destination is occupied.
   */
  abstract move(docId: UserDocId, directoryId: UserDocDirectoryId, expected?: UserDocSelection): Promise<UserDocRef>

  /**
   * Resolve one identifier to its current reference.
   *
   * Every read path takes this identifier rather than a `UserDocRef`, because a
   * reference carries an absolute path and a caller's copy of one is untrusted
   * input. Implementations re-derive the path from the identifier and re-prove
   * containment, so a tampered path cannot name a file outside the document root.
   * @param docId - identifier from a previous `save` or `list`.
   * @param signal - optional cancellation for the filesystem probe.
   * @returns the current reference.
   * @throws UserDocError when the identifier is malformed, escapes the document root, or names no file.
   */
  abstract stat(docId: UserDocId, signal?: AbortSignal): Promise<UserDocRef>

  /**
   * Read one stored document in full.
   * @param docId - identifier from a previous `save` or `list`.
   * @param signal - optional cancellation for the read.
   * @returns the bytes and the reference they were read through.
   * @throws the signal reason when aborted, or a UserDocError when the identifier does not resolve to a file.
   */
  abstract read(docId: UserDocId, signal?: AbortSignal): Promise<StoredUserDoc>

  /**
   * Open one stored document as a byte stream, for a download response that must
   * not hold the whole file in memory.
   * @param docId - identifier from a previous `save` or `list`.
   * @param range - optional inclusive byte range. Omission streams the whole document. Reads stop at EOF.
   * @returns whole-document metadata and the requested byte stream.
   * @throws UserDocError when the identifier does not resolve to a file.
   */
  abstract openRead(docId: UserDocId, range?: UserDocReadRange): Promise<{ ref: UserDocRef; body: ReadableStream<Uint8Array> }>

  /**
   * Delete one stored document. Deleting an already-absent document succeeds, so
   * a client retrying a delete it already completed is not an error.
   * @param docId - identifier from a previous `save` or `list`.
   * @param signal - optional cancellation.
   * @param expected - optional exact active version; a mismatch refuses deletion.
   * @returns after the entry is gone.
   * @throws UserDocError when the identifier is malformed or escapes the document
   * root, or the deletion fails for any reason other than absence.
   */
  abstract remove(docId: UserDocId, signal?: AbortSignal, expected?: UserDocSelection): Promise<void>
}

export default UserDocStore
