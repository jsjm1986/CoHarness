# Agent Note: Keep cleanup and cancellation with the owner of each resource

Status: implemented

English | [中文](2026-12-16-async-resource-ownership.zh.md)

## Problem

A pooled language server could inherit its first query's cancellation. A stalled close write could block a finished request. An observer could see a scheduled cleanup before its completion was available, and one rejected cleanup could hide other failures or prevent the next job from starting.

## Decision

Detach query cancellation on allocation and keep provider cancellation for the server's lifetime. Bound document close and graceful shutdown separately. Publish completion before notifying synchronous observers. Join every teardown attempt, report independent failures together and keep the queue available after reporting idle cleanup errors.

## Alternatives considered

Sharing a single cancellation signal across all borrowers would let one completed request interrupt another. Waiting for only the first failing cleanup would return before the remaining resources settled.

## Consequences

Callers can wait for the revision they observed. Late work cannot invalidate a replacement skill registration or restore console subscriptions after disposal. Regression tests use synthetic providers, deferred operations and in-memory streams.
