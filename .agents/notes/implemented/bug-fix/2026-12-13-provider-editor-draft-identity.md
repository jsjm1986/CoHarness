# Agent Note: Provider draft ownership

Status: implemented

English | [中文](2026-12-13-provider-editor-draft-identity.zh.md)

## Problem

Changing the target can leave a query or save in flight. Several incomplete rows can also share an empty ID.

## Decision

Invalidate discovery when request fields change. Close only the submitting draft. Preserve unfinished rows when adopting candidates.

## Alternatives considered

Locking the entire form would prevent edits to independent fields.

## Consequences

Late replies cannot populate or close a replacement draft.
