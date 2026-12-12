---
description: "Prebuilt system primitives for Linux confinement, POSIX locks and directory handles."
kind: "package-library"
---
# @deepseek-ai/node-addon-system

English | [中文](README.zh.md)

## Summary

Use the Linux `landlock-run` executable to confine subprocesses, `./flock` to acquire a POSIX write lock, or `./directory` to retain directory objects during asynchronous reads and creation. Platform packages contain precompiled binaries; consumer installation never builds native code. Authorization, sandbox policy and Session lifecycle remain with callers.

## Table of Contents

- [Use](#use)
- [Support](#support)
- [Development](#development)

## Use

`@deepseek-ai/node-addon-system/landlock-run` exports `launcherPath`, `probe`, and `grantArgs` for Landlock. Its executable name, flags, and failure semantics are defined by the [CLI contract](docs/cli-contract.md).

The [flock behavior contract](docs/flock-contract.md) maps descriptor, process, and advisory-lock semantics to independent native tests.

`@deepseek-ai/node-addon-system/flock` exports `tryLockExclusive(fd): Promise<void>`. Keep the descriptor open until completion. Acquisition uses nonblocking exclusive flock; contention rejects with `EAGAIN` or `EWOULDBLOCK`, and closing the final descriptor for the open file description releases the lock. See the [entry README](packages/entry/README.md).

Native directory errors expose a negative Node errno with or without a path. `@deepseek-ai/node-addon-system/directory` exports `DirectoryHandle` for descriptor-relative traversal, bounded reads and child creation. After a lock or directory handle has loaded the addon, `readDirectoryFileMetadata` can return all names and a selected regular file's stat fields in one worker operation. See the [directory behavior contract](docs/directory-contract.md).

Importing an entry does not load an addon. A missing Landlock executable probes unusable. Missing native bindings reject lock acquisition and directory handle creation.

## Support

Linux x64/arm64 packages contain the static Landlock executable and separate glibc/musl `system.node` files. macOS x64/arm64 packages contain `system.node` only. Landlock additionally needs an enforcing Linux kernel; Windows uses the Harness's existing locking implementation. The [support matrix](docs/support-matrix.md) names builders and verification owners.

## Development

From this directory, `pnpm build:ts` builds the entry, `pnpm build:native` builds the host's declared native payload, and `pnpm build:test-oracle` builds an independent flock syscall fixture. Then `pnpm test` exercises entries, locks, directory ownership, packaging and available kernel behavior. Linux requires musl-gcc for a complete build; macOS uses cc. The root `pnpm run build:native-system` builds only the current host addon for source tests.

The native packaging scripts validate all platform payloads in a staging directory before replacing any installed binaries. If a replacement fails, the script reverses earlier moves. If restoration also fails, it reports the retained staging directory for manual recovery. The version helper uses the repository’s SemVer dependency and restores the original manifests and root lockfile when an update or its verification fails.

The [architecture](docs/architecture.md), [packaging](docs/packaging.md), and [release procedure](docs/release.md) own implementation and publication details.

### Dev Note

None.
