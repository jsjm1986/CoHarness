# Agent Note: Release only the current child relationship

Status: implemented

English | [中文](2026-12-12-sdk-child-notification-ownership.zh.md)

## Problem

Different parent sessions may use the same local child ID. Finishing the previous run late could remove the current parent from the TypeScript client’s subscription map.

## Decision

Remove a child only when the finishing notification names its current parent, matching the Python client.

## Alternatives considered

Removing by child ID alone discards the parent identity already supplied by the server.

## Consequences

The new parent retains its descendant notifications until its own finish. The wire format still identifies a relationship by parent and child.
