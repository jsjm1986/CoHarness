# Agent Note: Independent rescue terminal ownership and prompt receipts

Status: proposed

English | [中文](2027-01-02-independent-rescue-recovery.zh.md)

## Problem

During a management outage, an operator needs to close the emergency shell and learn whether an interrupted submission arrived. A sandbox can deny process table access after an interactive command succeeds. Losing a response can also make a retry start another turn.

## Proposal

Only the rescue overlay selects native macOS descendant queries and durable admission for ordinary prompts carrying a client request ID. Each shell owns its original kernel identity. The helper enumerates only that shell's descendants under the existing deadline. Each retry uses the original intent ID and the existing participant and Session receipt. Recovery reports an interrupted turn and waits for deliberate continuation.

## Alternatives considered

**Allow broader process listing.** That exposes unrelated processes and still requires independent checks before signalling.

**Deduplicate by text.** An operator can legitimately repeat the same instruction. The input digest detects changed content under one ID while a fresh ID denotes another intent.

## Acceptance criteria

A live shell child exits on close, a sibling survives, and observation failure prevents a successful cleanup claim. Concurrent submissions and lost responses produce one start per ID. An unreadable receipt prevents a success response. Restart retains history and invalidates outstanding approval.

## Risks

A descendant can leave the tree before its first observation. Clients must preserve the original ID across retries. A receipt proves acceptance only. Check external effects independently before repeating an interrupted command.
