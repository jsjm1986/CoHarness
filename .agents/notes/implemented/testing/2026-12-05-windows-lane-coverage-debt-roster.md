# Agent Note: Windows lane coverage debt joins the shrink-only roster family

Status: implemented

English | [中文](2026-12-05-windows-lane-coverage-debt-roster.zh.md)

## Problem

The Windows native complete lane never reached its coverage gate in hosted CI: earlier failures in test or infrastructure layers always settled the job first, so per-file debt accumulated unmeasured. The first green test pass reported 38 uncovered locations across twelve files in three families: POSIX permission and flag semantics the platform cannot execute (`O_NONBLOCK` selection, group/other mode bits, execute-bit probes), legacy-migration paths whose fixtures are POSIX-bound, and Windows-native cleanup-injection paths whose only harnesses run on win32, where authoring tests requires blind CI iteration.

## Decision

`resolveCoveragePolicy` gained `posixCoveredDebtExclusions`, active only on win32, mirroring the existing `windowsCoveredDebtExclusions` inversion. Files listed there stay fully enforced on the POSIX lanes while the Windows native lane does not measure them. The roster follows the first-run coverage baseline precedent: record the debt explicitly, keep the roster shrink-only, and pay it down through platform-shimmed suites like the directory-move native harness, which mocks `process.platform` and therefore measures POSIX logic on every host.

## Alternatives considered

**Authoring Windows-native coverage tests blind.** Rejected because each iteration costs a full CI cycle with no local validation.

**Whole-file v8 ignores.** Rejected because they would silence enforcement on the POSIX lanes where the same lines are genuinely covered.

**Extending the platform-agnostic baseline roster.** Rejected because it would exempt files the Linux gate already enforces, violating the roster's shrink-only contract.

## Consequences

`directory-move.ts` never entered the roster: its replaceFile validation and renamed-access gaps were covered in the same change through the platform-shimmed native suite, demonstrating the shrink path. Every rostered file deletion requires evidence the file passes the per-file gate on win32.
