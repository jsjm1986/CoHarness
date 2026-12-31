# Agent Note: Keep cross-chat replies with the originating task

Status: implemented

English | [中文](2026-12-26-thread-message-reply-ownership.zh.md)

## Problem

Two operators can ask one dispatch chat about different orders. Steering both requests into one turn combines their execution identities. The Gateway then refuses to attribute the answer to either operator. After cancellation the model may also resume the earlier request and send its findings to the newest sender.

## Decision

Keep the [destination inbox](../feature/2026-12-21-thread-messaging.md) and give each task or follow-up a separate turn. The [reply route](../../../../packages/session/thread-messaging/src/tool.ts) selects a receipt by the short address in its header. The signature binds the route, step, [round limit](../feature/2026-12-27-cross-chat-rounds.md) and text. A new instruction closes the earlier route. If a person names one chat in quotes, the Host discards a copied receipt and applies normal discovery and authorization. Without an explicit target it rejects the old receipt. Quotes inside a delivery never trigger discovery. A single wait without a cursor can match the same title across dispatch prefixes against the sole receipt from the current input. It never searches the directory again. A sender gathering several results in one turn may address each result until another instruction arrives.

The [Host](../../../../packages/host/apiproxy/src/prompt-watches.ts) allows a result to interrupt a wait only when the whole turn belongs to its sender. The [directory guard](../../../../plugins/dsh-directory-guard/src/dsh-adapter.ts) allows the chat tool to verify the signature of a single inbound task when the reply omits its address. Only a change explicitly assigned or confirmed by the same owner and signed by the Gateway can edit granted files in the destination workspace. Forwarded work cannot run commands or delegate. Direct instructions retain the operator’s normal tool policy.

The read-only branch and the main chat have separate inboxes. Within a turn the sender binds each consultation result to its first choice of follow-up or execution before requesting approval or delivery. The full receipt identifies a result. A direct task uses the prompt and resolved destination. Skipping the change preview requires a direct assignment to that destination. The sender matches the recipient separately and keeps the original task wording, even if a title repeats a verb. The entire task matters. A request to report back, an unclear update target or a question about a past edit requires a preview even after another action verb. A run request qualifies only when the whole phrase identifies work. A weekday deadline applies to a single run of tests, checks or a build. Compound tasks with a deadline and unresolved names require a preview. A complete file name such as `report.ts` does not ask for a reply. The sender checks the saved decision before using the latest title or workspace to decide whether to ask. A retry in the same mode still requires the original permissions and inbox checks.

After a disconnect, fresh authorization can admit the identical request again only if the latest single attested claim ended at a hook before any step. A recorded step, a human cancellation or subsequent activity prevents replay.

## Alternatives considered

Granting the first sender authority over a combined turn would let another operator act through that account. Accepting any previous signed address would revive interrupted orders. Retrying every interrupted turn could repeat work already performed.

## Consequences

The [live regression](../../../../gateway/tests/fixtures/live-project-thread-messages.mjs) compares the original operator, order number and computed quantity in both histories. These checks cover routing and example calculations. A signature cannot establish the factual correctness of generated text. Waiting for the previous task can delay later requests.
