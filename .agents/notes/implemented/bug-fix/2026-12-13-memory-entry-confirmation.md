# Agent Note: Memory entry confirmation

Status: implemented

English | [中文](2026-12-13-memory-entry-confirmation.zh.md)

## Problem

A refresh could replace an entry while its delete prompt was visible. Matching directory names made scope selection ambiguous.

## Decision

Bind the prompt to the displayed scope, key and revision. Include the directory and remote target when the name repeats.

## Alternatives considered

Tracking only the row key lets a refreshed revision inherit the previous confirmation.

## Consequences

Refreshing the same revision preserves the prompt. A changed revision needs confirmation again.
