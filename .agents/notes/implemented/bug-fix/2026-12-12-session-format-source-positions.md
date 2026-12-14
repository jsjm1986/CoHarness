# Agent Note: Preserve source positions and preset identity during Session restoration

Status: implemented

English | [中文](2026-12-12-session-format-source-positions.zh.md)

## Problem

CoHarness V2 stores attachments as ordinary rows. Earlier migration stages pass them alongside a renumbered stream. Treating the two inputs alike creates a gap after an attachment. A turn ending before the first step can also leave its closing event behind a buffered message. A separate preset rewrite in persistence changes the meaning of custom presets in newer Sessions.

## Decision

The V2 reader counts each decoded row and maps its source position. Rows carried separately by earlier stages keep their original positions outside that mapping. A step-free turn closes before the next turn opens. Its buffered messages follow the first system message in source order. The V2 to V3 migration alone changes the preset id `code` to `ptc` in the header and selection events.

## Alternatives considered

Relaxing the sequence check would admit missing rows. Inferring a preset from installed plugins would give the same archived Session different meanings across deployments.

## Consequences

Logical and historical JSONL readers agree on attachment order and message references. Native V3 and later Sessions can select a custom `code` preset. Restoration preserves the original generation.
