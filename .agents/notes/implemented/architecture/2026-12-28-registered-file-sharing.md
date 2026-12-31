# Agent Note: Registered link access and file downloads

Status: implemented

English | [中文](2026-12-28-registered-file-sharing.zh.md)

## Problem

A publisher needs to share a report without granting access to the project. Administrators need to identify the account that opened each version or requested a download, even when the file lives on another computer.

## Decision

[File publications](../../../../gateway/src/artifact-shares.ts) store one copy per link, bound to its publisher, Runtime and source. An explicit revision check protects updates. The Gateway reads the file through the same authenticated routes as the document manager. It renders HTML in a sandbox and applies [the organization policy](../../../../gateway/README.md#registered-sharing) at access time.

[Registered identities](../../../../gateway/src/external-users.ts) live outside membership and workspace authorization. A share grant records the verified login that redeemed it. Migration 174 closes anonymous grants while retaining the original links. Disabling an external account withdraws its logins and disconnects its live grants.

[Download admission](../../../../gateway/src/file-downloads.ts) records the viewer before delivering bytes. Admission and completion each check the current maintenance mode and write epoch. The Gateway counts both writes until their SQL settles and holds no ledger writer during transfer. If maintenance or a stale write epoch blocks admission, the Gateway returns HTTP 503 before forwarding or opening a file. Responses with a body include the write gate verdict. If completion is blocked, the original record stays pending. Each attachment carries its authorized filename, revision and space into the completion update. Only a finished HTTP 200 response with attachment bytes records all three. Earlier file-link rows have no space and retain the request revision. A watch cannot also request an attachment. The destination recognizes an attested node socket so the same transfer has one entry. Internal file copies and successful HEAD probes produce no download entry. Browser exports report their proposed filename before dispatch. Unsupported inline types return HTTP 415 to keep previews separate from download requests.

## Alternatives considered

Publishing the source path would expose future edits. A nickname alone cannot identify a returning login. Counting successful responses at every Gateway would double-count forwarded requests. A menu-only switch would leave existing URLs usable.

## Consequences

The database holds usernames, access history, request addresses, file identifiers and publication bytes. The log records server transmission or export authorization and cannot prove a local save. Self-registration cannot verify a person's real identity. Revocation stops subsequent requests and cannot recall previously delivered content. Migrations 173 through 175 require a coordinated Gateway rollout.
