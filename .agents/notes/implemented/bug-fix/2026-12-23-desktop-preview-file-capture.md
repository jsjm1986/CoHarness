# Agent Note: Operator preview follows screenshots the driver writes to files

Status: implemented

English | [中文](2026-12-23-desktop-preview-file-capture.zh.md)

## Problem

The operator preview taps the window screenshots an Agent already requested: `ObservedWindows` republishes the inline image block of each `get_window_state` result, because reusing the Agent's own capture never races the coordinate bookkeeping the Agent grounded on that same snapshot. Cua Driver offers a second capture mode, `screenshot_out_file`, which writes the screenshot to a local file instead of returning it inline — and a controlled probe against the installed driver confirmed that the file output suppresses the inline image entirely. Models adopt the file mode for legitimate reasons: vision Agents crop and zoom captures programmatically, and the file path avoids paying image tokens for frames meant only for pixel comparison. When the Agent captures exclusively to files, every result carries no inline image, the observer finds nothing, and the operator window shows its empty placeholder forever while the Agent is actively inspecting the desktop — exactly the moments the preview exists for. Live verification reproduced this end to end: a vision-model session issued fourteen consecutive file-mode captures while the floating window never showed a frame.

## Decision

When a `get_window_state` result carries no inline image but its structured content reports a valid `screenshot_file_path`, `ObservedWindows` in [the provider's preview](../../../../packages/experimental/computer-use-cua-driver-mcp/src/preview.ts) reads that file back for the frame instead of giving up. The file holds the same snapshot the Agent grounded its coordinates on, so the founding constraint of the [application, queue and operator-preview note](../feature/2026-12-22-desktop-application-queue-and-operator-preview.md) is preserved: no preview path ever captures the screen. The read is lazy like the existing encode, so it happens only while an operator actually watches; a driver that never reports the field behaves exactly as before, and a read or decode failure degrades to no frame with the same warning as an undecodable inline picture.

The path crosses a wire boundary, so the read hardens it the way the shared host requires: the descriptor opens with `O_NOFOLLOW | O_NONBLOCK`, rejects anything but a regular file, caps the content at the deployment's `previewMaxFileBytes`, and honors the operation signal the preview contract threads through, so a hostile or pathological path cannot wedge operator polling or host teardown. Because the read is lazy, the file could be rewritten between observation and first poll; the observer therefore records the file's identity, size, and nanosecond modification time synchronously when the driver result arrives, and the read degrades to no frame when any of them differs rather than republishing pixels the Agent never saw under the old frame's identity. File times are compared only with each other: the host's high-resolution clock can lag file timestamps on Windows and after system sleep, which would discard valid captures.

## Alternatives considered

**Strip `screenshot_out_file` at the harness and write the file from the inline image.** This restores inline images for the model too, but subverts the driver's deliberate token-saving mode: every capture would cost image tokens on vision models even when the Agent explicitly opted out, and the runtime would gain a writer surface at agent-chosen paths that today belongs to the driver alone.

**Fix the driver upstream to return both outputs.** The suppression may be intentional driver design — the file mode exists to keep image bytes out of the token economy — and the harness cannot gate the operator experience on an upstream release either way. Nothing in this note precludes the driver later returning both; the inline path remains preferred when present.

**A dedicated preview capture pipeline.** Already rejected by the [operator-preview note](../feature/2026-12-22-desktop-application-queue-and-operator-preview.md): independent captures pay one screenshot per frame per viewer and write the driver's most-recent-screenshot state that click coordinates depend on.

## Consequences

The operator picture no longer depends on which capture mode the model chooses, so the preview survives exactly the sophisticated capture workflows — crop-zoom pixel verification, token-conscious file output — that used to blind it. The tap is best-effort in one new way: an Agent that rewrites, replaces, or deletes its capture file before the first operator poll costs that frame — never a mislabeled one — and the next capture republishes. The fixture driver now emulates the installed driver's file mode — canonical reported path included — and the preview suite pins the behavior with red/green-verified cases that also assert no additional driver capture takes place, plus negative coverage for removed, replaced, oversized, overwritten, and aborted reads.

## Related decisions

The [application, queue and operator-preview note](../feature/2026-12-22-desktop-application-queue-and-operator-preview.md) continues to own the preview channel, its privacy scoping, and the no-separate-capture constraint; this note extends only which driver outputs count as an observation worth republishing.
