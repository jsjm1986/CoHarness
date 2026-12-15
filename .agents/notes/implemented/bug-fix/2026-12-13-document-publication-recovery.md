# Agent Note: Recovering a linked document

Status: implemented

English | [中文](2026-12-13-document-publication-recovery.zh.md)

## Problem

An error after publication could erase the recovery intent or incorrectly fail an upload. A legacy trash record could also reject a valid modification time.

## Decision

Record the link before checking its parent again. Let the sweep retry private cleanup after successful verification. Validate file time separately from retention deadlines.

## Alternatives considered

Abandoning every failed call loses evidence of a completed link. Ignoring all errors would lose verification failures.

## Consequences

Recovery can finish the same managed publication. Standalone uploads report the verified file. Pre-1970 timestamps round-trip.
