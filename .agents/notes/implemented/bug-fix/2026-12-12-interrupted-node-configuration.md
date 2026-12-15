# Agent Note: Verify interrupted node configuration changes

Status: implemented

English | [中文](2026-12-12-interrupted-node-configuration.zh.md)

## Problem

A node can lose its service controller after the new settings reach disk. Repeating candidate checks at this point can mark the request failed before the running revision is known.

## Decision

Pending requests require a full preflight. For an interrupted application the controller checks ownership, write epoch and maintenance state, then verifies the recorded service revision. It restores the previous settings if health verification fails.

## Alternatives considered

Restarting every interrupted service would also restart an already healthy candidate or a restored service.

## Consequences

A transient maintenance failure leaves the application open for retry. A stale write epoch invalidates the request. The local recovery command retains its full preflight.
