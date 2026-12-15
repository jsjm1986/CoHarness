# Agent Note: Bounded personal document reads

Status: implemented

English | [中文](2026-12-13-userdoc-range-pagination.zh.md)

## Problem

An offset inside a fixed prefix could never reach later lines. Even a narrow metadata query transferred the entire inventory.

## Decision

Carry a document-specific cursor with the next byte and line. Filter the recursive inventory before returning a bounded page.

## Alternatives considered

Increasing a transport limit would leave the same problem for longer documents and larger directories.

## Consequences

Providers still enumerate the inventory. The reader restarts if the cursor no longer matches the document metadata.
