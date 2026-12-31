# Agent Note: Deliver cross-chat messages through the destination inbox

Status: implemented

English | [中文](2026-12-21-thread-messaging.zh.md)

## Problem

A user needs two existing root Agents to complete one task together. A question, clarification or result can arrive while the other chat is busy, idle or closed. A forwarded message must not grant access to unrelated conversations.

## Decision

[Codex thread tools](https://github.com/openai/codex/blob/c97bbfb31ff9580524d3d2f6441fe7e51f94825f/codex-rs/tui/src/dynamic_tools.rs#L728-L778) resume an existing thread and submit a delegated prompt with a source. The [Host plugin](../../../../packages/session/thread-messaging/README.md) registers `send_thread_message` through `subagent/chat-route`. A root Agent uses local session reference lookup or the Gateway workbench directory on the first send. Only [account permissions](../../../../packages/client/ui-thread-messaging/README.md) are browser operations. Same-tree control retains its own authorization.

A question in an active development inbox can steer the next model step or leave an unrelated turn in the development history. For a consultation the Host forks through the latest closed turn and applies the same reset as a manual side conversation. The branch can only reply to the signed caller. The stable branch key lets follow-ups resume after idle archival and keeps waiting separate from unrelated development work. Execution goes to the ordinary inbox only for an explicit named request or a confirmed task. Moving a consultation to the main chat preserves its budget.

The Host archives a private consultation when it goes idle. Its parent identifies the source of the history. Treating that relationship as a request to archive the whole conversation would remove an active project chat from discovery. The Gateway checks ownership of the branch but excludes it from root archive requests, including on replay of an older snapshot.

A project member may post to another member’s shared chat without authority to use its file tools. The Gateway signs a named or confirmed change only when the verified actor owns both chats before and after startup. The receiving Host verifies the exact delivery independently of the reply signature. Its directory guard intersects writable grants with the destination working directory. Commands and delegation have no single file target to check and stay unavailable.

A chat and an internal member can share a name. Trying the tree first can silently deliver a chat request to that member. `send_thread_message` resolves only authorized root conversations. [`send_message`](../../../../packages/subagent/tool-subagent-control/README.md) resolves only tree members. Neither retries through the other. Agent Team keeps its tree routing and task board. The Lead remains a user-visible root. A user-named title with one exact match on a complete page can omit the prefix. Both forms share the resolved peer’s request key.

Each response follows the [selected signed delivery](../bug-fix/2026-12-26-thread-message-reply-ownership.md). The receiver can answer a question and the initiator can request more work without repeating discovery. The inbox admits one response per step and wakes the other Agent. Each task queues separately. A result can wake its waiting sender. The Agent decides when the work is done. The [round limit and human decision](2026-12-27-cross-chat-rounds.md) govern further exchanges. The Gateway checks the execution actor and both endpoints again after cold starts. The first lookup uses the user’s quoted title directly. A partial title, duplicate or incomplete page opens a blocking choice. Only the exact option authorizes the previewed message. The Host keeps the receipt when waiting so a refined keyword cannot redirect a task. A badge resolves a missing title with the viewer’s current permissions at each new step. It can therefore show a new name after a rename without copying private directory rows into the conversation.

Delivery checks the two endpoints again after lookup. A known nonblank cold checkpoint avoids loading unrelated summaries. With 300 unrelated stored conversations the three exchanges used one title lookup and no full Session lists, down from seven. Each settings write changes one flag, so an older browser cannot restore another permission while saving an unrelated change. Without a user-supplied title or keyword, the Host requests a page of authorized titles and spaces directly. Interleaving results when the page fills keeps a busy space from hiding the others. The current model ranks plausible matches by meaning. This reuses the logged tool result and needs no search index or background Agent. The Host maps recommendations back to the original IDs and intersects them with a fresh directory read. A reordered list, a reused title or a revoked permission cannot redirect a recommendation.

The [Codex wait tool](https://github.com/openai/codex/blob/c97bbfb31ff9580524d3d2f6441fe7e51f94825f/codex-rs/tui/src/dynamic_tools.rs#L827-L1139) supports snapshots and a first wake across several targets. Here a wait follows the original admitted task so an earlier queued turn cannot satisfy it. It watches only the recipient’s progress and the caller’s steering inbox. The first actionable result cancels other watches. The Agent can gather the remaining tasks without relaunching the targets. A sender and the Gateway reject dependency cycles. Explicit replies carry findings separately from wait status.

The Gateway checks Workspace membership for the actor’s own roots within a Runtime when cross-Workspace messaging is off. For another Runtime it checks cross-project messaging at both ends. Local authorization reuses the Workspace membership index and canonical directory check. Each wait tests only its two endpoints so a group need not rebuild the Workspace member list for each target. Concurrent waits share one steering listener keyed by Session. Progress follows the participant receipt from insertion and becomes readable after confirmation. This preserves cancellation during a flush and keeps a retry of an old receipt from displacing live work.

The English read-only label takes more space than the Chinese one. Capping the entire sentence can hide the name that distinguishes two chats. The badge uses the space left between the header controls to place the name and the status, keeping the round with the status as they wrap. The header allows two lines for the name and retains the complete localized description in the accessible label and tap-enabled tooltip. Phones use the existing space above the composer.

The [Web build](../../../../apps/web/vite.config.ts) renders the [illustrated guide](../../../../docs/user/guide/cross-chat.md) and its Chinese counterpart as static assets. The settings link opens the matching local page without disclosing the current chat or depending on a separate documentation deployment. The documentation site projects the same source and screenshots.

## Alternatives considered

**Subscribe to every conversation.** Idle readers would pay for ongoing subscriptions. A returning message wakes the initiator even after its turn has ended.

**Copy events directly into another log.** This bypasses prompt authorization, queue ordering and durable receipt recovery. It also fails to start an idle Agent.

## Consequences

The [assembled scenario](../../../../apps/web/tests/thread-messaging.e2e.ts) uses one user prompt, three exchanges and one directory search. It also checks cold startup, steering and queueing. The receiving Agent must explicitly return its findings through the tool. A new instruction closes earlier reply routes. Revocation blocks further delivery and leaves prior admissions in the inbox. Each accepted prompt can consume model tokens.
