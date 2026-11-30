# Long-session browser benchmark

English | [中文](README.zh.md)

The required Chromium workflow in [long-session.bench.ts](long-session.bench.ts) measures opening a synthetic 240-turn Session, loading every older page, visiting Trajectory, and typing another draft during a paced reply. The shipped Web scaffold owns the isolated home, persistence, replay adapter, and loopback listener; Chromium loads the built Web artifacts, not a replacement development server.

## Run

`pnpm run test:bench` builds libraries, workers, and Web artifacts before running the serial benchmark inventory. With artifacts already built, select this directory through `pnpm exec vitest run --config vitest.bench.config.ts benchmarks/long-session-browser`. Install Chromium through the benchmark workspace before the first run.

## Measurements

Three fresh browser processes and isolated scaffold worlds produce raw samples and a median for each workload. Open and paging end after the expected transcript state and two animation frames. Paging reports every page and gates the median of the slowest page in each sample. Reply probes read visible text in the latest Assistant step. Enter submits from the focused composer, and Chromium delivers trusted input while the reply is open. Only the final replay text delta can wait for the probe, with a 30-second deadline. The complete-reply wall time excludes that wait and includes normal Host settlement and the new rendered turn-tail. A trusted key after the final marker must fail the overlap check. Open, the slowest older page and first Trajectory activation have limits of 1250, 1313 and 1375 ms. The calibrated budgets also cover first visible reply, input, complete reply and Chromium main-thread task duration. Heap after forced GC and DOM counts are diagnostics.

Additional diagnostics measure navigation through a fresh page until the session directory is visible, and switching from Trajectory back to the complete loaded Chat window. These endpoints have no additional timing budgets. Their raw samples remain separate from first historical open and model reply latency.

The fixture reserves an empty system head before the first user message, with each user message inside its step. It contains mixed-language prompts, prose, reasoning, 20 code fences, and 40 synthetic tool results. Every historical Assistant includes a compact stream built by the production accumulator from matching reasoning, text, tool arguments, usage, and finish chunks. No model, tool, external network, recorded Session, or private Harness home supplies its content. Both streams pass through the real composer, agent loop, transport and persistence. The 240-turn history continues with 120 prose deltas at 16 ms intervals. A 24-turn history continues with a 16 KiB TypeScript fence in 256 equally sized deltas at the same cadence. After the 12 KiB comment, the fence case types a draft and selects its last two characters. After more code arrives, a trusted key replaces that selection. The checks cover the draft, focus, caret and complete displayed code. Browser diagnostics report event dispatch delay, keydown-to-input time for a physical key, the controlled textarea’s text update, and the subsequent two-frame rendering opportunity. The existing input budget measures the driver operation through two animation frames.

The [decision record](../../.agents/notes/implemented/testing/2026-09-06-frontend-performance-budgets.md) owns calibration, exclusions, and alternatives. The larger [manual diagnostic](../../apps/web/tests/complex-history.perf.ts) remains separate.
