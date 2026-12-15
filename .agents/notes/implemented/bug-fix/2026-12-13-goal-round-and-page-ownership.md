# Agent Note: Cancellation and failure ownership

Status: implemented

English | [中文](2026-12-13-goal-round-and-page-ownership.zh.md)

## Problem

A pending goal round can outlive its turn. Several pages can also share one Cordis activation.

## Decision

Only an admitted turn for the paused goal can be interrupted. A page attaching to a live run reports its own load errors without changing the shared attempt.

## Alternatives considered

Agent activity alone cannot identify which turn to cancel. A shared run identifier alone cannot establish which page started it.

## Consequences

Other turns continue. Other pages keep the live status and an unloaded page can retry.
