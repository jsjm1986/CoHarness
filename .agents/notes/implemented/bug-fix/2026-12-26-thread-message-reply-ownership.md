# Agent Note: Keep cross-chat replies with the originating task

Status: implemented

English | [中文](2026-12-26-thread-message-reply-ownership.zh.md)

## Problem

Two operators can ask one dispatch chat about different orders. Steering both requests into one turn combines their execution identities. The Gateway then refuses to attribute the answer to either operator. After cancellation the model may also resume the earlier request and send its findings to the newest sender.

## Decision

Keep the [destination inbox](../feature/2026-12-21-thread-messaging.md) and give each task or follow-up a separate turn. The [reply route](../../../../packages/session/thread-messaging/src/tool.ts) selects a receipt by the short address in its header. The complete signature still binds the route, step and text. A new instruction closes the earlier route. A sender gathering several results in one turn may address each result until another instruction arrives.

The [Host](../../../../packages/host/apiproxy/src/prompt-watches.ts) allows a result to interrupt a wait only when the whole turn belongs to its sender. The [directory guard](../../../../plugins/dsh-directory-guard/src/dsh-adapter.ts) limits forwarded work to authorized project reads, replies and result waits. Shell commands could otherwise read unrelated conversation storage. Direct instructions retain the operator’s normal tool policy.

After a disconnect, fresh authorization can admit the identical request again only if the latest single attested claim ended at a hook before any step. A recorded step, a human cancellation or subsequent activity prevents replay.

## Alternatives considered

Granting the first sender authority over a combined turn would let another operator act through that account. Accepting any previous signed address would revive interrupted orders. Retrying every interrupted turn could repeat work already performed.

## Consequences

The [live regression](../../../../gateway/tests/fixtures/live-project-thread-messages.mjs) compares the original operator, order number and computed quantity in both histories. These checks cover routing and example calculations. A signature cannot establish the factual correctness of generated text. Waiting for the previous task can delay later requests.
