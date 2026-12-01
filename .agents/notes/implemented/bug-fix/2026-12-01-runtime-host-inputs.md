# Agent Note: Preserve assigned objects during Runtime preparation

Status: implemented

English | [中文](2026-12-01-runtime-host-inputs.zh.md)

## Problem

Gateway writes generated settings and policy artifacts beneath directories owned by a Runtime account. A directory name can be reassigned while a privileged operation is pending. systemd also applies different parsing rules to environment assignments, directory mounts and credential sources.

## Decision

Linux profile preparation retains the assigned home and policy-package directories for file operations. It publishes generated files by replacing their directory entries with new inodes. Recursive cleanup opens each subdirectory without following links. Project import and ordinary Runtime startup exclude configured service data, including independent backup and tunnel state paths. A persisted Steward project retains its exact assigned workspace.

The unit renderer escapes percent specifiers in filesystem paths and quotes list fields for systemd's grammar. It rejects paths that the systemd 255 executor cannot preserve. The CLI takes supervisor, package-manager and other bootstrap settings from the launching environment. Ordinary workspace credential values retain their existing source precedence.

The Windows ACL provider releases storage through its originating allocator. The read-only token's new-object DACL grants the current logon SID. The credential provider checks the opened document during startup, migration and refresh. Shutdown drains accepted mutations under the writer lock. Persistent shell wrappers carry script text as data until the owning shell evaluates it.

## Alternatives considered

**Check resolved path names immediately before mutation.** A later filesystem lookup can still select a replacement. Retained directory descriptors and new output inodes keep privileged mutation attached to the assigned tree.

**Grant broad permissions so anonymous Windows pipe creation succeeds.** An ACE for the current logon allows required operations inside the logon session. Inherited and ignored stdio retain their existing behavior.

## Consequences

On systemd 255, deployments use credential source paths without spaces or backslashes. See [Runtime startup inputs](../../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/runtime-startup-inputs/guide.md). The existing [credential isolation decision](2026-11-13-runtime-credential-sandbox-and-session-removal.md) governs credential visibility inside Linux sandboxes.
