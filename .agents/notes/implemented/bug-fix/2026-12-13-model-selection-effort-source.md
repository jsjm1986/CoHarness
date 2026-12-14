# Agent Note: Reasoning effort in the next selection

Status: implemented

English | [中文](2026-12-13-model-selection-effort-source.zh.md)

## Problem

Two requests can use the same effort even when only one caller chose it.

## Decision

Retain the adapter default flag in projection state version 2. Report the recorded effort in `lastUsed` and omit the default from the fallback for `next`.

## Alternatives considered

Dropping the recorded effort would lose what the last request used.

## Consequences

Cached state from version 1 must be rebuilt. Pending selections retain precedence and the event format is unchanged.
