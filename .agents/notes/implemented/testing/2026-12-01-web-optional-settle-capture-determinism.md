# Agent Note: Web captures await optional-entry settlement

Status: implemented

English | [中文](2026-12-01-web-optional-settle-capture-determinism.zh.md)

## Problem

Once the startup-isolation sweep moved client entries behind idle-callback activation, the Web e2e suites inherited a readiness race the golden files cannot see: optional plugin contributions — the banner tab row, settings sections, sidebar entries — pop in after the renderer mounts, whenever the browser's idle task and the dynamic chunk imports complete. `captureStableAria`'s stability polling only proves two consecutive captures match; when the capture happens before the optional startup settles, both polls agree on the wrong content, and the golden — recorded in the settled state — mismatches on whichever contributions were still missing. CI evidence across the dependabot chain showed the dispersion clearly: every round failed a different test (`lifecycle-chrome` missing the whole tablist, `recovery-read-only` and `workbench` missing section lines, roster counts off by one), while the same suites pass on a quiet developer machine because settlement wins the race by seconds.

The corruption is not limited to aria captures. The banner tab row is chrome above the transcript, so its pop-in shifts transcript geometry by roughly the tab height; `chat-scroll-contract`'s position anchoring measurements, taken across the pop-in, observed rows moving twenty-one pixels without any scroll input.

An earlier attempt made `captureStableAria` await settlement unconditionally and had to be reverted: `boot-page-accessibility` intentionally captures the boot progress page in scenarios whose fixture plugin never activates, so the application never mounts and the settlement signal never fires — the wait consumed its whole timeout on every capture.

## Decision

The settlement wait now lives in an exported `awaitOptionalEntrySettlement(page)` helper so every measurement style can share it. `captureStableAria` awaits the boot's own settlement signal — the document's `data-dsh-optional-settled` attribute — before its stability polling, unless the document still presents the `[data-dsh-boot]` boot page or is not the Web client shell at all. The compound condition separates the capture families without touching any call site: post-mount captures wait for settlement, boot-state captures — whose scenarios may never mount at all — pass through on the boot element's presence, and the Admin application — which shares this helper but has neither the boot page nor optional entries — passes through on the absence of the shell's `__DSH_BOOT__` global, present in the served HTML from document creation. The signal itself is reliable by construction: the mount effect schedules optional startup through `requestIdleCallback` with a four-hundred-millisecond timeout bound, and the attribute is set in a `finally`, so per-entry failures cannot withold it.

`chat-scroll-contract`'s world setup awaits the same settlement after navigation, before any position measurement, so the banner chrome is final before the first anchor reads. Direct measurements need the same discipline wherever a test hard-asserts optional contributions without passing through an aria capture: `settings-pages-responsive` awaits settlement in its shared navigation helper before counting the Settings navigation sections, five contributed rows whose pop-in otherwise raced the dialog opening. Tests that capture across remounts of the same document are outside this hardening: the attribute is set once per document and a remount's new optional cycle does not clear it, a seam to close if such a scenario ever joins the suite.

## Alternatives considered

- **Product-side synchronous optional startup** — defeats the startup-isolation performance design the idle activation exists for; the test harness owns readiness, not the product.
- **An explicit opt-out parameter on `captureStableAria`** — works, but propagates a decision into hundreds of call sites for a distinction the document already carries: boot-state captures are exactly the ones where `[data-dsh-boot]` is present.
- **Bounded non-failing wait** — a wait that expires silently reintroduces the race whenever settlement is slower than the bound, which is precisely the hosted-runner condition being fixed.

## Consequences

Local validation covers both directions: `boot-page-accessibility` passes in eleven seconds (the escape hatch does not stall), the Admin escape returns in tens of milliseconds on documents without the shell global, and `lifecycle-chrome`, `recovery-read-only`, `workbench`, `account-preferences-startup`, and `settings-pages-responsive` pass with the wait engaged. Related: [the Web e2e contention hardening note](2026-11-25-web-e2e-contention-hardening.md) owns the sibling readiness budgets; this note owns the settlement dimension those budgets cannot express, because two matching consecutive captures can still predate the pop-in.
