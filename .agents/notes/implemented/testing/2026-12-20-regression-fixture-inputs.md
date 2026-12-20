# Agent Note: File modes, compiler libraries and Git worktrees in isolated tests

Status: implemented

English | [中文](2026-12-20-regression-fixture-inputs.zh.md)

## Problem

An inherited umask can prevent a credential test from creating the unsafe mode the provider must reject. Unrelated browser declarations and multiple Git repositories can consume most of a test's time limit under concurrent load.

## Decision

The [credential read](../../../../packages/credentials/credentials-local/tests/local.spec.ts) and [migration](../../../../packages/credentials/credentials-local/tests/migration.spec.ts) fixtures explicitly set mode `0644` on synthetic files beneath private directories. For migration, set the mode after atomic replacement and before the provider reads under the lock.

The [plugin record fixture](../../../../scripts/plugin-record-catalog.spec.ts) declares the ES2024 library. Its synthetic Session types need no DOM declarations. The schema extractor still checks every selected library and compares the ordinary schema before and after the experimental declaration changes.

The [worktree fixture](../../../../packages/experimental/client-ui-forge/tests/local-head.host.spec.ts) gives each truncated path its own repository. A missing directory, an ordinary directory, a directory in the current checkout and a different repository on a branch of the same name must each exclude unstaged files.

## Alternatives considered

Changing the process umask affects unrelated files. Skipping library checks can hide declaration errors. Raising time limits makes a slow case harder to detect.

## Consequences

Each worktree scenario pays for repository setup. The compiler fixture must declare additional libraries explicitly if the sample types acquire new dependencies. Production compiler options, file creation and migration behavior remain unchanged.
