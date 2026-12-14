# Agent Note: Share the Host run record across pages

Status: implemented

English | [中文](2026-12-13-shared-host-run-attempt.zh.md)

## Problem

Two pages starting the same package can receive the same result while the inventory still refers to a different startup attempt.

## Decision

After the existing execution and pending-request checks, a direct page call joins the in-flight start for the same package before allocating a run ID. A different package receives a busy response.

## Alternatives considered

Replacing the latest attempt at completion would overwrite newer state and leave a spurious record during startup.

## Consequences

Inventory and the activation result refer to one run. Active attachment after startup keeps its existing behavior.
