# Agent Note: Preserving search records within a card budget

Status: implemented

English | [中文](2026-12-13-search-records-and-cards.zh.md)

## Problem

A path can contain line breaks, and the matches in a single file may exceed the metadata budget.

## Decision

Use NUL between raw path records and quote ambiguous names for display. Measure JSON in UTF-8 bytes and keep only complete entries. Reserve space for the result count when registering the card.

## Alternatives considered

Cutting an encoded path would produce a different filename. Keeping one complete group unconditionally could exceed the configured limit.

## Consequences

The original structured paths remain available. A search without room for a useful card keeps its text result.
