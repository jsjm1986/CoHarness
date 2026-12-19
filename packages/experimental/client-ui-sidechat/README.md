---
description: "Branch from the last completed turn into a separate conversation in the right sidebar."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-client-ui-sidechat

English | [中文](README.zh.md)

## Summary

Add [the optional patch](cordis.patch.yml) to the Web profile. Use `/side`, the header menu or Ctrl/Cmd+Alt+S in an eligible conversation. Linux browsers leave the shortcut unbound. The header menu lets you rename, copy the ID, and archive an idle side conversation with confirmation and undo.

The side conversation input uses the shared half-pixel neutral border.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
  - [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The Host checks permission through `session.fork`, releases inherited pending work and records a child-specific ignorable marker. The Session panel shows active work, requests for attention, completion and failures. Both conversations retain their own drafts and share the same workspace files. Use **Quote in main conversation** on an assistant reply to append just its visible text to the source draft. Sending still requires a separate action. The read-only default is model guidance. Tool permissions still come from the Host. The quote action disappears when the selected parent or the side conversation becomes read-only, or when their project or runtime no longer matches. The action checks access again before inserting text.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

Removing the patch disables creation and the extra views. The v7 header stays unchanged. Ordinary descendants retain their history without inheriting the side policy.

-----

<a id="model-experience"></a>
## Model Experience

### Side conversation policy system prompt

#### What the model sees

[`src/policy.ts`](src/policy.ts) registers `sidechat:policy`, which returns guidance only while the `sideConversation` projection identifies this child. On a side conversation's first turn, `dsh-system-prompt` admits the section once as a `system/message` delta (rendered as `<system-reminder>` on routes without mid-conversation system messages); when an ordinary main conversation branches from history where `sidechat:policy` was admitted, `dsh-system-prompt` emits the plain-language withdrawal notice below (and suppresses the generic replacement prefix if a new side conversation later branches from that main conversation), while unloading the plugin emits the retirement notice lifting the read-only default (`todo/write`, `goal/change`, and `plugin:client-ui-sidechat/forked` stay outside model requests, and an inactive `plan/mode` is read only by `plan-mode`'s status section when the source was in plan mode).

##### Active `sidechat:policy` section

```markdown
This is a side conversation forked from the main conversation at the point above.
Messages and tool calls here do not appear in the main conversation, though workspace edits affect the shared files.
Answer the user's side question directly using read-only inspection by default; do not modify files or run mutating commands unless the user explicitly asks.
```

##### Withdrawal notice on a non-side branch

```markdown
The earlier side-conversation read-only default no longer applies; handle requests under this session's normal permissions and instructions.
```

##### Retirement notice on plugin unload

```markdown
The earlier side-conversation read-only default no longer applies; handle requests under this session's normal permissions and instructions.
```

#### Token effect

Zero tokens in ordinary conversations and before a side conversation runs its first turn; once admitted, the delta stays in the side conversation's history and each transition out of side conversation or plugin unload adds one short withdrawal or retirement notice.

#### KV Cache effect

Append-only; `sidechat:policy` admission, withdrawal on an ordinary branch, and retirement append system deltas after the inherited reusable request prefix without rewriting earlier instructions (leaving an active inherited plan mode also appends `plan-mode`'s status update at that turn).

## Known Limitations and Deferred Work

- **Branch point** — Only completed turns are eligible. Finish the first turn before branching. A side conversation or subagent cannot create a nested side conversation.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
