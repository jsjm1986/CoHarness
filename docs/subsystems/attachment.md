# Durable Image Attachments

English | [中文](attachment.zh.md)

The attachment seam separates binary image ownership from the session log. A producer gives validated encoded bytes to [`ctx.attachments`](#ctxattachments--attachmentstore-abstract-seam); the service publishes an immutable content-addressed reference only after the object is durable. Session events and model-visible `ImageBlock`s contain that reference and metadata, never a browser object URL, host temporary path, provider URL, or base64 payload.

Unsent browser drafts may stay in memory and native clients may stage them in operating-system temporary storage. Once the host accepts a user message, its images move below `<DSH_HOME>/attachments/v1` before the user event is appended. Structured model image output follows the same persist-before-event rule.

Source: [`packages/attachment/attachment/src/types.ts`](../../packages/attachment/attachment/src/types.ts)

## Identity and verified metadata

`AttachmentId` is a branded opaque string. The local backend currently emits `sha256:<digest>`, but consumers must neither parse that representation nor derive a filesystem path from it.

```ts type-equiv
/** Raster image formats accepted by the version-one attachment path. */
type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
```

```ts type-equiv
/** Durable, serializable reference to one immutable normalized image. */
interface ImageAttachmentRef {
  /** Opaque storage identifier; never a filesystem path or bearer URL. */
  attachmentId: AttachmentId
  /** Media type verified from the stored bytes. */
  mediaType: ImageMediaType
  /** Exact encoded byte length. */
  bytes: number
  /** Intrinsic encoded width in pixels. */
  width: number
  /** Intrinsic encoded height in pixels. */
  height: number
  /** Optional display name stripped of local path information. */
  name?: string
  /**
   * Input dimensions after applying EXIF orientation and before normalization
   * scaling. Present only when normalization reduced the image.
   */
  originalDimensions?: {
    width: number
    height: number
  }
}
```

```ts type-equiv
/** Deployment-resolved limits used by upload admission and request buffering. */
interface ImageAttachmentLimits {
  maxImageBytes: number
  maxImagesPerMessage: number
  maxMessageImageBytes: number
  maxImagePixels: number
  /** Maximum intrinsic width and maximum intrinsic height in pixels for one image. */
  maxImageDimension: number
  mediaTypes: readonly ImageMediaType[]
}
```

The reference records intrinsic dimensions and encoded length so clients can lay out history without decoding first, while every authoritative read still re-checks digest, media signature, dimensions, and metadata against the object.

## Commit and verified-read payloads

```ts type-equiv
/**
 * Browser-submitted prompt content accepted by Host prompt endpoints; the
 * accepting Host promotes image parts to durable references through
 * `ctx.attachments.admitPromptContent()` before any message is created, so a wire caller can
 * never cite an attachment it did not upload.
 */
type PromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
    readonly type: 'image'
    readonly mediaType: ImageMediaType
    readonly data: string
    readonly name?: string
  }
```

```ts type-equiv
/**
 * Host prompt content whose upload receipts are resolved. An image part
 * carries encoded bytes awaiting admission, or references an image this
 * service already stored for an upload the same Session staged, with
 * `encodedBytes` holding the byte length of that upload.
 */
type AttachmentAdmissionPart =
  | PromptContentPart
  | { readonly type: 'file'; readonly attachment: FileAttachmentRef }
  | { readonly type: 'image'; readonly attachment: ImageAttachmentRef; readonly encodedBytes: number }
```

```ts type-equiv
/** Host-admitted prompt content with every attachment represented by its durable reference. */
type AdmittedPromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly attachment: ImageAttachmentRef }
  | { readonly type: 'file'; readonly attachment: FileAttachmentRef }
```

```ts type-equiv
/** Base64-encoded image upload accompanying one wire request. */
interface EncodedImageAttachment {
  /** Declared media type, verified against the decoded bytes during admission. */
  mediaType: ImageMediaType
  /** Canonical base64 encoding of the image bytes. */
  data: string
  /** Optional display name; it is never interpreted as a path. */
  name?: string
}
```

```ts type-equiv
/** Request to validate and durably commit one image. */
interface SaveImageAttachment {
  data: Uint8Array
  /** Caller-declared media type, checked against fully decoded bytes. */
  mediaType: ImageMediaType
  /** Optional browser/provider display name; it is never interpreted as a path. */
  name?: string
}
```

```ts type-equiv
/** Stored image bytes returned after reference and digest verification. */
interface StoredImageAttachment {
  ref: ImageAttachmentRef
  data: Uint8Array
}
```

```ts type-equiv
/** Deterministic request-image target selected by one exact model route for one attachment. */
interface ImageRequestTarget {
  /** Maximum request width in pixels; byte-limit enforcement can produce a smaller image. */
  width: number
  /** Maximum request height in pixels; byte-limit enforcement can produce a smaller image. */
  height: number
  /** Hard encoded-byte limit before base64 expansion or Files API upload; successful results never exceed it. */
  maxImageBytes: number
  /** Preferred encoded-byte target, no greater than maxImageBytes; exceeding only this target does not reduce resolution. */
  imageTargetBytes: number
}
```

```ts type-equiv
/** Integer width and height of one projected image. */
interface ProjectedDimensions {
  width: number
  height: number
}
```

```ts type-equiv
/** Cached request version derived from one provider-independent normalized attachment. */
interface RequestImageAttachment {
  /** Cache and upload-index key over the attachment id, policy, and fixed encoder parameters. */
  variantId: ImageVariantId
  /** Durable normalized attachment from which this request version was derived. */
  attachment: ImageAttachmentRef
  /** Encoded request bytes. */
  data: Uint8Array
  mediaType: ImageMediaType
  bytes: number
  width: number
  height: number
  /** Provider-compatible sample depth proven after request encoding. */
  depth: 'uchar'
  /** Provider-compatible color space proven after request encoding. */
  space: 'srgb'
  /** Whether the encoded request version retains an alpha channel. */
  hasAlpha: boolean
}
```

`saveImage()` validates bytes and atomically commits one object before returning its reference. `validateImage()` runs the same admission checks without persisting anything; batch callers validate every member through it before saving any member, so validation rejection leaves no partial objects behind. `admitEncodedImages()` is the wire entry for base64 uploads: it enforces canonical base64, then delegates batch admission to `saveImages()`, which owns the count and aggregate-byte limits and the validate-all-before-save order. `readImage()` accepts a reference from an authorized session path and returns bytes only after integrity verification. The service is deliberately retention-neutral: resumed and forked sessions may share objects, so reference-aware garbage collection is deferred rather than tied to any one session's deletion.

## Document identities

`UserDocId` is an ordinary file address. Optional identity metadata distinguishes publications at that address; selection types carry an expected revision and, for trash, the selected action. The original creator is not necessarily the current owner. Storage and transport consumers enforce these selectors; the types alone do not authorize mutation.

```ts type-equiv
/** Durable identity of one document root's metadata domain. */
type UserDocRootId = Branded<'UserDocRootId'>
```

```ts type-equiv
/** Durable identity of one document, independent of its current filesystem path. */
type UserDocIncarnationId = Branded<'UserDocIncarnationId'>
```

```ts type-equiv
/** Identity of one recoverable-trash action, independent of its original path. */
type UserDocTrashId = Branded<'UserDocTrashId'>
```

```ts type-equiv
/** Version of one durable document incarnation, independent of its current path. */
interface UserDocIdentity {
  readonly incarnationId: UserDocIncarnationId
  readonly revision: number
  /** Original publication actor, when the provider can identify it. */
  readonly createdBy?: UserDocUploadOwnerId
  readonly origin: 'upload' | 'transfer' | 'legacy' | 'admin'
}
```

```ts type-equiv
/** Exact document version selected for a filesystem or ownership mutation. */
interface UserDocSelection {
  readonly docId: UserDocId
  readonly incarnationId: UserDocIncarnationId
  readonly revision: number
}
```

```ts type-equiv
/** One independently addressable trash action; restoring and retrashing produces another action id. */
interface UserDocTrashSelection extends UserDocSelection {
  readonly trashId: UserDocTrashId
}
```

## Upload authority

```ts type-equiv
/** Server-authenticated document actor key used by private uploads and retained as the original publication actor. */
type UserDocUploadOwnerId = Branded<'UserDocUploadOwnerId'>
```

`defaultUserDocDirectoryPage` and `defaultUserDocTrashPage` apply service defaults to context-free listing implementations. The managed Gateway provider computes pages before transport and forwards optional exact mutation selections. Its framed protocol separates bounded metadata from streamed file bytes. The server authenticates runtime tokens, resolves current participants, selects protected storage and commits required catalog delivery before acknowledgement; see the [provider README](../../packages/attachment/userdoc-gateway/README.md).

## Document HTTP ownership

The document HTTP consumer owns accepted handlers and deferred catalog delivery through `UserDocHttpScope`; disposal joins both before releasing storage dependencies. The Gateway broker also joins scope authorization. Managed identity, trash and delivery records live outside runtime-writable roots, and read-driven persistence requires maintenance admission. Legacy standalone catalog synchronization remains advisory.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxattachments--attachmentstore-abstract-seam"></a>

### `ctx.attachments` — `AttachmentStore` (abstract seam)

Immutable binary attachment service. Implementations validate bytes before publishing a reference.

```ts cordis-catalog
/**
 * Validate one image without persisting it.
 * Batch callers validate every member before saving any member.
 * @param input - encoded bytes, declared media type, and optional display name.
 * @returns completion after the encoded raster has been fully decoded.
 */
abstract validateImage(input: SaveImageAttachment): Promise<void>

/**
 * Validate and durably commit one ordered image batch.
 * @param inputs - encoded images in owning-message order.
 * @returns durable normalized attachment references in the same order after every member succeeds.
 */
async saveImages(inputs: readonly SaveImageAttachment[]): Promise<readonly ImageAttachmentRef[]>

/**
 * Admit one Host prompt and replace each encoded image with its durable reference.
 * Text, durable file references, and already stored images pass through unchanged.
 * Every image part counts toward `maxImagesPerMessage` and `maxMessageImageBytes`;
 * a stored image counts the bytes of the upload that stored it. Refused content
 * starts no writes. A prompt without encoded images performs no storage operation.
 * @param content - prompt parts in message order after upload receipt resolution.
 * @returns admitted prompt parts in the same order as `content`.
 * @throws AttachmentError when the image batch is refused.
 */
async admitPromptContent( content: readonly AttachmentAdmissionPart[], ): Promise<AdmittedPromptContentPart[]>

/**
 * Decode and durably commit one canonical base64 file upload.
 * @param input - canonical base64 bytes and optional display name.
 * @returns the durable content-addressed file reference.
 * @throws AttachmentError when the encoding or storage operation is refused.
 */
admitEncodedFile(input: EncodedFileAttachment): Promise<FileAttachmentRef>

/**
 * Identify a failure emitted by this attachment capability by its stable code.
 * @param error - value caught from an attachment operation.
 * @returns whether the value is an attachment failure.
 */
isAttachmentError(error: unknown): error is AttachmentError

/**
 * Validate and durably commit one image before its owning session event is appended.
 * The returned reference describes the persisted normalized image. When
 * normalization reduces the raster, its `originalDimensions` records the
 * orientation-applied input dimensions.
 * @param input - encoded bytes, declared media type, and optional display name.
 * @returns the durable content-addressed normalized image reference.
 */
abstract saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef>

/**
 * Read one image and verify that bytes still match the recorded reference.
 * @param ref - durable reference from the session log.
 * @param signal - optional cancellation for backend read and verification work.
 * @returns the verified bytes and normalized attachment reference.
 * @throws the signal reason when aborted, or a storage error when verification fails.
 */
abstract readImage(ref: ImageAttachmentRef, signal?: AbortSignal): Promise<StoredImageAttachment>

/**
 * Locate the provider-owned normalized object in the harness host filesystem.
 * @param ref - durable normalized attachment reference.
 * @returns an absolute host path, or undefined when this backend is not host-file-backed.
 * @throws an AttachmentError when the durable reference is invalid.
 */
imageHostPath(ref: ImageAttachmentRef): string | undefined

/**
 * Durably commit one file byte-for-byte before its owning session event is
 * appended. Files carry no admission limits: any byte content and length is
 * accepted, and the stored object is the exact submitted bytes. Backends
 * without verbatim file storage keep this default rejection.
 * @param input - exact bytes and optional display name.
 * @returns the durable content-addressed file reference.
 */
saveFile(input: SaveFileAttachment): Promise<FileAttachmentRef>

/**
 * Durably commit one file byte-for-byte from bounded chunks. Providers must
 * apply backpressure and must not collect the complete file in memory.
 * Backends without streamed verbatim storage keep this default rejection.
 * @param input - ordered exact bytes, optional cancellation, and display name.
 * @returns the durable content-addressed file reference.
 */
saveFileStream(input: SaveFileStreamAttachment): Promise<FileAttachmentRef>

/**
 * Read and verify one verbatim stored file as bounded chunks. Providers must
 * not collect the complete file in memory. Backends without verbatim file
 * reads keep this default rejection.
 * @param ref - durable reference from the session log.
 * @param signal - optional cancellation for backend reads and verification work.
 * @returns exact file bytes in order; integrity failures reject the iteration.
 */
async *readFileStream( ref: FileAttachmentRef, signal?: AbortSignal, ): AsyncIterable<Uint8Array>

/**
 * Locate the verbatim stored file object in the harness host filesystem.
 * @param ref - durable file reference.
 * @returns an absolute host path, or undefined when this backend is not host-file-backed.
 * @throws an AttachmentError when the durable reference is invalid.
 */
fileHostPath(ref: FileAttachmentRef): string | undefined

/**
 * Generate or read one deterministic model-request version from the stored normalized image.
 * @param ref - durable provider-independent normalized attachment reference.
 * @param target - route-chosen maximum dimensions, hard byte limit, and preferred byte target.
 * @param signal - optional cancellation.
 * @returns request bytes within the hard limit, actual encoded dimensions, and a cache/upload identity covering every transform input.
 */
readImageRequest( ref: ImageAttachmentRef, target: ImageRequestTarget, signal?: AbortSignal, ): Promise<RequestImageAttachment>
```

Source: [`packages/attachment/attachment/src/index.ts`](../../packages/attachment/attachment/src/index.ts)

<a id="ctxfileuploads--fileuploads"></a>

### `ctx.fileUploads` — `FileUploads`

Host service owning upload storage and receipts keyed by each receiving Agent's exact Session.

```ts cordis-catalog
/**
 * Persist one encoded upload and stage it after the captured caller retains Session write permission.
 * @param agent - receiving Agent resolved from the Remote Agent scope.
 * @param request - canonical base64 bytes and optional display name.
 * @param signal - caller cancellation; completed immutable bytes may remain after cancellation.
 * @returns the staged receipt and durable file reference.
 */
@Remote('upload') async upload(agent: Agent, request: EncodedFileUploadRequest, signal: AbortSignal): Promise<FileUploadValue>

/**
 * Persist raw chunks after Session write authorization and recheck before returning a receipt.
 * Active storage retains the exact Agent; cancellation closes Node streams and joins storage cleanup.
 * @param request - Session identity, ordered bytes, cancellation, and optional display name.
 * @returns the staged receipt and durable file reference.
 */
async uploadStream(request: { readonly sessionId: SessionId readonly data: AsyncIterable<Uint8Array> readonly signal?: AbortSignal readonly name?: string }): Promise<FileUploadValue>

/**
 * Resolve one staged receipt for the receiving Agent's exact Session.
 * @param agent - receiving Agent.
 * @param receiptId - opaque receipt minted for one completed upload.
 * @returns durable file reference, or `undefined` for an unknown or foreign receipt.
 */
resolve(agent: Agent, receiptId: FileUploadReceiptId): FileAttachmentRef | undefined

/**
 * Bind receipts while one prompt enters an Agent inbox.
 * Disposal restores every prior binding unless the caller commits successful delivery.
 * @param agent - receiving Agent.
 * @param receiptIds - distinct staged receipts referenced by the prompt.
 * @param requestId - prompt identity later observed in queue or history.
 * @returns binding kept after commit until queue or history observation retires its receipts.
 */
bindPrompt( agent: Agent, receiptIds: readonly FileUploadReceiptId[], requestId: string, ): PromptFileBinding

/**
 * Retire every receipt accepted by one removed queue occurrence.
 * @param agent - receiving Agent.
 * @param requestId - prompt identity carried by the queue occurrence.
 */
retirePrompt(agent: Agent, requestId: string): void
```

Types: [Agent](core.md) · [SessionId](core.md)

Source: [`packages/client/file-upload/src/index.ts`](../../packages/client/file-upload/src/index.ts)

<a id="ctxuserdocs--userdocstore-abstract-seam"></a>

### `ctx.userDocs` — `UserDocStore` (abstract seam)

Storage for documents a user uploads into their own workspace.

The stored form is an ordinary named file, not an opaque object: a document lands at a real path the agent's filesystem and shell tools can read, which is what lets one uploaded file serve every format without this seam knowing any of them. Nothing here inspects, parses, or whitelists content — `mediaType` is recorded and never acted upon, so an unrecognized format is stored exactly like a recognized one and the agent decides how to read it.

Writes are two explicit steps. `resolveTarget` sanitizes the untrusted client name and computes the path; `save` streams bytes to that path. Naming policy therefore has one auditable home, and `save` never defaults a target of its own.

```ts cordis-catalog
/**
 * Retain a consumer's admitted document operations through shared-owner shutdown.
 * @param drain - idempotent stop-and-join operation that keeps the store usable until it settles.
 * @returns a disposer to release the registration after the consumer has drained.
 */
retainConsumer(drain: () => Promise<void>): () => void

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
abstract save( target: UserDocTarget, body: ReadableStream<Uint8Array>, signal?: AbortSignal, ): Promise<UserDocRef>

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
abstract writeUploadChunk( uploadId: UserDocUploadId, chunk: UserDocUploadChunk, signal?: AbortSignal, ownerId?: UserDocUploadOwnerId, ): Promise<UserDocUploadSession>

/**
 * Start or repeat final verification and publication.
 * @param uploadId - opaque provider-produced identifier.
 * @param sha256 - final SHA-256 digest supplied by the browser.
 * @param signal - optional cancellation.
 * @param ownerId - authenticated actor; bound sessions reject a missing or different owner.
 * @returns verifying, complete, or failed public state.
 */
abstract completeUpload( uploadId: UserDocUploadId, sha256: string, signal?: AbortSignal, ownerId?: UserDocUploadOwnerId, ): Promise<UserDocUploadSession>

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
listPage(query: UserDocPageQuery, signal?: AbortSignal): Promise<UserDocPage>

/**
 * List one directory's immediate children.
 * @param directoryId - store-scoped directory identifier; the empty identifier selects the root.
 * @param signal - optional cancellation for the directory scan.
 * @returns immediate directories and documents.
 * @throws UserDocError when the identifier is invalid or the directory is absent.
 */
abstract listDirectory( directoryId: UserDocDirectoryId, signal?: AbortSignal, ): Promise<UserDocDirectoryListing>

/**
 * Return one filtered page without requiring a consumer to materialize the
 * complete directory result. Providers may override this method with an
 * indexed implementation; the default keeps older providers functional.
 * @param directoryId - directory to inspect.
 * @param query - filtering, ordering and cursor options.
 * @param signal - optional cancellation.
 * @returns matching folders in name order followed by sorted documents, sharing one limit and opaque cursor.
 */
async listDirectoryPage( directoryId: UserDocDirectoryId, query: UserDocListQuery = {}, signal?: AbortSignal, ): Promise<UserDocDirectoryPage>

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
async listTrashPage( query: UserDocListQuery = {}, signal?: AbortSignal, ): Promise<UserDocTrashPage>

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
abstract restore( docId: UserDocId, directoryId?: UserDocDirectoryId, name?: string, signal?: AbortSignal, expected?: UserDocTrashSelection, ): Promise<UserDocRef>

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
abstract createDirectory( parentDirectoryId: UserDocDirectoryId, name: string, ): Promise<UserDocDirectoryRef>

/**
 * Rename one directory within its current parent.
 * @param directoryId - non-root directory to rename.
 * @param name - untrusted replacement leaf name.
 * @param expected - optional complete authorized inventory checked before publication; omitted uses the provider's current selection.
 *   Ordinary edits after that verified selection reconcile independently of the directory rename.
 * @returns the renamed directory reference.
 * @throws UserDocError when the directory is absent, the name is invalid, or the target exists.
 */
abstract renameDirectory( directoryId: UserDocDirectoryId, name: string, expected?: readonly UserDocSelection[], ): Promise<UserDocDirectoryRef>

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
```

Source: [`packages/attachment/userdoc/src/index.ts`](../../packages/attachment/userdoc/src/index.ts)
<!-- END GENERATED cordis-surface -->
