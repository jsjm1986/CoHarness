# Agent Note: Fork title byte limits

Status: implemented

English | [中文](2026-12-13-fork-title-byte-limit.zh.md)

## Problem

Truncating the whole title could discard the number identifying the new child.

## Decision

The client marks the generated rename. The Host reserves bytes for the number under its configured limit and shortens the rest at a code point.

## Alternatives considered

A fixed client limit would disagree with configured deployments.

## Consequences

Manual edits retain existing normalization. If the number alone exceeds the limit, the child stays available for manual naming.
