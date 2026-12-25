# Agent Note: Focused Darwin parity lane and flaky CI test fixes

Status: implemented

English | [中文](2026-12-25-macos-seatbelt-darwin-parity-lane.zh.md)

## Problem

The pull-request `sandbox-proof / seatbelt` job ran on `macos-latest` (Apple Silicon arm64) and executed the entire repository unit inventory (`pnpm run check:ci:unit`, 53,000+ tests taking 35–50 minutes on 3-vCPU hosted runners) right after the 1-minute Seatbelt confinement e2e suite. Under GitHub hosted capacity contention on `macos-latest`, the job repeatedly hit 15-minute runner acquisition cancellations (`steps: 0`), blocking `DeepSeek prerequisites` and `provider-proof / e2e` on PRs. Separately, three browser/client tests flaked under saturated CI workers: `markdown-math.client.spec.ts` asserted a 3s wall-clock ceiling that tripped when sibling workers preempted the process, `voice-input.client.spec.tsx` resolved `findByRole('status')` on the transient permission prompt before the approval generator closed with `cloudRevoked`, and `lab-sidechat.e2e.ts` captured the side-conversation dialog ARIA snapshot before the post-rename busy state re-enabled the `Rename` and `New side conversation` buttons.

## Decision

1. **Move `seatbelt` off `macos-latest` onto `macos-15-intel`:** macOS Seatbelt (`sandbox-exec`) and `/tmp` -> `/private/tmp` canonicalization are architecture-independent OS behaviors. Pinning `macos-15-intel` avoids the congested `macos-latest` arm64 pool (reserved for arm64 native builds).
2. **Replace full-repo unit reruns on macOS with deterministic Darwin-parity discovery (`scripts/darwin-parity-tests.ts` and `pnpm run check:ci:darwin-unit`):** the lane always runs OS-integrated package suites (`sandbox`, `shell`, `subprocess`, `fs`, `terminal`, `native-command`, `open-in-app`, `directory-picker-*`, `userdoc-local`) plus every `.spec.{ts,tsx}` file under `packages/` or `apps/` containing a `darwin`, `sandbox-exec`, `seatbelt`, or `/private/tmp` marker. Platform-independent unit suites remain covered by Ubuntu and Windows coverage lanes.
3. **Fix all three high-load test flakes at their cause:** `voice-input.client.spec.tsx` awaits `findByText(zh.cloudRevoked, { exact: false })` before checking the status element; `markdown-math.client.spec.ts` measures per-fork CPU time via `process.cpuUsage()` and yields to `DSH_COVERAGE_TEST_TIMEOUT_MS` instead of truncating the lane timeout to 30s; `lab-sidechat.e2e.ts` waits for `Rename` and `New side conversation` to re-enable after `Save` before capturing the dialog ARIA snapshot.

## Alternatives considered

**Keep running `pnpm run check:ci:unit` on `macos-latest`.** Rejected: spending 35–50 minutes re-executing 2,400+ platform-independent specs on a scarce macOS VM caused multi-hour PR delays and frequent 15-minute runner cancellations without increasing Darwin coverage.

**Maintain a static hardcoded list of macOS unit test files.** Rejected: newly added tests with `process.platform === 'darwin'` branches would be silently missed unless maintainers remembered to update the list.

**Attach the production `mac-mini` gateway host as a self-hosted GitHub Actions runner.** Rejected: running untrusted public-repository workflows on a host serving live Gateway instances violates host isolation and resource boundaries.

## Consequences

`sandbox-proof / seatbelt` verifies real Seatbelt kernel confinement plus every OS-integrated and Darwin-branched unit test in a few minutes on `macos-15-intel`, while new Darwin branches are automatically picked up by `discoverDarwinParityTests`. Platform-independent tests continue to run across Ubuntu and Windows coverage lanes, and all three browser/client specs synchronize on settled state or process CPU time instead of racing CI worker preemption.
