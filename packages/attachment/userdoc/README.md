---
description: "User-uploaded document storage seam for the DeepSeek Harness"
kind: "package-reference"
---

# @deepseek-ai/dsh-userdoc

English | [中文](README.zh.md)

The user-document seam. `ctx.userDocs` stores files and folders in the current runtime's document workspace and returns references carrying real absolute paths. Those paths make every document reachable by the agent's own filesystem and shell tools, so the model needs no separate retrieval channel.

This is deliberately the opposite of [`dsh-attachment`](../attachment/README.md), whose objects are content-addressed, private, and invisible to file tools. The two seams coexist: images keep the attachment path because a provider needs their bytes inline, while documents keep the filesystem path because an agent reads them like any other file.

`resolveTarget` is an explicit step, not a default hidden inside `save`: it sanitizes the client-supplied name, resolves the selected directory inside the document root, and returns the exact path `save` will create. Callers resolve first, then stream bytes into `save`, so admission and containment are decided before a single byte is written. A finite `maxFileBytes` is enforced against received bytes; `null` leaves the per-document size unlimited. Failed writes leave nothing behind.

The same seam also owns resumable upload sessions. Providers create an opaque session, accept sequential range-checked chunks, verify per-chunk and final SHA-256 digests, and publish a `UserDocRef` only after the complete file is verified. Session state is provider-owned and never exposes a temporary path to the browser. `UserDocUploadOwnerId` is supplied separately from browser metadata by the authenticated server. Every resumable operation must use the initiating actor; a missing or different actor receives `DOCUMENT_UPLOAD_NOT_FOUND`. Ownerless compositions can access only ownerless sessions.

`listDirectory` returns one folder's immediate children, while `list` retains the recursive document view used by prompt attachment and older consumers. `listDirectoryPage` and `listTrashPage` provide bounded, filtered cursor pages for large workspaces. `createDirectory`, `renameDirectory`, and `removeDirectory` manage ordinary folders; root rename/delete and non-empty deletion are rejected. `move` accepts a document id and destination directory id and never replaces an occupied name. `listTrash`, `trash`, `restore`, and `purge` expose a provider-owned recoverable lifecycle; retention and physical cleanup are provider policy. Directory and document ids are opaque root-relative values; providers validate them again whenever they cross into the filesystem. `listPage` selects matching files recursively and counts matches before paging. `openRead` accepts an inclusive zero-based byte range and returns whole-file metadata. Matching folders precede files and share the page limit and cursor. `totalDirectories` counts matching folders separately. Set `documentsOnly` to page files alone.

`UserDocRef.identity` and trash identity fields are optional for previously serialized references. `UserDocIdentity` records an incarnation, revision and the original creator; `UserDocSelection` and `UserDocTrashSelection` name an expected version and action. A path remains an ordinary file address, and the original creator does not replace a current ownership check. The browser-safe `/identity` entry exports `decodeUserDocIdentity` without the Cordis service. It validates persisted or wire metadata and returns only known fields; an invalid supplied identity must be refused, rather than treated as an identity-free reference.

`mediaType` is recorded verbatim and never verified, parsed, or dispatched on. There is no format allowlist. A harness accepts what a person uploads and lets the agent decide what the file is; server-side parsing, text extraction, and thumbnailing are outside this seam by design.

Storage is not content-addressed, so two uploads of identical bytes are two files with two identifiers. Deleting one cannot affect the other, which is what a person expects of files in their own directory.

Personal and project stores are isolated runtime stores. The Gateway document broker can copy a snapshot between any two authorized scopes, including project-to-project, without making a document id or path portable; the target store resolves a new id and name. An organization-level metadata catalog records ownership, snapshot lineage, retries, and audited operations while file bytes remain in the runtime store.

Providers with teardown resources publish through `ctx.provide` in their composed resource effect. `retainConsumer` registers HTTP request drainage, including when the consumer and provider begin unloading independently.

Provider adapters can reuse `defaultUserDocDirectoryPage` and `defaultUserDocTrashPage` against context-free listing implementations; paging and validation remain identical to `UserDocStore` defaults. `USERDOC_ERROR_CODES` and `userDocErrorStatus` define the shared stable error codes and HTTP mapping, including permission refusal, pending-request saturation and malformed transport metadata.

`UserDocScope.nodeId` identifies computer-local storage independently of a Runtime; `nodeName` is display metadata. The browser-safe `userDocLocationUrl` export in `/identity` binds paths under the `/api/documents` route to that scope and routes managed overview/copy operations through the Gateway. The server rechecks current account, computer and project permissions; a location descriptor grants no authority. `UserDocLocation.metadataOnNode` marks project names that must be resolved on the owning computer; its initial `name` is a public project identifier. See the [browser document reference](../../../gateway/docs/node-agent/browser/README.md).

## Summary

Use `dsh-userdoc` as the document seam: `ctx.userDocs` stores files and folders in the runtime's document workspace and returns references carrying real absolute paths, so the agent reads documents with its ordinary filesystem and shell tools. It is the deliberate opposite of `dsh-attachment`, whose objects stay content-addressed and invisible to file tools; images keep the attachment path while documents keep the filesystem path.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the host prompt-assembly consumer, which decides whether a document reaches the model as inlined text or as a path to read; the seam only supplies the reference and inline-size threshold.

#### KV Cache effect

No direct invalidation; the consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

- **No business quota accounting** — providers may leave the per-file limit unlimited, while a concrete provider remains responsible for disk-availability and temporary-session safety.
- **`list` walks one document root** — there is no index or cross-root view, so a very large workspace is scanned in full for recursive consumers.
- **No content verification on read** — unlike the content-addressed attachment path, a document is an ordinary file that anything with filesystem access may have changed since upload, and `bytes` is the length recorded at upload time.
- **Snapshot copies are not synchronized** — a cross-scope transfer is one-way and independent after the target file commits.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
