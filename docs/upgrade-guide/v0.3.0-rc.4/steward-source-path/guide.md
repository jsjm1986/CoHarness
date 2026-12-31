---
kind: upgrade-guide
description: "Gateway rejects ambiguous Steward Git source paths and treats an empty source as a request to skip Git preparation."
---
# Steward Git sources require absolute directory paths

English | [中文](guide.zh.md)

## Change

Gateway used to interpret an explicit empty `HGW_STEWARD_SOURCE` as its working directory. Empty and omitted values now both skip Git preparation. A relative path, whitespace-only value, control character or filesystem root prevents Gateway startup, including when Steward is off.

## Migration

1. Inspect `HGW_STEWARD_SOURCE` in each node's launch environment. For Git provisioning, use the absolute path of the intended repository. Confirm the configured path before restarting.
2. To protect a directory independently, add it to [`HGW_PROJECT_RESERVED_ROOTS`](../../../../gateway/README.md#project-directory-reservations) on a version that supports the setting. Keep the existing source until an isolated check with the source omitted rejects direct import with `project-path-reserved` and allows an unrelated directory.
3. If Git provisioning is unnecessary, omit the source or set it to an empty string. Confirm that preparation creates no new worktree. Existing checkouts and their Git registrations remain in place.
4. Older versions ignore the new setting. Before a downgrade, verify the previous launch environment and workspace together in isolation so that project exclusions remain effective.
