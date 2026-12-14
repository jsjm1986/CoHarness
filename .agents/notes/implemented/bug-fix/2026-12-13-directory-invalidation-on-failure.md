# Agent Note: Directory changes during a failed read

Status: implemented

English | [中文](2026-12-13-directory-invalidation-on-failure.zh.md)

## Problem

A watch notification can arrive while the directory listing is pending. Its result can still be unavailable.

## Decision

Use the pending change to request one follow-up read while automatic refresh remains active. Stop on cancellation or a second consecutive failure.

## Alternatives considered

Repeated unconditional retries could continue even when no newer change is available.

## Consequences

A successful refresh resumes normal coalescing. A paused node retains the pending change.
