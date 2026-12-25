---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-24-selected-compaction-position

English | [中文](2026-12-24-selected-compaction-position.zh.md)

## Summary

Adds the `compaction/threshold` event that records a session's selected automatic-compaction position, and an optional `outcome` on `compaction/end`.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-24-selected-compaction-position
baseline: false
changes:
  - root: "event:compaction/end"
    previous: "2026-12-01-unapplied-compaction-summary"
    after: "deecb70a1fd705b6301ee278a2f997fcdd9250208cdf717d6e863d19ce3a759e"
    decision: same-version
  - root: "event:compaction/threshold"
    previous: null
    after: "1acca3cb9a682435e4caccfdecee547a3057393d9fad9a81f301677aa9a87c09"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

`compaction/threshold` is log-only and required. An older reader refuses a log that contains it instead of continuing the session at another position; it cannot skip the event. Only sessions with a selection or an applied personal default contain it. `outcome` states whether later steps retry, have paused, or were cancelled. Older readers ignore it and still release the lock and read `error`. Newer readers treat an absent `outcome` as a failure that may be retried, which matches the behavior that wrote those records. A log without `compaction/threshold` uses the automatic position. Session headers and the event envelope stay unchanged.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/compaction packages/client/ui-compaction-threshold packages/client/ui-conversation: 1410 tests passed. They cover folding the selection from the log, deferral to the end of a turn, and failed attempts with and without an outcome. apps/web/tests/compaction-position.e2e.ts records the events in the assembled application.

<a id="dev-note"></a>
## Dev Note

None.
