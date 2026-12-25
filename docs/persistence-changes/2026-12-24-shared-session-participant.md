---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-24-shared-session-participant

English | [中文](2026-12-24-shared-session-participant.zh.md)

## Summary

Records the optional `share` grant that a message source carries when its sender reached the conversation through a time-bounded session share.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-24-shared-session-participant
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "24cb2113f707da166f4f7e88721519cda7df1adb961e5d27fb277579e5ed84a0"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "64373d5d4b6e78a629e26514f479e75390033898fa96a8facccae34e013e580d"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "f627d479dde2be5fd843d350a8dd3d9c1ab6045c0d101c575261e06a2ef64517"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "9a2ac53dcff175b5378450eae996e6a5af9c9d0e0f95058cebbb08e5af4bada2"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "befa11a74bf193bac87fa7f3cb095eb1e5fb0e4ce9dd5fc5b1c9c2c7e5780d1a"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "69d79c2c70d1a5715a74e4ce7cf8355986149591cdd9575dae7a0247ea416f20"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "ace04c9929cd26a942bb1f5bf27588adb762cc3777c2b4dc781b83cb97eb5661"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-17-coharness-optional-message-sources"
    after: "6fd3b8d8bf5553e832adb3ed28e7b2f26898134d3b39c7012efa97285708b10c"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The grant is attribution data: share id, session id, mode, expiry, audience, and the sharing person's name and id. Authorization always uses the verified claims of the live request, so replaying a stored grant opens nothing, and a stored expiry is never evaluated. Older readers of this format take the sender's name, role, and scope from the existing participant fields and ignore the additional property. Newer readers treat its absence, which every earlier record has, as a sender who did not use a share. The model-visible attribution line lists its fields explicitly and does not include the grant. Session headers and the event envelope stay unchanged.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/context/collaboration packages/context/collaboration-gateway packages/context/collaboration-context packages/host/apiproxy/tests/api-proxy-session-share.spec.ts: 58 tests passed. They cover share authority, read-only and interactive limits, and attribution rendering. No test replays a stored log that contains a grant.

<a id="dev-note"></a>
## Dev Note

None.
