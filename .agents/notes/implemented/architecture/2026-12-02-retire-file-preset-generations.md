# Agent Note: Retire unused file preset generations

Status: implemented

English | [中文](2026-12-02-retire-file-preset-generations.zh.md)

## Problem

A superseded file preset can own live plugins and directory watchers. A running Agent may still need those resources during asynchronous teardown, and a cold operation can await a read from the same mounted composition.

## Decision

The registry retains ready standing generations for joined Agents and scoped readers. File stamp changes, authoring removal and realm invalidation retire current mounts. Direct joins share the replacement activation. A child inheriting a live local parent can retain the parent's generation. It takes its own reference before the parent can leave.

Hosted history and skill reads hold a scope lease through their work. An Agent releases its binding after the owning Cordis scope settles, which keeps resources present through concurrent finalizers. After the last reference leaves, the registry disposes the retired scope. A current mount stays available without active readers or Agents.

## Alternatives considered

**Retain every successful validation for the Host lifetime.** File edits can keep creating mounts with their own watchers even when nobody uses them.

**Release resources at the start of Agent scope teardown.** Cordis runs sibling disposers concurrently. The scope may still contain finalizers that call the preset's registered services.

## Consequences

Editing a preset can leave several live generations while Agents still depend on different versions. A replaced mount with no users closes its watchers while the Host stays up.

## Verification

The [mount regression](../../../../packages/preset/agent-preset-registry/tests/mount.spec.ts) uses a real directory watcher and an Agent finalizer with a blocked completion. The [API Proxy regression](../../../../packages/host/apiproxy/tests/api-proxy-agent-preset.spec.ts) holds the reader's lease through cancellation.
