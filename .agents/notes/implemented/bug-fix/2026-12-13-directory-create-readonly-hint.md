# Agent Note: Read-only directory targets

Status: implemented

English | [中文](2026-12-13-directory-create-readonly-hint.zh.md)

## Problem

A browsable location can already be known to prohibit creation.

## Decision

The listing exposes an optional read-only flag for its target. The browser uses the selected child's listing when one is selected.

## Alternatives considered

Inferring the selected child's access from the parent would misrepresent nested grants.

## Consequences

Opening and browsing stay available. The Host still decides each creation request.
