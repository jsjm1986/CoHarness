---
description: "Shared browser resumable uploader for user documents"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-userdoc-upload

English | [中文](README.zh.md)

Shared browser-only uploader used by the conversation composer and document manager. It sends the `resumable-v1` user-document protocol in bounded XHR chunks, computes per-chunk and final SHA-256 digests, retries transient network failures, and stores opaque session metadata so the same selected file can resume after a page reload.

The package has no Cordis service or UI surface. Host-specific clients provide their relative route, JSON request helper, and network-error adapter; the uploader keeps file bytes in the browser and persists only opaque session metadata in IndexedDB (with a localStorage fallback), never document bytes. Metadata is discarded after the server-reported session expiry (or a seven-day fallback for older records) and is capped at 256 records and 1 MiB per browser storage backend.

Accepted verification uses a separate five-minute browser wait budget. A receiving-session expiry timestamp cannot end that wait; provider status determines completion or failure. The deadline covers pending status reads and the gaps between them. Timeout leaves the outcome unconfirmed and keeps any resumable record subject to its retention policy. For accepted verification the local retention period applies. Selecting the same file again while the record is available checks the original upload before starting another.

Adapters may append a stable query string to every protocol request and provide a resume namespace. The namespace is part of the browser recovery key, so the same file can resume independently in separate personal or project document scopes.

A completed response must contain a valid document reference with the selected file’s byte count and a matching completed progress count. Invalid responses use the host’s existing response-error adapter without reporting success or discarding recovery metadata. Optional document identity fields are validated and preserved; unknown identity fields are omitted.

## Summary

Use `dsh-client-userdoc-upload` as the shared browser uploader behind the conversation composer and document manager. It speaks the `resumable-v1` protocol in bounded XHR chunks with SHA-256 digests, retries transient failures, and persists opaque session metadata so an interrupted upload resumes after a page reload — file bytes never leave the browser except through the upload itself.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="model-experience"></a>
## Model Experience

None, as the browser-side document transport library moves file bytes and registers nothing model-facing.

#### KV Cache effect

None; the package never assembles or sends provider requests.

## Known Limitations and Deferred Work

- **One active file per call** — the host UI owns multi-file sequencing and cancellation; this package deliberately keeps one resumable state machine per selected file.
- **Browser storage is best-effort** — private-mode or quota-restricted browsers may lose the bounded session metadata, after which the server retains receiving sessions until expiry and accepted verification until it settles but the user must select the file again without a local session id.
- **Host adapters own authentication and route availability** — the uploader only maps the callbacks supplied by its consumer and cannot refresh credentials or discover an unavailable document service.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
