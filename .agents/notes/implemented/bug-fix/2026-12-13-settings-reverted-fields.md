# Agent Note: Reverted settings fields

Status: implemented

English | [中文](2026-12-13-settings-reverted-fields.zh.md)

## Problem

A stale edit could outlive a return to the displayed value and overwrite a later update.

## Decision

Remove a reverted edit when staged, except while its prior write can change that value.

## Alternatives considered

Skipping equal fields only when saving allows a later snapshot to revive the edit.

## Consequences

A separate field can be saved without reinstating a withdrawn change.
