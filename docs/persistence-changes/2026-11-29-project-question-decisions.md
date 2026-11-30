---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-29-project-question-decisions

English | [中文](2026-11-29-project-question-decisions.zh.md)

## Summary

Record an originating project business question and the turn that consumes its adopted answer. The attributed user-question reply may name the adopted decision and version. An internal inbox notice wakes its owner.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-11-29-project-question-decisions
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "b5d13efcc034a31a8aebab712ee016b4d20d999bafd90ffd3c48b94427e34eac"
    decision: same-version
  - root: "event:auto-review/request"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "bfc544c9d1cb13de8f51073c2a62f5c5be7e6abb2d85f30a8a64c929a7a41bc6"
    decision: same-version
  - root: "event:browser-use/stagehand-llm-request"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "c3b2c073648b07e31af29d4d878106e24de93519914fd95900194998a08fd129"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "bc59f1ad81ee085e354c5de619dee919f15d555e34be4f7ff98b5871d379a513"
    decision: same-version
  - root: "event:memory/curation-request"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "c19ed7ec9924f41a5300e0b9363e4f2ee2bccc266865719c95a2981523ad5daa"
    decision: same-version
  - root: "event:memory/recall-request"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "239fe96cedad697c9398fa92a0fd3d1201f737672b1d456d8bbce9c4c9c8cbf6"
    decision: same-version
  - root: "event:project-question/continuation"
    previous: null
    after: "6066f6f4cbfb88d31a59acf969e97cda5cf5e7a87f3044446a8d1c0102ae4162"
    decision: same-version
  - root: "event:project-question/opened"
    previous: null
    after: "9cef4a7868ad6fe00063044ff3e2916d7abb751b467eebc4bb011e4b89336dad"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "ff48abc32fcfd6bd14c3b1f58621af3bc684301b6c8ed78f41a25cbf32555895"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-15-agent-teams-v2-and-source-fields"
    after: "4ad26199c81b4e58641cf09d01f867cf464cbb9d9a055ef39a3097fb5991812b"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing records retain their meaning and require no generation migration. The notice is used only after a required project-question/opened declaration. Clients that do not recognize the declaration must refuse that Session under the existing unknown-required-event rule. A current reader accepts old replies that omit projectDecision. Only the project-owned writer may adopt a member's answer.

<a id="verification"></a>
## Verification

The real PostgreSQL and Loader integration in gateway-execution/tests/pg-composition.e2e.ts restores the original Session after an offline answer was withdrawn and replaced. It verifies one tagged reply, two execution inputs, one model request containing the final answer, and one project journal source.

<a id="dev-note"></a>
## Dev Note

None.
