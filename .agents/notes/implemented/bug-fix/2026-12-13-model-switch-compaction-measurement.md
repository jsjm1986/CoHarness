# Agent Note: Compaction while switching models

Status: implemented

English | [中文](2026-12-13-model-switch-compaction-measurement.zh.md)

## Problem

Image token prices can differ between the last logged request and the proposed model.

## Decision

Measure the range under the proposed request for both selection and shrink checks. Retain this choice during recovery.

## Alternatives considered

Recording the proposed header first would change the active model even when compaction fails.

## Consequences

The summarizer keeps its own route and replay keeps its model-independent token count.
