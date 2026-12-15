# Agent Note: Offline SQLite v20 chunk rows

Status: implemented

English | [中文](2026-12-13-offline-v20-packed-rows.zh.md)

## Problem

The v20 writer can pack consecutive deltas into a single row. The schema 21 reader rejects that representation.

## Decision

The offline v20 reader checks the physical columns and decodes the bounded data cell. The released chunk decoder validates and expands the run before the sequence check.

## Alternatives considered

Allowing packed rows in the current reader would also change which databases the running application accepts.

## Consequences

Scalar events retain their existing decoder. The conversion preserves event order and rejects inconsistent packed rows.
