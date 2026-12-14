# Agent Note: Unconfirmed invitation acceptance

Status: implemented

English | [中文](2026-12-12-pending-invitation-outcome.zh.md)

## Problem

A rejected acceptance request was described as a confirmed write followed by a failed refresh.

## Decision

Keep the invitation visible and tell the user to check the list when the write result is unknown.

## Alternatives considered

Automatically repeating the acceptance would repeat a write whose result may be uncertain.

## Consequences

Retry refreshes the list. A confirmed write can still be distinguished from a refresh failure.
