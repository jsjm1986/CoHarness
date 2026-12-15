# Agent Note: Configuration refresh completion

Status: implemented

English | [中文](2026-12-13-config-refresh-drain.zh.md)

## Problem

A change arriving between the last queue check and a deferred cleanup could be left unprocessed.

## Decision

Claim the refresh before invoking the callback and release it synchronously with the last queue check. Stop accepting and starting work on disposal.

## Alternatives considered

Clearing the active promise in a separate continuation leaves a gap after the last check.

## Consequences

Notifications still coalesce during refresh. Disposal waits for active work outside the current transaction.
