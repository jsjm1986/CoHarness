# Agent Note: Settle SDK subscriptions when output ends

Status: implemented

English | [中文](2026-12-12-sdk-transport-termination.zh.md)

## Problem

A peer can accept an input and close its output while still waiting for more input. A run awaiting notifications then has no producer.

## Decision

The transport resolves an end signal with its first failure or explicit close. The client ends subscriptions and releases session lineage. Queued notifications precede the terminal error.

## Alternatives considered

Waiting only for process closure leaves an acknowledged command unresolved. Failing on process exit can lose completion frames still in the output pipe.

## Consequences

Pending runs can report transport loss before the runtime exits. The caller still owns client shutdown and process cleanup.
