# Agent Note: Isolate stateful Web snapshot suites in their own processes

Status: implemented

English | [中文](2026-09-05-web-snapshot-process-isolation.zh.md)

## Problem

The long Web snapshot lane intermittently failed stateful suites after unrelated files had already run in the same Vitest process. The same suites passed when selected alone, while the failing file set changed between CI attempts.

## Decision

The [Web snapshot runner](../../../../scripts/run-web-snapshots.ts) runs suites that retain browser, session, replay, or layout state in separate Vitest processes before starting its worker pool.

The [personal runtime latency test](../../../../apps/web/tests/personal-runtime-latency.e2e.ts) also runs before the pool. Its 50 samples include time spent waiting for the local server. Running another browser suite alongside it can add scheduling delays to the measured 95th percentile. The worker limit for the remaining suites stays the same.

## Consequences

Each isolated suite pays one process startup, but its module state, environment restoration, browser lifetime, and replay cursor cannot leak into another suite. Add a suite to the isolated list only when standalone success and full-lane interference show that process ownership is the missing guarantee.

## Alternatives considered

**Raise browser timeouts or retry failed assertions.** Rejected because the failures changed files between runs and the same suites passed alone; retries would hide process-state leakage. **Run the entire Web lane in one process.** Rejected because it preserves the shared module and environment state that caused the non-deterministic failures.

## Testing

The affected suites pass when run together from a clean checkout. CI must re-run the full Web snapshot gate to validate the process split on the hosted runner.
