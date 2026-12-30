# Agent Note: CoHarness measures visible workspace latency during upgrades

Status: implemented

English | [中文](2026-12-17-coharness-upgrade-validation.zh.md)

## Problem

The browser driver polls for the workspace row at increasing intervals. A small delay can move the response to a later poll. Connection recovery also includes a randomized retry delay. Either effect can hide the cost of loading an optional plugin.

## Decision

Closing each Markdown quote used to copy all previous parsing events twice. Long streams of short quotes made the total work quadratic. The pnpm patch for `micromark-util-edit-map@1.0.0` keeps the unchanged prefix in place in both the default and development exports. Retire the patch when the dependency handles repeated quotes within the parsing budget and preserves syntax trees and source offsets.

In long Markdown lists, inserting each item’s start and end separately moves the remaining events twice per item. The [patch for both exports](../../../../patches/mdast-util-from-markdown@2.0.3.patch) of `mdast-util-from-markdown@2.0.3` records boundaries at the original offsets and emits them in order during one pass. Nested items stay inside their own list. Retire the patch when upstream preserves item order, spread and source positions within the existing CPU budget.

The [touch layout check](../../../../apps/web/tests/markdown-wide-table.e2e.ts) uses the space available inside the message. Even three columns can need scrolling on a phone. Compare the overflow with the minimum column widths and padding, then check that the user can reach the last column. A zero-overflow requirement at every width would force narrower cells or hidden content.

The persistence checks compile independent TypeScript inputs for new message sources and for unrelated fields with a similar type. Separate cases keep each comparison within its own test budget and identify which change requires compatibility review.

The window driver tests use isolated Unix sockets and local pipes to exercise cancellation and cleanup. The adapters await the local asynchronous subprocess service and keep recent activity collection disabled. No test channel controls an application.

A preset persona requires an agent scope before registration. The prompt registry also supports intentional section replacement, so a duplicate section cannot enforce this restriction. The package carries this local check as an adaptation.

The [built Web scenario](../../../../apps/web/tests/workspace-latency.perf.ts) records the first visible workspace row in a browser frame and measures the interval from the click to the frame after the last turn appears in the conversation. Driver timings remain available. The socket observer separates the wait for the next connection attempt from subscription and draft recovery. A scrolling sample must move the conversation.

Compare the same script and history on both builds, alternate the order of the builds and use a fresh browser for each observation. Keep the aggregate times alongside their components. A visible row and a rendered turn have different start points.

The [headless replay](../../../../snapshots/session/headless.snapshot.ts) installs optional tools only in the Profile of a scenario that requests them. Recovery inspection resolves the SDK server from the bundle that declares it. The installation can therefore keep its existing dependency set.

Fatal diagnostics supplement the summary with missing stack frames. The summary remains last for consumers that keep a limited stderr tail. The [source launcher](../../../../packages/boot/app-boot/README.md) leaves heap recording under operator control because a process snapshot can contain credentials and Session content.

The [verification tool](../../../../packages/experimental/tool-verify-host/README.md) checks service identity after the last source read. Cordis supplies caller-specific wrappers, so a wrapper comparison can reject the approved connection. Requests still use the original caller’s wrapper. A disconnected client cannot certify cleanup. The disposable Linux host provides an independent observation of process exit, private directory removal and unchanged repository data.

[Session recovery](../../../../packages/experimental/session-auto-resume/README.md) captures the log position before either durable write. A user message arriving during either write invalidates the decision. A missing marker cannot be recreated from an old recovery card.

[Dictation](../../../../packages/experimental/client-ui-voice-input/README.md) binds pending microphone consent to the displayed cloud destination. Replacing the selected credential cancels the request and prevents a late transcript from entering the draft. The [window preview](../../../../packages/experimental/cua-window/README.md) can be checked with a synthetic frame and a private browser context without operating a desktop.

Each [side conversation](../../../../packages/experimental/client-ui-sidechat/README.md) reply subscribes to eligibility for its own parent and child. An access change can hide the quote button without changing the selected Session. Checking the two rows directly avoids sorting all sibling Sessions once per reply. The draft operation repeats the check at click time.

The [Host inspector](../../../../packages/experimental/inspector/README.md) can sample the thread that Vitest uses for precise coverage. When the sampling worker enables a second profiler and disconnects, V8 can retain a single function hit and lose both branch counts. A merge with detailed samples from other suites then drops that function-only sample. A child process runs the real sampler, authenticated report request and shutdown together. In the covered process a worker fixture sends a report through the normal port without attaching another profiler.

A [prepared Session](../../../../packages/core/session/README.md) can receive cached state that passes its schema but fails when a projection builds a view. Publishing that state early lets a retry reuse it at the same sequence, even with the complete log available. The [projection registry](../../../../packages/session/session-projection/README.md) now checks every requested view before publishing any candidate. An intervening live read keeps its progress. The cache and log formats stay unchanged.

Cordis skips callbacks removed between dispatch and delivery. A test of a plugin’s own late-event handling must capture the registered callback before withdrawal. The [slot inspector](../../../../packages/experimental/client-ui-slot-inspector/README.md) also cancels a queued microtask on disposal. The [workbench](../../../../packages/client/ui-workbench/README.md) releases each read-only editor when its DOM node detaches.

## Alternatives considered

Reducing the backoff would change application behavior during an outage. A fixed delay would hide changes in the first visible frame. Adding optional plugins to the CLI to satisfy replay would change which packages a user can resolve.

## Consequences

The frame observations include browser scheduling. The socket observer records the browser's connection attempt before the server replies. Compare distributions under similar load and report environmental differences. A replay verifies the selected application composition. It cannot certify release packaging or a remote deployment on its own.
