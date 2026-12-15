/** User-document vocabulary. @module @deepseek-ai/dsh-userdoc/types */

import type { UserDocDirectoryId, UserDocId, UserDocIncarnationId, UserDocTrashId, UserDocUploadId, UserDocUploadOwnerId } from './brand.ts'
import type { Branded } from '@deepseek-ai/dsh-brand'

/** Registered computer containing a document store; display names never select files. */
export type UserDocComputerId = Branded<'RuntimeNodeId'>

export type { UserDocDirectoryId, UserDocId, UserDocUploadId } from './brand.ts'

/** Version of one durable document incarnation, independent of its current path. */
export interface UserDocIdentity {
  readonly incarnationId: UserDocIncarnationId
  readonly revision: number
  /** Original publication actor, when the provider can identify it. */
  readonly createdBy?: UserDocUploadOwnerId
  readonly origin: 'upload' | 'transfer' | 'legacy' | 'admin'
}

/** Exact document version selected for a filesystem or ownership mutation. */
export interface UserDocSelection {
  readonly docId: UserDocId
  readonly incarnationId: UserDocIncarnationId
  readonly revision: number
}

/** One independently addressable trash action; restoring and retrashing produces another action id. */
export interface UserDocTrashSelection extends UserDocSelection {
  readonly trashId: UserDocTrashId
}

/** Wire protocol state for one resumable upload session. */
export type UserDocUploadState = 'uploading' | 'verifying' | 'complete' | 'failed'

/** Deployment-resolved capabilities of the resumable upload transport. */
export interface UserDocUploadCapabilities {
  /** Versioned protocol identifier. */
  readonly protocol: 'resumable-v1'
  /** Maximum bytes in one request body. */
  readonly chunkBytes: number
  /** Retention period for an incomplete session. */
  readonly sessionTtlMs: number
  /** Whether a session can be resumed after the browser reselects a file. */
  readonly resumable: true
}

/**
 * Durable, serializable metadata for one uploaded document.
 *
 * Deliberately unlike `ImageAttachmentRef`: `path` is a real absolute host
 * path, because the point of this seam is that an uploaded document is an
 * ordinary file the agent's own filesystem and shell tools can reach. The
 * deployment is responsible for rooting the document workspace somewhere the tool
 * authorization policy already grants (the user's home directory under the
 * multi-user gateway), so publishing the path grants no access the session did
 * not already have.
 */
export interface UserDocRef {
  /** Store-scoped identifier; resolves to a path inside the document root and nowhere else. */
  docId: UserDocId
  /** Absolute host path of the stored document. */
  path: string
  /** Display name: the sanitized leaf actually written, which may differ from what was uploaded. */
  name: string
  /** Byte length observed when this reference was created. */
  bytes: number
  /**
   * Extension-derived media type. It is presentation metadata only; no
   * admission decision, parse, or dispatch reads it.
   */
  mediaType: string
  /** Storage modification time in epoch milliseconds. */
  modifiedAt: number
  /** Durable publication identity; absent only on references serialized before identity-aware storage. */
  readonly identity?: UserDocIdentity
}

/** Metadata for one ordinary directory below the document root. */
export interface UserDocDirectoryRef {
  /** Store-scoped directory identifier; the empty identifier names the root. */
  directoryId: UserDocDirectoryId
  /** Absolute host path of the directory. */
  path: string
  /** Directory leaf displayed to the user. */
  name: string
  /** Directory modification time in epoch milliseconds. */
  modifiedAt: number
}

/** Immediate children of one directory in the document store. */
export interface UserDocDirectoryListing {
  /** Directory whose immediate children were listed. */
  directoryId: UserDocDirectoryId
  /** Parent directory, absent at the document root. */
  parentDirectoryId?: UserDocDirectoryId
  /** Immediate subdirectories, ordered by name. */
  directories: UserDocDirectoryRef[]
  /** Immediate documents, newest modification first. */
  documents: UserDocRef[]
}

/** One search across the active documents in a directory and its descendants. */
export interface UserDocPageQuery {
  /** Empty selects the whole document tree. */
  readonly directoryId: UserDocDirectoryId
  /** Case-insensitive name or root-relative id substring. Empty matches every document. */
  readonly query: string
  /** Zero-based index in the filtered result. */
  readonly offset: number
  /** Maximum rows requested for this page. */
  readonly limit: number
}

/** A recursive search page, ordered newest first, then by name and id in code-unit order. */
export interface UserDocPage {
  readonly documents: UserDocRef[]
  readonly totalDocuments: number
}

/** Inclusive zero-based byte positions in a document, before any text decoding. */
export interface UserDocReadRange {
  readonly start: number
  readonly end: number
}

/** Server-side listing sort order shared by browser and Gateway callers. */
export type UserDocListSort = 'date-desc' | 'date-asc' | 'name-asc' | 'name-desc' | 'size-desc' | 'size-asc'

/** Server-side document type filter. */
export type UserDocListType = 'all' | 'image' | 'pdf' | 'text' | 'other'

/** Query accepted by a paged document-directory listing. */
export interface UserDocListQuery {
  /** Opaque continuation token from the previous page. */
  readonly cursor?: string
  /** Maximum total rows, including matching subdirectories on active directory pages. */
  readonly limit?: number
  /** Omit folders when looking up documents for a transfer. */
  readonly documentsOnly?: boolean
  /** Case-insensitive name filter for both folders and documents. */
  readonly query?: string
  /** Presentation type filter. */
  readonly type?: UserDocListType
  /** Stable server-side ordering. */
  readonly sort?: UserDocListSort
  /** Active documents or recoverable trash. */
  readonly state?: 'active' | 'trash'
}

/** One page of document metadata; the cursor is opaque to clients. */
export interface UserDocDirectoryPage extends UserDocDirectoryListing {
  /** Matching subdirectories before slicing. Older providers repeat all folders and omit this count. */
  readonly totalDirectories?: number
  /** Present when another page is available. */
  readonly nextCursor?: string
  /** Number of documents matching the query before slicing. */
  readonly totalDocuments: number
}

/** Recoverable document metadata retained by a provider's trash store. */
export interface UserDocTrashRef {
  /** Original stable document identifier. */
  readonly docId: UserDocId
  /** Original directory identifier. */
  readonly directoryId: UserDocDirectoryId
  /** Original display name. */
  readonly name: string
  /** Time at which the document entered trash. */
  readonly trashedAt: number
  /** Time at which automatic purge is allowed. */
  readonly purgeAfter: number
  /** Metadata retained for preview/download labels. */
  readonly bytes: number
  readonly mediaType: string
  readonly modifiedAt: number
  /** Durable publication identity; legacy serialized references can omit it. */
  readonly identity?: UserDocIdentity
  /** Unique action id; path reuse and retrashing cannot select another action. */
  readonly trashId?: UserDocTrashId
}

/** One filtered page from a provider's recoverable trash. */
export interface UserDocTrashPage {
  readonly documents: readonly UserDocTrashRef[]
  readonly totalDocuments: number
  readonly nextCursor?: string
}

/** Deployment-resolved limits used by upload admission and request buffering. */
export interface UserDocLimits {
  /** Maximum bytes accepted for one document; `null` means no per-document limit. */
  maxFileBytes: number | null
  /** Maximum documents accepted in one submitted message. */
  maxFilesPerMessage: number
  /** Maximum aggregate bytes accepted in one submitted message. */
  maxMessageBytes: number
  /**
   * Maximum bytes of a document inlined into a prompt as text. A document at
   * or below this size that decodes as UTF-8 text is inlined; everything else
   * reaches the model as its path only.
   */
  maxInlineTextBytes: number
  /** Transport capabilities used by the browser upload state machine. */
  upload: UserDocUploadCapabilities
}

/** Input used to create or reuse one upload session. */
export interface BeginUserDocUpload {
  /** Untrusted display name; the provider sanitizes it before publication. */
  readonly name: string
  /** Destination directory; the empty identifier selects the root. */
  readonly directoryId: UserDocDirectoryId
  /** Expected byte count from the browser File object. */
  readonly bytes: number
  /** Browser-side identity used to find a resumable session. */
  readonly fingerprint: string
}

/** One validated raw chunk supplied to the upload store. */
export interface UserDocUploadChunk {
  /** Zero-based sequential chunk index. */
  readonly index: number
  /** Inclusive byte offset of the first body byte. */
  readonly start: number
  /** Inclusive byte offset of the last body byte. */
  readonly end: number
  /** Total expected file bytes. */
  readonly total: number
  /** Lowercase SHA-256 digest of this chunk. */
  readonly sha256: string
  /** Raw request body, consumed exactly once by the provider. */
  readonly body: ReadableStream<Uint8Array>
}

/** Public state returned by the upload store without an absolute temp path. */
export interface UserDocUploadSession {
  /** Opaque upload identifier. */
  readonly uploadId: UserDocUploadId
  /** Sanitized target name reserved by the provider. */
  readonly name: string
  /** Destination directory. */
  readonly directoryId: UserDocDirectoryId
  /** Expected total bytes. */
  readonly bytes: number
  /** Browser file identity. */
  readonly fingerprint: string
  /** Configured request chunk size. */
  readonly chunkBytes: number
  /** Contiguous bytes durably received from the beginning. */
  readonly receivedBytes: number
  /** Retention deadline in epoch milliseconds; accepted verification remains live until completion, failure or cancellation. */
  readonly expiresAt: number
  /** Current lifecycle state. */
  readonly state: UserDocUploadState
  /** Published reference once finalization completes. */
  readonly ref?: UserDocRef
  /** Stable failure details for a failed finalization. */
  readonly error?: { readonly code: string; readonly message: string }
}

/**
 * A resolved write target: the exact absolute path a `save` will create, plus
 * the sanitized leaf it will carry. Produced by an explicit `resolveTarget`
 * step so that name sanitization and root containment are decided in one
 * auditable place rather than defaulted inside `save`.
 */
export interface UserDocTarget {
  /** Absolute path to create; guaranteed to lie inside the store's document root. */
  path: string
  /** Sanitized leaf name of `path`. */
  name: string
  /** Identifier that will resolve back to this path. */
  docId: UserDocId
}

/** Request to resolve one upload target. */
export interface ResolveUserDocTarget {
  /** Client-supplied file name, treated as untrusted text and never as a path. */
  name: string
  /** Destination directory; omitted selects the document root. */
  directoryId?: UserDocDirectoryId
}

/** Stored document bytes returned with the reference they were read through. */
export interface StoredUserDoc {
  ref: UserDocRef
  data: Uint8Array
}

/** Scope selector used by the Gateway's versioned snapshot-copy operation. */
export type UserDocScope = (
  | { readonly kind: 'personal' }
  | { readonly kind: 'project'; readonly projectId: number }
) & { readonly nodeId?: UserDocComputerId; readonly nodeName?: string }

/** Authorized document location, independent of Runtime allocation and process state. */
export interface UserDocLocation {
  readonly scope: UserDocScope
  /** Display name, or a public project identifier while node metadata is unresolved. */
  readonly name: string
  /** True when the project name must be read from its owning computer; absent for legacy names. */
  readonly metadataOnNode?: true
  readonly nodeName: string
  readonly mode: 'ro' | 'rw'
}

/** Bounded account-owned location directory; absence from a page proves no deletion. */
export interface UserDocLocationPage {
  readonly items: readonly UserDocLocation[]
  readonly nextCursor: string | null
}

/** One source document selected for a cross-scope copy. */
export interface UserDocTransferSelection {
  readonly docId: UserDocId
}

/** Browser/runtime request for a one-way document snapshot copy. */
export interface UserDocTransferRequest {
  readonly version: 1
  readonly planId?: string
  readonly source: UserDocScope
  readonly target: UserDocScope
  /** Captured original Session ID for a managed copy-and-attach request. The target allocation and computer must be exact. */
  readonly targetSessionId?: string
  readonly directory?: UserDocDirectoryId
  readonly documents: readonly UserDocTransferSelection[]
}

/** Metadata-only transfer plan returned before bytes are streamed. */
export interface UserDocTransferPlanResponse {
  readonly version: 1
  readonly planId: string
  readonly source: UserDocTransferScopeSummary
  readonly target: UserDocTransferScopeSummary
  readonly directory?: UserDocDirectoryId
  readonly documents: readonly UserDocTransferTargetRef[]
  readonly expiresAt: number
  readonly targets?: readonly { readonly target: UserDocTransferScopeSummary; readonly documents: readonly UserDocTransferTargetRef[] }[]
}

/** Safe target metadata returned after a document snapshot is copied. */
export interface UserDocTransferTargetRef {
  readonly docId: UserDocId
  readonly name: string
  readonly bytes: number
  readonly mediaType: string
  readonly modifiedAt: number
}

/** One per-file result; a failed item does not roll back successful items. */
export type UserDocTransferItem =
  | {
    readonly status: 'copied'
    /** Destination bytes were committed while a catalog or audit receipt was unavailable. */
    readonly historyUnconfirmed?: true
    readonly source: { readonly name: string; readonly bytes: number; readonly mediaType: string }
    readonly target: UserDocTransferTargetRef
  }
  | {
    readonly status: 'failed'
    readonly source: { readonly name: string }
    readonly error: { readonly code: string; readonly message: string }
  }

/** Safe scope label returned to a browser after a transfer. */
export interface UserDocTransferScopeSummary {
  readonly kind: 'personal' | 'project'
  readonly label: string
}

/** Versioned cross-scope transfer response. */
export interface UserDocTransferResponse {
  readonly version: 1
  readonly transferId: string
  readonly source: UserDocTransferScopeSummary
  readonly target: UserDocTransferScopeSummary
  readonly items: readonly UserDocTransferItem[]
  /** Per-target results for administrator fan-out copies. */
  readonly targets?: readonly {
    readonly transferId: string
    readonly target: UserDocTransferScopeSummary
    readonly items: readonly UserDocTransferItem[]
  }[]
}

/** Safe scope capability advertised by a Gateway-backed document runtime. */
export interface UserDocTransferCapability {
  readonly scope: UserDocScope
  readonly label: string
  readonly canRead: boolean
  readonly canWrite: boolean
}

/** Versioned cross-scope capability response. */
export interface UserDocTransferCapabilities {
  readonly version: 1
  readonly current: UserDocTransferScopeSummary
  readonly targets: readonly UserDocTransferCapability[]
}

/** Safe document row returned when browsing an authorized alternate scope. */
export type UserDocTransferListedDocument = UserDocTransferTargetRef

/** Versioned alternate-scope document listing. */
export interface UserDocTransferListResponse {
  readonly version: 1
  readonly scope: UserDocTransferScopeSummary
  readonly documents: readonly UserDocTransferListedDocument[]
  /** Upload and prompt limits when the alternate runtime can disclose them. */
  readonly limits?: UserDocLimits
  /** Optional folder metadata when the broker serves a full scope browser. */
  readonly directoryId?: UserDocDirectoryId
  readonly parentDirectoryId?: UserDocDirectoryId
  readonly directories?: readonly { readonly directoryId: UserDocDirectoryId; readonly name: string }[]
  readonly totalDirectories?: number
  readonly totalDocuments?: number
  readonly nextCursor?: string
}

/** Safe directory metadata returned for an authorized target scope. */
export interface UserDocTransferDirectoriesResponse {
  readonly version: 1
  readonly scope: UserDocTransferScopeSummary
  readonly directories: readonly { readonly directoryId: UserDocDirectoryId; readonly name: string }[]
}

/** Metadata-only row from the organization document catalog. */
export interface UserDocCatalogRow {
  readonly catalogId: string
  readonly scope: {
    readonly kind: 'personal' | 'project'
    readonly id?: number
    readonly label: string
    readonly mode?: 'ro' | 'rw'
    readonly nodeId?: UserDocComputerId
  }
  readonly docId: UserDocId
  readonly directoryId: string
  readonly name: string
  readonly bytes: number
  readonly mediaType: string
  readonly modifiedAt: number
  readonly owner: { readonly id: number; readonly displayName: string } | null
  readonly ownerSource: 'upload' | 'transfer' | 'legacy' | 'admin'
  readonly state: 'active' | 'trash' | 'purged' | 'deleted'
  readonly trashedAt?: number | null
  readonly restoredAt?: number | null
  readonly purgeAfter?: number | null
  readonly purgedAt?: number | null
  readonly legacy: boolean
  readonly lineageRootId: string | null
}

/** Aggregate counters for one metadata-only organization overview. */
export interface UserDocCatalogMetrics {
  readonly total: number
  readonly active: number
  readonly trash?: number
  readonly purged?: number
  readonly deleted: number
  readonly personal: number
  readonly project: number
  readonly bytes: number
  readonly operations24h: number
  readonly failures24h: number
}

/** Metadata-only organization document overview. */
export interface UserDocCatalogOverview {
  readonly version: 1
  readonly documents: readonly UserDocCatalogRow[]
  readonly metrics: UserDocCatalogMetrics
  readonly totalDocuments?: number
  /** Counts cover the responding computers when an explicitly addressed document index is offline. */
  readonly unavailableNodes?: readonly string[]
  readonly partial?: boolean
  readonly nextCursor?: string
}

/** One audited metadata operation in the current scope. */
export interface UserDocCatalogHistoryItem {
  readonly id: number
  readonly eventKind: string
  readonly actor: { readonly id: number; readonly displayName: string } | null
  readonly operationId: string | null
  readonly detail: unknown
  readonly createdAt: number
  readonly catalogId: string | null
  readonly documentName: string | null
}

/** Current-scope metadata history response. */
export interface UserDocCatalogHistory {
  readonly version: 1
  readonly items: readonly UserDocCatalogHistoryItem[]
}

/** Exact model-facing representation frozen when a document prompt is admitted. */
export type UserDocPromptRepresentation =
  | { readonly kind: 'inline'; readonly text: string }
  | { readonly kind: 'path' }

/** One document snapshot carried with a queued prompt until it enters the Session log. */
export interface UserDocPromptAttachment {
  /** Metadata observed while the Host admitted the prompt. */
  readonly ref: UserDocRef
  /** Inline text when the byte and UTF-8 policy admitted it; otherwise path-only. */
  readonly representation: UserDocPromptRepresentation
}
