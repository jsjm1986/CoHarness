# Agent Note: Desktop applications queue automatically and the operator watches observed window frames

Status: implemented

English | [中文](2026-12-22-desktop-application-queue-and-operator-preview.zh.md)

## Problem

A Gateway-deployed browser user could not see what computer use was doing. The upstream floating window rides Electron's GPU shared textures, so nothing of it reaches a Web deployment, and the desktop lease, the queue, and the operator's picture had no design for that environment. The confirmation gesture did not match how people think about a shared machine either: clicking it neither requested nor reserved the desktop, yet an Agent's first operation then queued silently for up to ten minutes while the user stared at an apparently stuck conversation. Two structural defects made a naive preview worse. A preview that rides the desktop workflow shares the conversation's lease, so closing the picture cancelled the Agent's queued operations and could leave the desktop unrecoverable until administrator cleanup. And because Cua Driver converts click coordinates against its most recent screenshot, an independent preview capture risked silently shifting every subsequent click.

## Decision

**The application is consent, not a lease.** Confirming desktop use records the participant's application for the exact root conversation; it neither acquires nor reserves the desktop. Several conversations can hold applications at once. The lease is acquired automatically when the Agent first operates the desktop, and competing conversations join the coordinator's FIFO queue as before. A lease is still released when the conversation quiesces, and the queue promotes the next request.

**Queueing is visible.** The desktop policy publishes `DesktopActivity` — `applying`, `waiting` with its position, `held` — through the forwarded `computer-use/activity` event named by root Session. The confirmation action is labelled as a desktop application and reports whether the desktop is free, in use, or how many conversations wait ahead. A floating window follows the conversation that owns the activity: it offers the application while the Agent waits for one, shows the queue position with a cancel gesture while waiting, shows the live window picture while held, and collapses to its title on demand. Narrow viewports dock the same content above the composer instead of floating it. The event declares a session resource reader, so access control decides readership exactly as for other session-scoped forwards.

**Disuse releases everything.** Both the lease and the participants' applications expire after `HGW_DESKTOP_IDLE_TTL_MS` without a desktop operation — thirty minutes by default — so a forgotten application cannot block the machine and a holder who walks away yields to the queue. An expired application re-arms the application flow: the next operation waits for a participant to apply again instead of failing the turn. The idle wait is active posture, not elapsed time since the grant: heartbeat activity postpones expiry only while operations actually run.

**The picture repeats what the Agent already saw.** The Cua Driver MCP provider validates the window observations its own driver results carry, keeps the latest frame per root conversation in memory, and serves it to the preview channel. No preview path captures the screen: a controlled experiment established that Cua Driver screenshots are session-owned, so another connection's capture does not invalidate the operating session's coordinate snapshots — but reusing the Agent's own frames removes the question entirely, costs no extra capture, and cannot race the Agent's zoom bookkeeping. Frames are re-encoded to WebP within a bounded edge by `dsh-computer-use/frame` before they cross to the browser.

**Viewing is personal and audited at workflow granularity.** Only the account that started the task receives frames, even when other participants also applied; other members see that the desktop is in use without a picture. Withdrawal of the application, loss of eligibility, or the end of the lease disconnects the viewer immediately. `view-start` and `view-end` are recorded once per workflow per viewer with a frame count, never per frame. Availability is a per-node switch: the driver's `preview` option defaults off, and the Gateway exposes it through `HGW_DESKTOP_PREVIEW`.

## Alternatives considered

**Reserve the desktop at the confirmation click.** Rejected: an application that never leads to an operation would hold the machine against everyone else, which is precisely the contention the queue exists to absorb. Keeping the lease acquisition at the first operation preserves the existing coordinator semantics and makes the gesture honest about what it is — consent plus queueing, not possession.

**A dedicated preview capture pipeline.** Rejected: independent captures pay one screenshot per frame per viewer, and every capture is another writer to the driver's most-recent-screenshot state that click coordinates depend on. The experiment showed read-only observation does not corrupt the operating session, but observed frames are strictly cheaper and safer than even a proven-harmless parallel capture.

**Port the upstream `app-cast` window.** Rejected: it is Electron-only because it samples shared GPU textures; no part of its transport exists in a browser deployment. Its interaction patterns — drag handle, corner cycling, collapse — informed the Web window, but the frame source and transport are designed here.

**A separate viewing consent.** Rejected: the person who applies for the desktop is told in the same dialog that the window picture will be shown in this conversation, so a second gesture would only repeat the same decision. Viewing stays narrower than operating: other participants never receive frames, and nothing is persisted.

**Reuse the remote-desktop VNC stream.** Rejected: VNC shows the whole display under a separate administrator-granted authorization that bypasses the desktop lease, so it can neither answer what the Agent is looking at nor respect the conversation boundary. It remains the operator-takeover surface, not the preview.

## Consequences

The confirmation click no longer maps to any lease machinery, and the model-visible failure for a missing application tells the Agent to ask the user to apply rather than failing the turn; a withdrawn application declines ungranted requests without stopping the conversation, while withdrawal after the grant follows ordinary revocation. `sharp` enters the dependency tree for frame re-encoding, pinned behind the `dsh-computer-use/frame` export so consumers that never preview never load it. Because frames repeat driver observations, the picture advances only when the Agent inspects a window — an idle desktop shows the last observed window with its capture time rather than a live video, which the copy states. Events and previews name root Sessions, so a subagent pane follows its root's desktop rather than exposing an independent one. The coordinator's stopping lease recovery is unchanged: uncertain cancellation still requires drainage confirmation or administrator recovery.

## Testing

The coordinate-safety experiment ran a real Cua Driver session: parallel `get_window_state`, `get_desktop_state`, and `list_windows` captures from a second connection left the operating session's click mapping intact, and thumbnail captures measured cheap enough for preview use. Unit suites cover the coordinator sweep expiry, the runtime policy's application wait, queue announcements, decline paths, viewer auditing, and lease release; the driver provider tests run a real stdio fixture process and assert that preview reads never trigger additional driver captures; client suites render the window through its applying, waiting, held, and collapsed states including drag, resize, keyboard, and narrow-viewport docking. Gateway PostgreSQL tests verify the idle-release sweep and audit rows on the real schema.
