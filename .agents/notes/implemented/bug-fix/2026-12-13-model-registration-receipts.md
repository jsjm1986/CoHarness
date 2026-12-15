# Agent Note: Model registration receipts

Status: implemented

English | [中文](2026-12-13-model-registration-receipts.zh.md)

## Problem

A deterministic creation ID conflated two accounts and suppressed later creations on the same route. A rejected background delivery could also escape the queue.

## Decision

Assign a fresh ID to each live change and retain it for delivery retries. Mark startup records separately. Scope their receipt to the resolved account and route, and insert only when that route lacks history. Catch background processing failures on the queued promise.

## Alternatives considered

A single ID derived from settings cannot distinguish recreation. Giving each restart a fresh ID adds spurious creations.

## Consequences

The intake accepts existing change IDs. Pending records remain available for retry. Historical events missing from storage cannot be reconstructed from the current settings.
