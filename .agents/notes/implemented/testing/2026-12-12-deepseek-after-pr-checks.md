# Agent Note: Run DeepSeek after the other required PR checks

Status: implemented

English | [中文](2026-12-12-deepseek-after-pr-checks.zh.md)

## Problem

A successful static check can precede a failing database, browser, packaging or platform test. Calling a paid provider in parallel with those tests spends tokens on a revision that cannot merge.

## Decision

The [PR workflow](../../../../.github/workflows/ci.yml) waits for all other producers before calling the DeepSeek workflow. The [result verifier](../../../../scripts/verify-pr-results.ts) checks the plan against the current commit and requires every selected result except the pending DeepSeek job. Only the provider call receives its named credential. The final verdict independently requires all selected results, including DeepSeek.

## Alternatives considered

A blanket success condition also blocks PRs with intentionally omitted jobs. Checking only for failures admits a missing result or an unexpectedly skipped job. Both cases require the plan's selection of jobs.

## Consequences

The duration of the real API suite adds to the last prerequisite's completion time. A cancelled or failing revision can finish without spending tokens. Each candidate that reaches the provider step requires its own proof.
