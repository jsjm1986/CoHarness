# Agent Note: Preserve inherited cuts and extension metadata

Status: implemented

English | [中文](2026-12-12-historical-session-markers.zh.md)

## Problem

A fork can inherit earlier seed markers. V3 extension metadata can also use field names that have a separate meaning on Session messages.

## Decision

CoHarness V2 resolves the last inherited marker against the declared count after reading the source. V3 folding uses the V3 reader’s vocabulary to identify opaque ignorable records and remaps only their event position.

## Alternatives considered

Taking the first marker assigns an ancestor’s cut to its descendant. Rewriting every field named like a message coordinate changes extension-owned values.

## Consequences

Contradictory counts and malformed physical ranges still fail. Historical logical and physical readers retain the same inherited prefix.
