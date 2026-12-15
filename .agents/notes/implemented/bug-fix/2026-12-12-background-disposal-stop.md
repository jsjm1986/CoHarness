# Agent Note: Remember a stop during background workflow disposal

Status: implemented

English | [中文](2026-12-12-background-disposal-stop.zh.md)

## Problem

Shutdown may send its only stop while the first disposal is pending. Installing a retry callback after failure leaves the job waiting for a request that has already arrived.

## Decision

Keep one pending stop signal from job creation. Consume it on disposal failure and replace it before the next attempt.

## Alternatives considered

Unconditional retries would keep invoking a failing provider without another stop. Publishing a result before disposal would release ownership too early.

## Consequences

Multiple stops before a retry coalesce. Another failure waits for a new stop. Recovery settles the job as failed with the cleanup diagnostic and releases the owner.
