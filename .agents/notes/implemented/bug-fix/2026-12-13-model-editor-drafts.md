# Agent Note: Model drafts and inherited rows

Status: implemented

English | [中文](2026-12-13-model-editor-drafts.zh.md)

## Problem

A failed refresh could remove an editor with unsaved changes. A catalog reset could keep typed capacity values for unrelated rows at the same index.

## Decision

Keep the current personal editor mounted during a refresh error. Clear both row buffers and expanded indices when the user restores the inherited catalog.

## Alternatives considered

Recreating the form on every refresh would discard edits before the user could retry.

## Consequences

An initial failure still has no editable snapshot. A reset shows the inherited values on the next expansion.
