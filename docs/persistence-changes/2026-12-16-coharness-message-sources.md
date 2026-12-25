---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-16-coharness-message-sources

English | [中文](2026-12-16-coharness-message-sources.zh.md)

## Summary

Records optional client time zones and structured system-prompt sources in persisted message metadata.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-16-coharness-message-sources
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-29-project-question-decisions"
    after: "8237626a05518493618ddc769a37700b7edbe58a697365696e490257a1cd4ffe"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-11-29-project-question-decisions"
    after: "40800383ee2469e2c0fe4922c71f2621726ef18f9272f0d2681cabb65b3ad8c7"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-11-29-project-question-decisions"
    after: "ee6676105b3e4ca0332b2154482087e2bfc004feadd9a5508909818cb09be3f5"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-29-project-question-decisions"
    after: "79d284e1d83c36aa17e37b04d707ab04a12d417819f33bd3c3b0421435667b61"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-11-29-project-question-decisions"
    after: "de6edd58fb7cdedce5f3f41222ff41fac8d851165cdc0caca410261389fc765a"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-11-29-project-question-decisions"
    after: "7652fa40fdc019e363b9193ddc409b2501e4b3c5a7fc80bf6098cdb2a56c1824"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-29-project-question-decisions"
    after: "2843cf12296ded8f5599ac8ffd1c307a4ff1d0b2f1f110aecbfda4ed50b6fa5c"
    decision: same-version
  - root: "event:system/message"
    previous: "2026-09-30-v7-tool-result"
    after: "ed3b0ee800e0ef9ab6ddd10cb18ac8ea2e866f624e599a5201ff7ddc74780c5d"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-29-project-question-decisions"
    after: "f11a7742adcc66e84b741da382ae8f8efe0e86bae0ea4deb44064735739f359d"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

A user source may carry clientTimeZone. System prompt sources may carry sections, reset and complete. Section indexes refer to blocks in the same message. Existing version 7 records can omit all four properties. Replay treats a system message without sections as a whole prompt and retains the original event sequence. The inbox and embedded request records share these message types. The header, event envelope, discriminants and storage formats are unchanged. Existing committed generations stay in place.

<a id="verification"></a>
## Verification

The system-prompt and time-context suites cover instruction updates and time-zone selection. Session persistence checks read the upstream version 4 JSONL sample, append to version 7 and reopen it while preserving the original bytes. The SDK migration and resume scenarios replay without a provider key.

<a id="dev-note"></a>
## Dev Note

None.
