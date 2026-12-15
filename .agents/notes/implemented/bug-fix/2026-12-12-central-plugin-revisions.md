# Agent Note: Preserve central plugin revisions across clears

Status: implemented

English | [中文](2026-12-12-central-plugin-revisions.zh.md)

## Problem

Clearing a central plugin override removes its revision. A later save can reuse a revision already applied or still being projected, so startup skips the replacement.

## Decision

Allocate a revision on the locked instance above its policy and applied revisions and the current override. Clearing preserves the last allocated revision, including a legacy override recorded only on the deleted row.

## Alternatives considered

Resetting the applied marker loses the running profile’s actual revision. Allocating from that marker alone allows a late acknowledgement to cover a replacement.

## Consequences

The absent override still reads as revision zero. Administrators and live publishers use the actual revision returned by each save. Node-hosted content keeps its own allocator.
