# Agent Note: Matching stored events to their revision

Status: implemented

English | [中文](2026-12-13-prepared-session-revisions.zh.md)

## Problem

The metadata lookup and the body read can describe different revisions. Reusing the earlier token would mislabel the event prefix.

## Decision

Use the revision returned by the read handle. For a legacy provider, require matching revisions on both sides of a cache miss.

## Alternatives considered

A second metadata lookup alone could name events appended after the read.

## Consequences

Cache hits still need one lookup. A changing legacy source can return a source conflict until a stable read succeeds.
