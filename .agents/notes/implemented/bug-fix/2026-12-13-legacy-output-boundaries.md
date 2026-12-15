# Agent Note: Incremental reads of Windows output

Status: implemented

English | [中文](2026-12-13-legacy-output-boundaries.zh.md)

## Problem

An incremental read could consume the first byte of a multibyte character and show a replacement character before the remaining bytes arrived.

## Decision

Keep an unfinished character in the byte tail until the next read or EOF. Prefer a possible UTF-8 prefix. For other final lines, let the selected code page decoder identify an unfinished suffix. Check the retained prefix before treating a continuation byte as a split UTF-8 character.

## Alternatives considered

Waiting for a newline would hide partial prompts. A decoder shared between reads would make the result depend on which reader consumed a byte first.

## Consequences

Independent readers still use raw byte offsets. Ambiguous bytes retain the UTF-8 preference. Head eviction can still make a read lossy.
