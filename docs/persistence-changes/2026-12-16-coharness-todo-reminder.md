---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-16-coharness-todo-reminder

English | [中文](2026-12-16-coharness-todo-reminder.zh.md)

## Summary

An enabled reminder can append a todo-reminder context snapshot before an accepted model step with unfinished tasks.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-16-coharness-todo-reminder
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "1855799dc07bd6b6cc322713e0b5a4a76d49044e547026ab338ed2975fa797b0"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "24be4570ffbf9899b0f9b15c127b40e9536d4497df596aadc4ce1b7c84e2b5fa"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "2ea524e7f5df6b473759e451fe0ee5cf436dd62c1faadb51ae49297d71be421a"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "6bf61ac22bed568fda2bbaa57807e978fe759ffd94dffbdbb5d98d70372b028a"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "157821d9a694ce7d704541ff577d13cb7399d45cd6e0b09d64da4d97e481b1b0"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "3c8cc193dae0bf5bd392f931d629f65e093187387839e5ca2db7ff7391474932"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "e0592e4b485253bd553bf1db8e34899460219bc479cca2a8ae091748e954db40"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-16-coharness-plugin-reference"
    after: "6a4330ff5a6b38fee75624f844073a956d694d8ce62b3e34bf977496d5d04d9b"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The open MessageSourceMap admits one additional source. The containing messages keep their roles, text blocks and existing event envelopes. Older records need no new fields, and a reader can replay role and content without interpreting the reminder label. A resumed session reuses the saved snapshot. The reminder is off by default. No JSONL generation or SQLite schema changes.

<a id="verification"></a>
## Verification

The keyless reminder scenario replays the logged text. The tool tests cover an absent policy, completed tasks and the reminder interval, including the anchor used after a reminder.

<a id="dev-note"></a>
## Dev Note

None.
