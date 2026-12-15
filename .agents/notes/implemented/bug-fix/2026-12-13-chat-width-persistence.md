# Agent Note: Saving a fixed chat width

Status: implemented

English | [中文](2026-12-13-chat-width-persistence.zh.md)

## Problem

Two queued writes shared a single status. Leaving fill mode could hide a rejected width.

## Decision

Wait for the settings source to confirm the latest width before clearing fill mode.

## Alternatives considered

An immediate second write can suppress the first error. Account settings support one field per request.

## Consequences

The preview stays responsive. A later failure leaves the accepted width available for retry.
