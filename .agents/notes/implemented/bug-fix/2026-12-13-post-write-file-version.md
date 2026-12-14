# Agent Note: Version read failures after publication

Status: implemented

English | [中文](2026-12-13-post-write-file-version.zh.md)

## Problem

A version lookup can fail after a file has changed. A preflight refusal message would suggest that replay is safe.

## Decision

Report the published path and preserve the read failure. The patch executor asks the caller to verify the outcome before retrying.

## Alternatives considered

Blindly retrying a move could overwrite a destination that was already created.

## Consequences

The source remains available when the destination version could not be confirmed.
