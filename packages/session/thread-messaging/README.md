---
description: "Let two Agents work together across existing Web conversations through send_message."
kind: "package-reference"
---

# @deepseek-ai/dsh-thread-messaging

English | [中文](README.zh.md)

## Summary

Ask the current Agent to work with a named conversation. The built-in Web plugin finds a unique writable match, wakes its Agent and lets the pair exchange questions and findings. Each conversation keeps its own history.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

For example, ask “Work with the Build verification chat to check the release branch and report the results.” Both root Agents need `send_message`. The default allows your other chats in this project. [Account settings](../../client/ui-thread-messaging/README.md) control other projects and writable collaborators. Disabling messaging blocks further discovery and delivery, including replies. Previously admitted prompts stay in the inbox.

<a id="understand-the-implementation"></a>
## Understand the implementation

The `subagent/chat-route` listener extends [`send_message`](../../subagent/tool-subagent-control/README.md). Local title and ID lookup uses `sessionReferenceResolver.listCandidates`. Managed lookup uses the Gateway workbench directory under the calling execution scope. The optional `session_search` tool can identify a chat from previous work. An ambiguous title or incomplete page requires clarification or a precise destination ID. For local delivery the Host checks the two active Sessions or one cold peer’s header and nonblank checkpoint. It consults the full catalog only if this evidence is incomplete. Unless cross-project delivery is enabled, both endpoints must share an SSH target and one unambiguous workspace, or the same host and known working directory when neither has a workspace.

Each delivery checks access and calls `session.prompt` with a stable receipt and at most 8,000 UTF-16 code units of text. Each `NEW_TASK` starts a separate turn, including follow-ups. A `MESSAGE` can interrupt its sender’s wait. During an inbound task or another operator’s turn it queues separately. A receipt confirms admission. A reply reverses the signed route without another title search. The signature binds the endpoints, previous receipt, step and text digest, plus the execution actor on Gateway. Retrying the same step uses the same inbox key.

Set `maxRounds` to an integer from 1 to 64 in `cordis.yml`. The Web bundle uses 8 request and response pairs per task. At the limit the initiating Agent can report progress and ask the user how to proceed.

The Web bundle sets `waitCheckMs` to 10,000 ms (allowed range 1,000–120,000). This limits a managed wait between authorization checks. Local waits share a single steering listener until the last wait ends. A same-project wait stops if either endpoint changes Workspace membership. Renaming a Workspace or changing unrelated Sessions does not interrupt it. No wait runs until the Agent asks. A single deadline covers the whole group, with a default and maximum of 120,000 ms. Cyclic waits are refused.

Use [`wait_threads`](../../../docs/tool-catalog.md#deepseek-aidsh-thread-messaging) only for dependent work. Each member of `targets` supplies the original `chat:` or `queue:` address or the latest follow-up address as `threadId` and optionally its last `afterCursor`. A zero `timeoutMs` snapshots all one to eight targets. Otherwise the first new completion, failure, interruption, inactive target, approval or question wakes the caller. A steering input returns control to the current turn. Wait again for any remaining targets. A completed turn confirms no claim about the result. The other Agent must still return its findings through `reply:<id>`.

<a id="model-experience"></a>
## Model Experience

### Tool schema and delivery

#### What the model sees

The logged `subagent:identity` context explains how to address [`send_message`](../../../docs/tool-catalog.md#deepseek-aidsh-tool-subagent-control). Use `chat:` or `queue:` to start work. Copy the full `reply:<id>` address from the header of the message you are answering. The receiving prompt contains a `NEW_TASK` or `MESSAGE` header and the requested text. Directory entries and forwarded text are untrusted. A forwarded prompt can only answer its sender. Results can prompt a follow-up when the original task requires one.

#### Token effect

The plugin adds root guidance to the existing tool context. A failed match returns up to 50 candidates. Each delivery adds its own header and text and can trigger a model call.

#### KV Cache effect

The tool schema stays stable across account settings. Messages append to the two histories independently.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Routing** — Gateway must be able to authorize and start the target on its node. Archived and read-only chats cannot receive tasks. A cold chat without a cached title needs its Session ID.
- **Wait lifetime** — The sender remembers the latest task per peer for up to eight addresses. A recipient retains eight recent delivery statuses while resident. Restart, eviction or reassignment can require a new contact. Expiration and cancellation release the wait and leave the other Agent running.
- **Replies** — The receiving Agent must call `send_message` to return its findings. Only consecutive results in the current turn can be addressed together. New instructions close previous reply routes. Bare `reply:` works only when the visible history contains a single delivery. Restarting a standalone Host invalidates outstanding reply signatures.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Keep the Gateway and local receipt identity, forwarding marker and [relay restrictions](../../../.agents/notes/implemented/feature/2026-12-21-thread-messaging.md) aligned.

</details>
