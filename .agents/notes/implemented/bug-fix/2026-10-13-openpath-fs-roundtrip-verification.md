# Agent Note: host.openPath verifies client paths through the filesystem

Status: implemented

English | [中文](2026-10-13-openpath-fs-roundtrip-verification.zh.md)

## Problem

`host.openPath` and `host.fileApplications` accepted whatever absolute string the browser payload carried and handed it straight to the native opener or association query. `authorizePersonalConfiguration` stopped collaborative callers, but the trusted local client could still name a path the composed filesystem had no authority over — a remote-workspace path, a symlink whose canonical target lives elsewhere, or any Host path the deployment never vouched for. Upstream's `SessionController.verifyDesktopPath` (present in both alpha releases) closes that gap.

## Decision

The Host verifies the physical path against its default and registered local workspaces. A mounted filesystem must also map the path back to the same Host location. Associated applications receive supported regular documents, the file manager browses ordinary directories, and runnable items can be revealed. Injected desktop openers follow the same checks.

The two surfaces that carry client paths — the `host.openPath` and `host.fileApplications` RPCs — verify; server-resolved targets (`agentPreset.openDocument`'s preset directory, `settings.openDocument`'s provider materialization) carry no client path and skip the check.

## Alternatives considered

**Verifying inside `openTarget`.** Rejected: `agentPreset.openDocument` and `settings.openDocument` reach the same helper with server-resolved paths that legitimately live outside the fs authority (a shipped preset directory), so the boundary sits at the RPC surface where the caller's path enters, matching upstream's method-level verification.

**Refusing when `ctx.fs` is absent.** Rejected: fs is an optional capability in this composition (`ctx.get('fs')`), and deployments legitimately mount an injected opener without it; removing their desktop gestures would be a behavior regression, not a security gain.

## Consequences

A payload naming a path the composed filesystem cannot vouch for fails `bad-request` before any native command runs; paths that do round-trip — including relative paths normalized through `resolve` — open unchanged. Spec fixtures must name canonical paths: on macOS `/tmp/x` realpaths to `/private/tmp/x`, which is precisely what the check rejects.

## Verification

`packages/host/apiproxy/tests/native-open-policy.spec.ts` covers the verified absolute/relative handoff, unmapped and remapped `bad-request` refusals for both `open` and `reveal`, the empty path, a filesystem round-trip failure as `internal`, and the same verification for `fileApplications`. `api-proxy-workspace.spec.ts` exercises the pass-through against the real `LocalFileSystem` on canonical temp paths.

## Related

- [Filesystem capability seam](../architecture/2026-06-17-filesystem-capability-seam.md) — owns the `processPath`/`processPathFromHostPath` vocabulary this check uses.
