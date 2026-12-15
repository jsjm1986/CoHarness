# Agent Note: Translation preference conflicts

Status: implemented

English | [中文](2026-12-13-translation-draft-revisions.zh.md)

## Problem

A draft could keep retrying the same outdated revision after a conflict.

## Decision

Require an explicit choice to keep the draft against the displayed revision or discard it. Saving is a separate action and still checks the revision.

## Alternatives considered

An automatic retry could overwrite a newer preference without review.

## Consequences

Another change invalidates an earlier choice. A read-only form preserves the draft and disables saving.
