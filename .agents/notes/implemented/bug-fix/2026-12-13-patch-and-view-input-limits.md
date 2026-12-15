# Agent Note: Byte and entry limits in text operations

Status: implemented

English | [中文](2026-12-13-patch-and-view-input-limits.zh.md)

## Problem

A second edit may need to read more bytes than the normalized patch text occupies. Short views could also require an entire listing.

## Decision

Use the editor’s newline rules for simulated reads. Limit file inputs by the provider budget and share one enumeration allowance across directory levels.

## Alternatives considered

Charging every retained patch by its on-disk size would reject valid single writes. Clipping formatted output alone leaves input work unbounded.

## Consequences

Subsequent edits can fail during preflight. Listings signal a partial result even if most entries were hidden.
