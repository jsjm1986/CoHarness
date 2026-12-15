# Agent Note: Ordering preset selection and first input

Status: implemented

English | [中文](2026-12-13-first-input-preset-order.zh.md)

## Problem

Checking visible messages alone leaves a gap between accepting input and displaying it.

## Decision

The registry reserves the session during selection. The Host waits for that reservation before appending input. Active turns and pending input lock the preset.

## Alternatives considered

A second lock on the turn driver would conflict with preset selection during Agent initialization.

## Consequences

A failed preset lookup releases waiting input under the previous composition. Unrelated sessions keep independent queues.
