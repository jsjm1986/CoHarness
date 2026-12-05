# Agent Note: Native scroll anchoring disabled on conversation scrollers

Status: implemented

English | [中文](2026-12-01-native-scroll-anchoring-disabled.zh.md)

## Problem

The Chat view restores the reader's position semantically across tab switches and width reflow: stable row identity plus exact pixel offset, kept true through late geometry changes by a ResizeObserver correction loop. CI kept failing `chat-scroll-contract`'s restore assertion with the anchor row exactly twenty-one pixels off — one user-bubble line height (`14px × 1.5`) — never converging within the ten-second poll. The mechanism chain, established by instrumentation: a Chat remount renders offscreen rows as `content-visibility` placeholders that materialize at real heights in later frames; Chromium's native scroll anchoring compensates those mutations with its own `scrollTop` adjustments, which — verified empirically with a Playwright probe — **do fire scroll events**; the adjustment does not land on the shrink-clamp floor exemption, so the view's input attribution misreads it as reader input and clears the restored-anchor state, permanently disarming the correction it interrupted. The failure is intermittent because it depends on frame ordering: which element the browser anchors, when placeholder rows materialize, and whether the mutation lands inside the suppression window of the explicit restore write.

A naive fix — disabling native anchoring — was tried first and produced a deterministic 405-pixel regression in the streaming-and-history concurrency test, proving the browser mechanism is simultaneously load-bearing: the explicit prepend correction is one-shot at the landing instant, while `content-visibility` rows keep materializing afterwards, a continuous drift that nothing else absorbed. Scroll anchoring is thus both the interferer (in the restore path) and the compensator (for continuous drift), which is why no toggle of it alone can be correct.

## Decision

`overflow-anchor: none` is set on both scrollers the Chat view may restore against — the resident conversation scroll body in `ConversationRoot` and the view-local `.scroll` fallback — and the semantic correction is extended to own the continuous case the browser mechanism used to absorb: after the one-shot prepend correction lands, the row is handed over as a restored anchor, so the ResizeObserver correction keeps it pinned through subsequent materialization drift until real reader input clears it. With the browser's un-ledgered writes eliminated, the input-attribution ledger becomes trustworthy by construction — every remaining un-ledgered movement is either a shrink clamp (already exempted by the floor-min landing) or genuine reader input. The product contract is unchanged; this closes the gap between the contract and its implementation.

## Alternatives considered

- **Tolerate un-ledgered movement during a settling window** — the ledger cannot reliably distinguish native anchoring from real reader input; any heuristic reintroduces the misclassification it tries to forgive.
- **Windowed inline disabling** — re-enabling anchoring after the restore settles re-exposes the correction to the same misclassification on the next mutation; the materialization window is open-ended.
- **Test-side mitigation** (remeasure per width, or wait for geometry to settle) — weakens a contract the product genuinely claims; rejected on principle.

## Consequences

Verification is end-to-end empirical: with the browser mechanism disabled and no continuous correction, the concurrency test fails deterministically at exactly 405 pixels; with the correction extended, the same test passes and the full `chat-scroll-contract` suite passes six of six. The restore-path flake itself is CI-timing-dependent and cannot be reproduced on demand locally; the merge evidence is the mechanism chain plus the absence of regressions, with CI recurrence as the long-tail disproof. Other scrollers in the application keep the browser default — none of them restore semantic row positions.
