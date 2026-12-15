# Agent Note: Ordering missing projection keys

Status: implemented

English | [中文](2026-12-12-projection-absence-sequence.zh.md)

## Problem

An omitted row lost its sequence when a complete snapshot removed it. A delayed frame could recreate it.

## Decision

Retain one sequence for the complete snapshot. Partial lists and frames still contribute individual rows.

## Alternatives considered

A per-key deletion map would grow with removed keys and miss keys the client never saw.

## Consequences

A rollback below the snapshot invalidates its absence information. Newer frames still win independently.
