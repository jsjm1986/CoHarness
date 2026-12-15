# Agent Note: Goal draft revisions

Status: implemented

English | [中文](2026-12-13-goal-draft-revisions.zh.md)

## Problem

Using the newest revision to submit old text could replace an intervening edit to the same goal.

## Decision

The editor passes its original goal reference through the edit callback. The goal service checks that reference before accepting the replacement.

## Alternatives considered

Closing every draft on any revision change would discard unsaved text.

## Consequences

After a conflict the editor keeps the draft. Cancel and reopen to work from the updated objective.
