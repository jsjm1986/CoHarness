# Agent Note: Confirming a task edit

Status: implemented

English | [中文](2026-12-13-schedule-readback.zh.md)

## Problem

A task update can reach storage before a response becomes unavailable. The client still has the edited draft.

## Decision

Show the uncertainty and let the user refresh the catalog. Clear the warning when a current record matches the draft.

## Alternatives considered

Repeating the mutation would assume the first write had no effect.

## Consequences

A refresh makes no changes to the task. A different draft stays available for review.
