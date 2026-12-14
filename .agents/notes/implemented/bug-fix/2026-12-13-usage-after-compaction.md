# Agent Note: Usage samples after automatic compaction

Status: implemented

English | [中文](2026-12-13-usage-after-compaction.zh.md)

## Problem

A retry after compaction could replace a previous attempt's usage for the same step.

## Decision

Use the committed context replacement to separate samples. Rebuild older projection checkpoints.

## Alternatives considered

Changing only the retry notification would leave historical replacements uncounted.

## Consequences

Known usage survives the retry. This changes the display projection only.
