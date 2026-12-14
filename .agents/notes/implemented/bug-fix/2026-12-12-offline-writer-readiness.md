# Agent Note: Maintenance readiness for offline Gateways

Status: implemented

English | [中文](2026-12-12-offline-writer-readiness.zh.md)

## Problem

An offline label let a fresh writer appear ready before it drained.

## Decision

Require zero writes after the first heartbeat and a maintenance acknowledgement while fresh. A stale zero report also needs an offline declaration.

## Alternatives considered

A status change alone cannot stop an active process. Requiring every unused node to heartbeat would block initial setup.

## Consequences

Runtime stops remain necessary unless physical isolation has been recorded. A node that reported an unknown count must report again or be isolated.
