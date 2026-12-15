# Agent Note: Acquire the connection loop only after validation

Status: implemented

English | [中文](2026-12-12-connection-loop-admission.zh.md)

## Problem

Rejecting the first set of connection options could leave an unused handle marked as owned.

## Decision

Use the constructed controller as the sole record of loop ownership. Configuration validation runs before it is assigned.

## Alternatives considered

Resetting a separate flag on each construction error would duplicate the controller’s lifetime.

## Consequences

The caller can correct an option and start the same handle. A second consumer still cannot start an active loop.
