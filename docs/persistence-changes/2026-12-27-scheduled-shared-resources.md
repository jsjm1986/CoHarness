---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-27-scheduled-shared-resources

English | [中文](2026-12-27-scheduled-shared-resources.zh.md)

## Summary

Scheduled inbox messages can carry the names requested for one delivery. The shared-resources source identifies ordinary notices about waiting and handoff.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-27-scheduled-shared-resources
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-24-shared-session-participant"
    after: "7992eac52b86e6c9fecac38c0aafa16855dd91e8e3c847e0b80516636cc16a35"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-12-24-image-generation-request"
    after: "b690029313c6adbdaa70728b7d6ac27fbac95930e82bb1b80d3b073dd16d3e9c"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-12-24-image-generation-request"
    after: "079efb44783806d0850b7e22332a10f17b3870fb751f3d7b6471a6a4e913b0d9"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-24-shared-session-participant"
    after: "cfe5b423d1932e0ffd7ff74d9753076541947e647c3eaffd940bcb6e82f16ea9"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-12-24-image-generation-request"
    after: "469f2b374786d4d5ddc251e78c3a960ac5834e9847318ca8686999edb1185fae"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-12-24-image-generation-request"
    after: "2887db28dbbf230a8b4136151a75cd0cb9237c2f10bb3ea82a0950b8803262c0"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-24-shared-session-participant"
    after: "9cd5669e22b3e12de6bafe20c5f333a551dfb9a04751c4889528194da6c43ec2"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-24-shared-session-participant"
    after: "4924668007952b747fff27fb0fe77cd850dbbe9261e0cc318e6a649ee2aaf9dd"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

An older schedule message omits sharedResources and proceeds without a reservation. The optional list preserves the names across inbox recovery and task edits. The notice text remains in the existing message blocks. Replaying a notice grants no resources or permissions. Older readers can display the text and ignore the producer and list when reconstructing history. They cannot coordinate pending work, so use a Host with coordination support to execute tasks sharing a device.

<a id="verification"></a>
## Verification

The Schedule tests covered legacy input, a recurring batch with overlapping names, edits after delivery and restart with the stored rule. The Web replay checked the logged notices in two conversations and verified that the waiting model made no request before handoff.

<a id="dev-note"></a>
## Dev Note

None.
