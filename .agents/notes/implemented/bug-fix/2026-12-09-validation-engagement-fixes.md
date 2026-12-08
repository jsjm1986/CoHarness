# Agent Note: Gateway quota symmetry, fail-closed fallback descendants, CJK decoding, and SSH/document hardening

Status: implemented

English | [中文](2026-12-09-validation-engagement-fixes.zh.md)

## Problem

Several runtime, gateway, plugin, and client surfaces silently masked invalid inputs or failed opaquely: `GET /admin/api/quotas` omitted project subjects supported by `PUT`, `GET /admin/api/usage` silently ignored unknown or conflicting filters, account deletion left per-user access-policy rows behind, fallback POSIX subprocess cleanup missed `setsid()` descendants, Windows CJK codepage output decoded as replacement characters, SSH target setup failures collapsed into opaque internal errors, `session.create` accepted unknown fields, `dsh-directory-guard` did not explain why `sandbox_permissions` could not widen host grants, `dsh-model-governance` did not distinguish empty catalogs, standalone `userdoc-local` aliased macOS `~/Documents`, and `userdoc-client` derived upload roots from `/api/documents` rather than `/api/documents/uploads`.

## Decision

In [admin-api.ts](../../../../gateway/src/admin-api.ts), `GET /admin/api/quotas` reads project quotas with explicit 400/404 validation matching `PUT`, and `GET /admin/api/usage` rejects unknown query parameters and conflicting `projectId` + `userId` combinations with 400. In [user-service.ts](../../../../gateway/src/postgres/user-service.ts), soft account deletion also deletes rows from the eight per-user permission and access-policy tables so authorization residue does not survive account removal; in [access-invalidation.ts](../../../../gateway/src/access-invalidation.ts), batch coalescing drops node-scoped subjects already subsumed by an organization-wide subject for the same `(userId, projectId)` with equal or stronger `restartRuntime` semantics so cascading permission deletes do not trigger duplicate invalidations per node.

In [spawn.ts](../../../../packages/subprocess/subprocess-local/src/spawn.ts), fallback POSIX cleanup snapshots the process table to retain and signal descendants that leave the fallback process group; snapshot or incomplete-table failures fail closed by retaining tracked descendant identities until observation recovers, matching [incomplete process tables](2026-10-29-incomplete-process-group-observation.md). In [output.ts](../../../../packages/subprocess/subprocess-local/src/output.ts), `decodeCollectedOutput` falls back line-by-line to the Windows CJK locale codepage (`gb18030`, `big5`, `shift_jis`, `euc-kr`) when bytes fail strict UTF-8, while preserving split UTF-8 characters only on slice edges that permit splitting (`splitStart` on head-truncated or offset slices; `splitEnd` on unsealed streams) so untruncated GB18030 lines starting with `0x80..0xbf` bytes are never misread as UTF-8 continuations.

In [ssh-execution.ts](../../../../packages/host/apiproxy/src/ssh-execution.ts) and [api-proxy.ts](../../../../packages/host/apiproxy/src/api-proxy.ts), `SshExecutionError` carries the setup stage, target id, and a 240-character bounded diagnostic across `session.create`, `session.fork`, and `session.updateQueue`; `sessionCreateRequestSchema` in [sessions.schema.ts](../../../../packages/host/apiproxy/src/api/sessions.schema.ts) uses `.strict()`; and `mcpManager/watch` is registered in `PROJECT_TYPERT_PROCESS_WIDE_READS` alongside fixing the async-generator regex in `remote-policy-coverage.spec.ts`.

In [guard.ts](../../../../plugins/dsh-directory-guard/src/guard.ts), denials that include a non-empty `sandbox_permissions` argument state that host directory grants cannot be widened with `sandbox_permissions`. In [access.ts](../../../../plugins/dsh-model-governance/src/access.ts) (with compiled [access.js](../../../../plugins/dsh-model-governance/lib/access.js)), accounts with zero authorized routes report an empty-catalog message distinctly. In [cordis.patch.yml](../../../../packages/bundle/web-app/cordis.patch.yml), standalone `userdoc-local` pins `uploadRoot` to `dshHomePath('documents')` (documented in [standalone document root](../../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/standalone-document-root/guide.md)), and [userdoc-client.ts](../../../../packages/client/ui-conversation/src/client/userdoc-client.ts) resolves the upload root from `${ROOT}/uploads`.

## Alternatives considered

**Silently clear tracked fallback descendants on snapshot error.** Treating an unreadable process table as exit proof lets escaped descendants survive teardown while `waitForExit` falsely reports completion.

**Always strip leading UTF-8 continuation bytes before CJK fallback.** Thousands of valid two-byte GB18030 characters have both bytes in `0x80..0xbf`; stripping them on untruncated buffers corrupts valid GB18030 lines followed by ASCII.

**Auto-migrate `~/documents` into `$DSH_HOME/documents`.** On case-insensitive macOS APFS, `~/documents` aliases the user's personal `~/Documents` folder, so moving files automatically would touch unrelated personal data.

## Consequences

Admin quota/usage endpoints and `session.create` fail loud on malformed or conflicting requests, soft-deleted accounts leave no access-policy residue, fallback POSIX subprocess teardown tracks escaped descendants fail-closed, Windows CJK output decodes cleanly without corrupting truncated UTF-8 tails, SSH mount failures surface bounded stage diagnostics, and standalone macOS document storage no longer collides with `~/Documents`.

## Verification

Covered by [admin-api.spec.ts](../../../../gateway/tests/admin-api.spec.ts), [user-service-postgres.spec.ts](../../../../gateway/tests/user-service-postgres.spec.ts), [access-invalidation-poll.spec.ts](../../../../gateway/tests/access-invalidation-poll.spec.ts), [spawn.spec.ts](../../../../packages/subprocess/subprocess-local/tests/spawn.spec.ts) (100% per-file coverage on `output.ts` and `spawn.ts`), [ssh-execution.spec.ts](../../../../packages/host/apiproxy/tests/ssh-execution.spec.ts), [api-proxy-ssh-target.spec.ts](../../../../packages/host/apiproxy/tests/api-proxy-ssh-target.spec.ts), [remote-policy-coverage.spec.ts](../../../../packages/host/apiproxy/tests/remote-policy-coverage.spec.ts), [guard.spec.ts](../../../../plugins/dsh-directory-guard/tests/guard.spec.ts), [guard.snapshot.spec.ts](../../../../plugins/dsh-directory-guard/tests/guard.snapshot.spec.ts), [governance.spec.ts](../../../../plugins/dsh-model-governance/tests/governance.spec.ts), [document-provider.spec.ts](../../../../packages/bundle/web-app/tests/document-provider.spec.ts), and [userdoc-client.client.spec.ts](../../../../packages/client/ui-conversation/tests/userdoc-client.client.spec.ts).
