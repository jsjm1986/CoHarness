---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-16-coharness-plugin-reference

English | [中文](2026-12-16-coharness-plugin-reference.zh.md)

## Summary

A direct user message that cites a plugin can have one following context message with the plugin-reference source.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-16-coharness-plugin-reference
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-16-coharness-message-sources"
    after: "f1bd8853ebc4168cbbed75b9c6b277ef5a8b98c54ea6edc12f38783b2c2b7d31"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-12-16-coharness-message-sources"
    after: "0dbfbbdc3a07d8f74c4223d8869a429d415fe311296bf5564ae10c0b69e2a951"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-12-16-coharness-message-sources"
    after: "f890e5ecd351b64e19bfc70c26e5af7daaad0d69c9f452534923351c5b3e042e"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-16-coharness-message-sources"
    after: "2ec003289c6fcaa17ceb9b8a23902acbe16b34b561cf5e3957932c90820f0bff"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-12-16-coharness-message-sources"
    after: "7f91cf39daf6febfea07b258737030503001ea82dc9f837e160393e66093a343"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-12-16-coharness-message-sources"
    after: "1a4fe48b1b5f35e19f788a5925019b3dd19332526b385ac33675494a2daae047"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-16-coharness-message-sources"
    after: "1ef0509556bc69469a70d62398a8f987e8465bf9b4099ba7f93833d1dd0cc8eb"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-16-coharness-message-sources"
    after: "801b8e595bef364e1feadb6e31d8834f83ae10a430554ef67d5cb10e88cfe06f"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The source adds a variant to the open MessageSourceMap. The original user text, message roles and text blocks retain their encoding. Readers can use role and content without interpreting the package labels. The additional context is logged before the model request. Restoring a saved turn does not repeat the lookup. The JSONL envelope and the SQLite schema stay unchanged.

<a id="verification"></a>
## Verification

The plugin-reference headless scenario replays an absent package with its original mention and the appended context. The plugin manager tests cover failed inventory reads, cancellation and repeated mentions.

<a id="dev-note"></a>
## Dev Note

None.
