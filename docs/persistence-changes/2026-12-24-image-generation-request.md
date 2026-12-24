---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-24-image-generation-request

English | [中文](2026-12-24-image-generation-request.zh.md)

## Summary

Adds the `image/generation-request` event that records one image request before it is sent.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-24-image-generation-request
baseline: false
changes:
  - root: "event:auto-review/request"
    previous: "2026-12-24-shared-session-participant"
    after: "5798a016b48104aaea52aa5e546a34a8cc1c8f267516dc84e2f899502e85a305"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-12-24-shared-session-participant"
    after: "ba19d0de8b5454063b7970b84d8b36216e04383f5246396be79e89db33fbb866"
    decision: same-version
  - root: "event:image/generation-request"
    previous: null
    after: "547cb90fa6166a0b6e9c603def54154ed9e3443debeba426048fbcb0bca5200d"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-12-24-shared-session-participant"
    after: "095586368ef2a984fa84948b7a8db415f3b9da2251833e5896d8e9766c81bc29"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-12-24-shared-session-participant"
    after: "eb5bce836b092836a159fbe3c145292f8739be98a392cd33074feb25aa31dc24"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The event is new and required-on-read: builds that do not know it refuse a session that contains one, and sessions without it stay readable everywhere. It stores the request format, the endpoints, the request fields, and references to stored images; it contains no key and no image bytes. The fields differ between request formats, so readers must not assume a common structure inside `body`. Session headers and the event envelope stay unchanged.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/image packages/llm/llm-pi-ai/tests/image-operation.spec.ts: the tests record the event through a real session and check that no request contains a key or image bytes.

<a id="dev-note"></a>
## Dev Note

None.
