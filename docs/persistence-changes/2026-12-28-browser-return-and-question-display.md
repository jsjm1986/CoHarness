---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-28-browser-return-and-question-display

English | [中文](2026-12-28-browser-return-and-question-display.zh.md)

## Summary

The `browser-return` source identifies a reminder after a user hands browser control back. Project questions may carry a translated heading in `displayQuestion`.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-28-browser-return-and-question-display
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "f868766bb7c80d69bf1ee155974a05eb26cda06616a38f5ed42c67257475a19a"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "f138df084ddf276e7a2b952ac4455708f4c8438983064a980a491555e08b9924"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "41ae92aceb8c84e7126016c4473d1f8f79b75fc344eb47e50635bf658dfdfe52"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "082330ccd3ba17a94f0465a4ebb90ed46a180627b26bbeb112333c4867eb8f6f"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "73634074e79fb2a59529cfab02df655892a40da7261914f0c0281b31b38cf985"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "3b0133d67d15a0fdd85dbbeb2a03d40b8faad9964d98781233587fe9fd36d094"
    decision: same-version
  - root: "event:project-question/opened"
    previous: "2026-11-29-project-question-decisions"
    after: "92312993ee782cbecd237a4f1f81407e454aa14b1c87575a5a8abfc23b3cd199"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "ae7558a0419f940576f06fe4dbe39867ac59cadf2b9762fa1e5f94720cc9436a"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-27-scheduled-shared-resources"
    after: "feeb23a6658765d9685d8b42ca38af2b89dbc1a41bc9b67cc8b1715970693e56"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The reminder uses the existing message text and notice summary. Readers preserve unknown source kinds. The label grants no permission, restores no lease and triggers no replay. Older questions retain their required `question` text. Readers can ignore the optional translated heading without changing answer labels or how an answer is applied.

<a id="verification"></a>
## Verification

The browser profile snapshot replays an interrupted turn and records one reminder. The schema comparison reports attribution-only additions and one optional question field. The question composer retains the original heading when no translation is present.

<a id="dev-note"></a>
## Dev Note

None.
