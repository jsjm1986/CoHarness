# Agent Note: Session state during compaction

Status: implemented

English | [中文](2026-12-13-compaction-session-state.zh.md)

## Problem

Repeated lock checks revisit old history. A rejected flush can carry no reason.

## Decision

Track the newest lock and turn per Session as events arrive. Record flush failure separately from its cause.

## Alternatives considered

Recomputing the lock for each call scales with session length. A sentinel cannot represent every rejection.

## Consequences

Initial inspection still reads existing events. A failed flush leaves the in-memory replacement visible.
