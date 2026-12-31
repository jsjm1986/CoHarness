# Agent Note: Require a human decision to extend a cross-chat task

Status: implemented

English | [中文](2026-12-27-cross-chat-rounds.zh.md)

## Problem

A request and its answer can trigger another pair of model calls even when the answer already settles the task. Counting each new tool call as a new task would let an Agent restart the same work under a different title or queue address. A phone waiting for another scheduled conversation to finish should need neither a model call nor a human decision.

## Decision

[Thread messaging](../../../../packages/session/thread-messaging/README.md) counts a request and its reply together. The sender’s receipt and the incoming header show the same remaining count. The Web default allows three rounds and encourages a complete answer on the first. [Device queues and handoffs](2026-12-27-scheduled-shared-resources.md) use separate Host events.

For each direct user instruction the [inbox](2026-12-21-thread-messaging.md) key includes the resolved destination, independent of the address spelling or tool invocation. A forwarded message permits only the [current signed reply](../bug-fix/2026-12-26-thread-message-reply-ownership.md). The Host and Gateway include the limit in the signature so a continuation carries the same policy across turns.

A task accepts one answer at `reply:<id>`. A result directs the Agent to finish unless a necessary fact is missing. A follow-up uses `reply:ask:<id>`. With one current result and rounds remaining, the original bare title maps to this address only if the task receipt identifies the same peer. An extension always requires the explicit address. The Host rejects ordinary replies to results before asking for approval, including after an unlimited grant. Both actions use the same signed endpoints even if a different chat takes the old title.

Only a follow-up to the final result asks the human to approve unlimited rounds. The Host reserves that question before waiting, checks that the original prompt remains current and sends approval through the private delivery route. The next signed receipt carries unlimited status for this task. Denial, cancellation and repeated attempts cannot start another question for that result in the current turn.

A person can change language while a decision is open. Matching translated button text could then invalidate a selection. The Host supplies localized display text separately from the answer labels. The Web client translates the card and the recorded round counts without rewriting titles, messages, signed routing data or prior receipts.

A computer can contain multiple projects. Preferences therefore follow the account and stable Runtime identity. Project managers can restrict every member without enrolling anyone. Both endpoints limit a task, including after cold start. A stored review digest blocks another question for the same final result after a restart. Contacting an unnamed chat in another workspace requires separate confirmation of the proposed message. It does not open a permanent route or spend a round.

Workspace membership, Runtime ownership and chat authorship answer different questions. A person’s chats within a space use workspace membership. Crossing spaces requires that person’s own chats and posting rights at both ends. Two people can collaborate only through an opted-in shared project chat in the same project Runtime. No combination of switches connects different people’s personal spaces. The Read only preset limits agent actions. Project membership determines posting rights.

The sender can finish its turn before the other Agent replies. The browser therefore uses the receiving turn to mark both visible chats, matching the Runtime and Session together. It gets titles from the existing directory and never polls for a hidden partner. Link sharing remains independent. A queued task, a proposed invitation and a device handoff alone never mark a pair as active.

## Alternatives considered

**Filter acknowledgements by keyword.** A message can combine thanks with a necessary question in any language. The Agent decides what information is missing. The Host checks the action and its signed destination.

**Ask on every third reply.** Most completed tasks would interrupt the user for a decision they never need to make.

**Remember an unlimited allowance for the two chats.** A later task between the same people would inherit a decision made for unrelated work.

## Consequences

The [Web scenario](../../../../apps/web/tests/thread-messaging.e2e.ts) covers both decisions and a fifth round without a second prompt. Further approved calls can consume tokens until the Agents stop or access is revoked. Each send still checks account permissions. Hosts without a human question service stop at the limit. Upgrade the Host and Gateway together because earlier unsigned limits cannot authorize replies.

On local Node 25.8.1, three runs per version dispatched five Cordis events per turn for 40,000 turns after warming up for 5,000 turns. Adding the per-turn decision check changed median dispatch time from 235.4 to 241.1 ms, peak RSS from 108.5 to 112.2 MiB and heap after garbage collection from 13.77 to 13.87 MiB. The measurement covers the Session listener and excludes delivery, model calls and human waiting time.
