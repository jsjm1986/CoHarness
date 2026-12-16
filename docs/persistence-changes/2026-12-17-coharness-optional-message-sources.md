---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-17-coharness-optional-message-sources

English | [中文](2026-12-17-coharness-optional-message-sources.zh.md)

## Summary

The optional timeline and recovery plugins identify notices and continuation requests with two additional message source labels.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-17-coharness-optional-message-sources
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "c5a5d67869389bcccd8f0d8f76f587ed7afcc149cdf098cd58cf91e1c3b5d5b4"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "814ba7274bfb802a6dcfb27d8be47a0985d117bdfbd6d13e25d3de2462c86fed"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "a6bfb34d9a6c99b0502cdc8c755c2cda2dd2d234c71402360fe7a52ff9eb2fff"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "f50f59f479a6cf0ced20b1b02b41674809c1f04a254fc62699d1ff1c665a955f"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "5b98c97492e6844e40a18740d63c2b0bf28c4844e2cd5364d3919d927560b37d"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "a5525ce7531b132b9fb1980dc35028830fabc590b354dedf7f0ee39067c27726"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "1e6b763f2c4f1c832ac9d3b3c8db89bc03ebd9f03f007825038d5280f330b358"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-16-coharness-todo-reminder"
    after: "84f230e05c8b252735d57babc21f612fe8f175ff3d69096cbbbcb40e2c0b7662"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Both labels attribute an ordinary message to its producer. The full notice or request remains in the existing content blocks. Replaying a source label grants no permission, runs no task and cannot trigger automatic recovery. Older readers can use the existing role and content and ignore an unfamiliar attribution. Newer readers accept historical messages without these labels. Session headers, event envelopes and committed generations stay unchanged.

<a id="verification"></a>
## Verification

The timeline feedback tests exercise priority notices. The startup recovery composition tests inspect the logged continuation and reject unsafe automatic retries. The Web side conversation fixture loads a historical Session with the pilots enabled.

<a id="dev-note"></a>
## Dev Note

None.
