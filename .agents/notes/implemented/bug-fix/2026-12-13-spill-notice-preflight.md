# Agent Note: Checking spill notices before saving

Status: implemented

English | [中文](2026-12-13-spill-notice-preflight.zh.md)

## Problem

A saved tool result can remain unreferenced when its retrieval notice exceeds the inline token budget.

## Decision

The store supplies its proposed reference to a synchronous check before writing. The policy prices a notice that includes that locator and all omitted content.

## Alternatives considered

Estimating a fixed path length would give different answers for different storage roots.

## Consequences

If the notice cannot fit, the caller retains the inline result and the store creates no file.
