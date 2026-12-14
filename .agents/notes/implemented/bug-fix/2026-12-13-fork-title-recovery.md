# Agent Note: Recovering the title of a published fork

Status: implemented

English | [中文](2026-12-13-fork-title-recovery.zh.md)

## Problem

A failed title update could hide a successful fork from its caller.

## Decision

An optional handler receives the proposed title and lets navigation keep the published child ID.

## Alternatives considered

Repeating the fork creates another child. Silently suppressing all errors would hide failed naming from existing callers.

## Consequences

The workspace can retry naming the same child. The chat branch opens with a notice. Callers without the handler keep the existing rejection.
