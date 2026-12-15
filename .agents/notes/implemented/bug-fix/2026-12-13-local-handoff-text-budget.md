# Agent Note: Bound the full local handoff text

Status: implemented

English | [中文](2026-12-13-local-handoff-text-budget.zh.md)

## Problem

A single long message, separators or the omission count could exceed the requested briefing length.

## Decision

Count rendered UTF-16 code units. Keep the longest whole suffix that fits. When no whole suffix with its notice fits, mark the latest text suffix with an ellipsis and avoid cutting a surrogate pair.

## Alternatives considered

Truncating the completed briefing at its end could remove the latest message entirely.

## Consequences

A very small budget may leave only the ellipsis. The outer tool presentation and extraction limits stay independent.
