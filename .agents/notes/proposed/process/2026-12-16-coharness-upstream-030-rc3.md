# Agent Note: CoHarness alignment with DSH 0.3.0-rc.3

Status: proposed

English | [中文](2026-12-16-coharness-upstream-030-rc3.zh.md)

## Problem

The upstream runtime separates Session storage from state and replaces tool executors with registries. CoHarness also has a different SQLite implementation with the same package name. Installing the target tree over the product would change which components can write existing data or supply tools.

## Proposal

Use the [upgrade plan](../../../../upgrades/plans/UPGRADE-PLAN-dsh-v0.3.0-rc.3.md) to review dependency groups in order. Keep the existing [package ownership](../../implemented/process/2026-09-12-upstream-sovereignty-manifest.md) until the new source and consumers agree. Apply the [coverage rules](../../implemented/process/2026-10-15-upstream-alignment-coverage-gaps.md) through the [release ledger](../../../../upgrades/alignment/UPSTREAM-RELEASE-NOTES-LEDGER-dsh-v0.3.0-rc.3.md) and [candidate inventory](../../../../upgrades/alignment/UPSTREAM-AUDIT-dsh-v0.3.0-rc.3.json). Check the candidate independently so existing checkouts need only the active release history.

## Alternatives considered

**Promote the candidate during planning.** The active source check would compare installed packages to a tree whose runtime changes have yet to land. It would also replace the reference used to compute the increment.

**Use only the last release notes.** The final patch concentrates on computer use. The earlier tags carry the changes to session ownership, tools and runtime requirements.

## Acceptance criteria

Account for every intervening release item, changed path and commit. Before promotion, verify local persistence and permissions, test old profiles and mixed worker versions, and reconcile the generated matrix with the actual package owners. Require separate deployment and recovery evidence for release.

## Risks

Product work can move the implementation base. Recheck changed consumers when integrating. Keep the existing writer format and reject unknown stores before writing. A provider present in source can still be absent from an installed profile.
