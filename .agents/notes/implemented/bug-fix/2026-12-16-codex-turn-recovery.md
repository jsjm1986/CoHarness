# Agent Note: Match the acknowledged Codex turn before recovering an answer

Status: implemented

English | [中文](2026-12-16-codex-turn-recovery.zh.md)

## Problem

Joining untyped text fields can drop a missing value or convert an array into a string. A single match flag also loses the order and multiplicity of prompt records. Either can make an ambiguous turn appear complete.

## Decision

Require one start for the acknowledged turn. Validate input text blocks before joining them. Count each prompt format separately because a user event and a response item can describe the same input. Accept a final answer only after the match and require its text to agree with the successful terminal event.

## Alternatives considered

Rejecting every second match would discard a prompt recorded in both formats. Matching the terminal text alone would lose the association with the pending prompt.

## Consequences

Incomplete or repeated evidence leaves the outcome unknown. Recovery does not resend work. This changes only how the adapter interprets an existing local record. The stored format and live submission path stay unchanged.
