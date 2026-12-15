# Agent Note: Preserve existing styles after an optional chunk fails

Status: implemented

English | [中文](2026-12-12-lazy-chunk-style-rollback.zh.md)

## Problem

A failed lazy factory shared its package identifier with cached modules. Package-wide cleanup removed the healthy modules’ styles even though they remained loaded.

## Decision

Capture existing style elements by identity. On failure, remove only newly inserted unclaimed styles or styles tagged for the failing owner.

## Alternatives considered

Removing all styles by package remains appropriate at package teardown, where the module cache is also retired.

## Consequences

Existing pages, other packages and previously loaded chunks keep their style elements. This applies to synchronous factory execution.
