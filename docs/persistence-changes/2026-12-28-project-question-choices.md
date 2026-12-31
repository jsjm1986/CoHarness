---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-28-project-question-choices

English | [中文](2026-12-28-project-question-choices.zh.md)

## Summary

A project question can record the catalog choices offered with its original options. Each entry keeps the original label, the authorized name and identifier, the scope, and a translated description. Immediate questions can show a translated description beside a literal label.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-28-project-question-choices
baseline: false
changes:
  - root: "event:project-question/opened"
    previous: "2026-12-28-browser-return-and-question-display"
    after: "2e7e762f9be362a4dccd6703de3158b8a30f287d07b520a680d04d84b5cb7a7f"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Both additions are optional. Older questions use their existing labels and descriptions and do not acquire a catalog selection retroactively. A reader that ignores the display data still sees the complete original question and answer. The Gateway checks the original tool arguments and answer version. The choice carries no permission. Before acting on an adopted choice, the provider checks the saved identifier, name, scope and current access again.

<a id="verification"></a>
## Verification

The project projection tests accept an exact single selection and reject free text, a different question and a different label. The browser provider tests reject a replacement with the same name. The client test displays the catalog name and submits the original recorded label.

<a id="dev-note"></a>
## Dev Note

None.
