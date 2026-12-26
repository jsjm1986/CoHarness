# Agent Note: Deliver cross-chat messages through the destination inbox

Status: implemented

English | [中文](2026-12-21-thread-messaging.zh.md)

## Problem

A user needs two existing root Agents to complete one task together. A question, clarification or result can arrive while the other chat is busy, idle or closed. A forwarded message must not grant access to unrelated conversations.

## Decision

[Codex thread tools](https://github.com/openai/codex/blob/c97bbfb31ff9580524d3d2f6441fe7e51f94825f/codex-rs/tui/src/dynamic_tools.rs#L728-L778) resume an existing thread and submit a delegated prompt with a source. The [Host plugin](../../../../packages/session/thread-messaging/README.md) extends `send_message` through `subagent/chat-route`. A root Agent uses local session reference lookup or the Gateway workbench directory on the first send. Only [account permissions](../../../../packages/client/ui-thread-messaging/README.md) are browser operations. Same-tree control retains its own authorization.

Each response follows the [selected signed delivery](../bug-fix/2026-12-26-thread-message-reply-ownership.md). The receiver can answer a question and the initiator can request more work without repeating discovery. The inbox admits one response per step and wakes the other Agent. Each task queues separately. A result can wake its waiting sender. The Agent decides when the work is done. A configurable round limit bounds automatic exchanges. The Gateway checks the execution actor and both endpoints again after cold starts.

Delivery checks the two endpoints again after lookup. A known nonblank cold checkpoint avoids loading unrelated summaries. With 300 unrelated stored conversations the three exchanges used one title lookup and no full Session lists, down from seven. Each settings write changes one flag, so an older browser cannot restore another permission while saving an unrelated change.

The [Codex wait tool](https://github.com/openai/codex/blob/c97bbfb31ff9580524d3d2f6441fe7e51f94825f/codex-rs/tui/src/dynamic_tools.rs#L827-L1139) supports snapshots and a first wake across several targets. Here a wait follows the original admitted task so an earlier queued turn cannot satisfy it. It watches only the recipient’s progress and the caller’s steering inbox. The first actionable result cancels other watches. The Agent can gather the remaining tasks without relaunching the targets. A sender and the Gateway reject dependency cycles. Explicit replies carry findings separately from wait status.

Local authorization reuses the Workspace membership index and canonical directory check. Each wait tests only its two endpoints so a group need not rebuild the Workspace member list for each target. Concurrent waits share one steering listener keyed by Session. Progress follows the participant receipt from insertion and becomes readable after confirmation. This preserves cancellation during a flush and keeps a retry of an old receipt from displacing live work.

## Alternatives considered

**Subscribe to every conversation.** Idle readers would pay for ongoing subscriptions. A returning message wakes the initiator even after its turn has ended.

**Copy events directly into another log.** This bypasses prompt authorization, queue ordering and durable receipt recovery. It also fails to start an idle Agent.

## Consequences

The [assembled scenario](../../../../apps/web/tests/thread-messaging.e2e.ts) uses one user prompt, three exchanges and one directory search. It also checks cold startup, steering and queueing. The receiving Agent must explicitly return its findings through the tool. A new instruction closes earlier reply routes. Revocation blocks further delivery and leaves prior admissions in the inbox. Each accepted prompt can consume model tokens.
