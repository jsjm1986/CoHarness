# Agent Note: Assistant timing across retries

Status: implemented

English | [中文](2026-12-13-assistant-retry-timing.zh.md)

## Problem

Retiring live chunks at settlement discarded the time of the first token from an earlier attempt. The turn footer and session statistics could then report different rates.

## Decision

Read the first token timestamp from a recorded attempt when the step has none. Keep that timestamp across retries. The final message supplies the displayed content and output count.

## Alternatives considered

Timing only the last attempt would omit the waiting time that session statistics already include. Replaying all attempt text would display discarded output.

## Consequences

The footer and window totals can use the same timing definition as the session projection. Existing events contain the required data.
