# Agent Note: Independent Agent preset selection on the new-session screen

Status: implemented

English | [中文](2026-12-16-independent-preset-picker.zh.md)

## Problem

The new-session picker skipped loading presets when the account had *Show coding view* turned off. The Agent presets page still listed the modes. Project members could not change the account preference there.

## Decision

The connected computer supplies the preset list and its mode selection policy. The picker reads that list on connection and refreshes it when settings change. Changing the coding view keeps a pending selection intact. This supersedes the [earlier clearing rule](2026-10-14-preset-stage-outlives-tools-toggle.md).

## Alternatives considered

**Enable coding view by default.** Saved choices would still hide the picker, and changing them would also turn on unrelated views.

## Consequences

The picker can read the roster while trajectory and diff views are hidden. The host still controls which presets are available and whether switching is allowed. A session with history keeps its original preset.
