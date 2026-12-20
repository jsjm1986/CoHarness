# Agent Note: Bind Web lane poll budgets to the lane budget, publish fixture state atomically, and capture focus-refresh failure evidence

Status: implemented

English | [中文](2026-12-20-web-lane-timing-hardening.zh.md)

## Problem

The Web verification lane — about 1,250 browser tests sharing two Vitest workers, each driving Chromium plus a Node server — failed exactly one timing-sensitive test per full run on master, with the failing file migrating between attempts over zero code change. Three victims from one week of CI alternation shared no single mechanism, and the lane could not be merged past because the aggregate `all checks passed` gate is required.

1. Of 1,526 `expect.poll` calls in the lane, 1,510 inherit Vitest's one-second default timeout. One second of server round trip or renderer scheduling is not a realistic budget when a second browser lane competes for the same runner; the coverage lanes already bind their poll budget to the test budget, and the Web lane never did.
2. The [built binary HMR test](../../../../apps/cli/tests/built-bin.e2e.ts) fixture published its `config-echo` state with a truncating `writeFileSync`. Any reader scheduled inside the truncate-then-write window observed an empty file, which is a publication defect in the fixture, not a product defect.
3. The [focus-refresh test](../../../../apps/web/tests/personal-navigation-resume.e2e.ts) waits thirty seconds for rows requests that never arrive when they fail. Request-level tracing of a healthy run showed the fan-out is gated on IntersectionObserver-maintained visibility state and on the directory refresh completing, so a permanent miss means a state gate was false at the one-shot trigger — but the test recorded nothing that could discriminate which gate.

## Decision

The [Web lane configuration](../../../../vitest.web.config.ts) binds `expect.poll`'s default timeout to 30 seconds, the budget every Playwright wait in the lane already carries for the same round trips. Settled conditions still return on first evaluation, so passing runs pay nothing; only failing assertions burn the larger budget, which is the correct trade because failure diagnostics matter more than failure speed in a lane CI owns.

The HMR fixture writes `config-echo` through a temporary file plus rename, so readers observe either the previous or the next complete value, never the truncation window.

The focus-refresh test captures failure evidence in the shape of its sibling's `[offline-restore evidence]` precedent: account-API traffic after the focus dispatch, per-computer rows deltas, geometrically visible sections, and page console output. The next CI failure discriminates the candidate gates instead of inviting speculation; the root fix lands when the evidence names the gate.

## Alternatives considered

**Restore budgets per victim test.** Rejected because the discipline collapse is lane-wide; fixing three call sites leaves 1,507 other one-second budgets as lottery tickets. **Retry failed tests in CI.** Rejected because retries mask synchronization defects the lane exists to surface, and the repository's test-honesty gates treat them as hidden failures. **Serialize the lane or raise runner counts.** Rejected as lane-time cost out of proportion to three victims. **Root-fix the focus-refresh trigger blind.** Rejected because the candidates (stale visibility state, precondition gates, in-flight refresh coalescing) each imply different fixes, and guessing risks masking the real defect behind a larger timeout.

## Consequences

Failing assertions in the Web lane may burn up to thirty seconds before reporting, a cost paid only on runs that already fail. The poll configuration now matches the coverage lanes' existing precedent, so budget policy is uniform across lanes. The fixture publication fix removes an entire class of empty-read failures for every future consumer of the echo pattern. The evidence capture means the focus-refresh defect gets exactly one more un-diagnosed failure; after that the gate is named. Local Windows runs of two unrelated tests in the same file fail deterministically in the private-sqlite host subprocess — a pre-existing platform limitation of the local environment, not covered here.

## Testing

The built binary suite passes 32 of 33 tests with the atomic write in place (the skip is environmental). The focus-refresh test passes locally with evidence capture installed. The two failing assertions' class — response-arrival polls — is exactly the victim-one signature, and identical zero-delta reruns on CI must now either pass or fail with evidence attached.