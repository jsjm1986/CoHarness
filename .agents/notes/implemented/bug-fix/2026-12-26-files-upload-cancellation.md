# Agent Note: Cancelling a Files upload at dispatch

Status: implemented

English | [中文](2026-12-26-files-upload-cancellation.zh.md)

## Problem

When the last caller cancels an image upload, the Files client aborts the HTTP request. With the version of undici bundled in Node.js 24.19.0, a `FormData` encoder can enqueue another part after cancellation has closed the stream. The resulting unhandled rejection can terminate the process even if the caller handles the cancelled request.

## Decision

The [Files client](../../../../packages/llm/llm-deepseek/src/files-api.ts) constructs one multipart `Blob` from the two expiry fields and the image before dispatch. It escapes quotes and line breaks in the filename and uses the same random boundary in the header and the body. The last caller can still abort the transport immediately.

## Alternatives considered

**Serializing the entire form through a Response.** Reading the encoded form into a second blob copies the full image again. A composite blob can reuse the file bytes.

**Requiring a newer Node.js release.** Existing deployments satisfy the workspace engine range and still need safe cancellation.

## Consequences

The client owns the multipart framing for these three fields. A new upload field needs matching encoding and a check of the decoded request. The [loopback test](../../../../packages/llm/llm-deepseek/tests/files-upload-cancel.spec.ts) cancels at two points immediately after dispatch.
