---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-01-unapplied-compaction-summary

English | [中文](2026-12-01-unapplied-compaction-summary.zh.md)

## Summary

Records a completed compaction summary call on the failed closing event when its replacement cannot publish.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-01-unapplied-compaction-summary
baseline: false
changes:
  - root: "event:compaction/end"
    previous: "2026-09-18-coharness"
    after: "af468850378e995191eadffb8fca4aec2bcff6f5ce660494246f14119f2c0ec5"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The audit payload is optional on compaction/end. Existing version 7 records remain valid. Replay reads the payload when present. Only successful summary events supply replacement prices.

<a id="verification"></a>
## Verification

Manual compaction tests cover a rejected replacement batch and its durable failure record. Replay, Session publication, and the assembled headless compaction scenario passed.

<a id="dev-note"></a>
## Dev Note

None.
