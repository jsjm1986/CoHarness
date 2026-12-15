# Agent Note: Replaying an upload after a rename

Status: implemented

English | [中文](2026-12-13-upload-receipt-address.zh.md)

## Problem

An interrupted upload could replay a committed file at its new location. Receipt validation still required the original address.

## Decision

Keep the initial reservation and validate the current path separately. A different path requires the original upload identity, owner, origin and size.

## Alternatives considered

Rewriting the reservation loses the request. Accepting any new address would allow unrelated files to match.

## Consequences

Receipts without an upload identity still require the original path.
