# Agent Note: Market results after changes

Status: implemented

English | [中文](2026-12-13-market-listing-refresh.zh.md)

## Problem

A pending page can outlive its source or contain older bundle status.

## Decision

Clearing the last source retires the active read and retry. Bundle changes during a read request a fresh copy of all visible pages before publishing results.

## Alternatives considered

Refreshing only the last page would leave earlier installation badges stale.

## Consequences

A burst of notifications during one read requires a single follow-up read. Read errors keep the existing explicit retry.
