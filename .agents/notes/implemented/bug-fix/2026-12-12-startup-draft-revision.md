# Agent Note: Startup draft revisions

Status: implemented

English | [中文](2026-12-12-startup-draft-revision.zh.md)

## Problem

A background read could attach a newer revision to the contents of an older edit.

## Decision

Keep the revision and startup draft together until the edit ends.

## Alternatives considered

Using the last displayed revision loses the comparison with the original saved composition.

## Consequences

Concurrent saves reach the normal conflict handling. Later edits start from the refreshed state.
