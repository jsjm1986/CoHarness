# Agent Note: Workspace registry domain lifetime

Status: implemented

English | [中文](2026-12-02-workspace-registry-domain-lifetime.zh.md)

## Problem

Workspace initialization opens its storage domain asynchronously. Disposal can invalidate the registry before that open resolves. If cleanup is registered after the open, the new handle can outlive its initializing provider. During normal shutdown, a registry mutation may still need the domain for its remaining durable writes.

## Decision

The registry registers domain cleanup before the open settles. Archive checks start when it has loaded its stored state. The domain invokes the registry's shutdown callback before releasing the storage unit, whether shutdown begins at the registry or the storage facility. That callback stops new registry mutations and waits for startup and the admitted queue.

The storage domain is the sole source of committed registry order. Creation retains one staged entity and makes it queryable when its id appears in that order. A synchronous domain listener sees the entity during the commit notification, and the completed create returns that same instance. The durable pending marker supports retry and recovery while the staged entity is private.

## Alternatives considered

**Let the storage facility close any abandoned handles.** A replacement registry may mount before the facility closes. It cannot open a domain that the previous registry still holds. Draining only the storage writer would also omit later writes from an admitted registry operation.

## Consequences

The owner can release a domain acquired during shutdown and a subsequent registry can reopen it. Startup, close, and publication keep the existing record schema and recovery marker.

## Verification

Tests pause domain opening while the registry is removed, then mount a replacement. They also pause Workspace creation with a record write in flight and observe registry shutdown and storage-facility shutdown separately. Each case checks the stored record and order once shutdown settles.

A separate test pauses the order write, checks both lookup paths while it is pending, then verifies that a synchronous domain listener reads the same Workspace object returned by creation. The Host API regression checks that a new Workspace and a new Session both reach the existing incremental stream.
