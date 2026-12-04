# Agent Note: Validate Windows move source types through owned handles

Status: implemented

English | [中文](2026-12-04-windows-move-source-type-validation.zh.md)

## Problem

Windows `MoveFileExW` with `MOVEFILE_REPLACE_EXISTING` may complete a directory-over-file replacement that POSIX `rename` refuses, so the file-over-file replacement contract of [the document directory mover](../../../../packages/attachment/userdoc-local/src/directory-move-win32.ts) depended on platform behavior rather than enforcement. A bare-path `lstat` validation cannot close the hole on Windows: the native test harness interposes on owned-handle operations, and path inspection outside that ownership escapes both the harness and the swap resistance the handles exist to provide.

## Decision

For a replacing move, the mover opens the source through `CreateFileW` with backup semantics and reparse-point traversal disabled, reads its attributes through `GetFileInformationByHandle` on that owned handle, and refuses directories and reparse points before calling `MoveFileExW`. The handle uses maximally permissive sharing and closes before the rename so it cannot interfere with the delete access the rename requires; the residual swap window matches the one the POSIX `lstat` placeholder check already accepts.

## Alternatives considered

**Delegate type compatibility to `MoveFileExW`.** The Windows relocation completed a directory-over-file replacement that the contract forbids, so platform behavior is not enforcement.

**Validate with a bare-path `lstat`.** Path inspection outside the owned-handle discipline bypasses the native harness interposition the Windows suites rely on and re-introduces the within-check swap the handles exclude.

**Hold the source handle open across the rename.** Pinning the object through the operation would close the residual window, but the rename requires delete access whose sharing interaction with an open handle is platform-version-sensitive; the accepted window matches the existing POSIX check.

## Consequences

The file-over-file replacement contract is enforced at the decision point on every platform. A replacing move whose source is a directory or reparse point now fails before any relocation, and the Windows harness observes the validation through the same owned-handle channel as the move itself.

## Verification

[The directory-move suites](../../../../packages/attachment/userdoc-local/tests/directory-move.spec.ts) stage a directory over a regular placeholder and require refusal while the bytes of both sides survive, on the Windows native lanes as well as POSIX.
