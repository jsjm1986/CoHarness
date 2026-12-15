# Agent Note: Market list versions

Status: implemented

English | [中文](2026-12-13-market-page-version.zh.md)

## Problem

Offsets can identify unrelated entries after an index refresh.

## Decision

Both tool listings return and verify the document timestamp. The entry lookup takes the timestamp from the document that supplied the entry.

## Alternatives considered

A second metadata read could describe a different document.

## Consequences

Callers restart if the index changed. Existing single-entry callers keep their original return type.
