# Agent Note: SQLite session store opening after contention

Status: implemented

English | [中文](2026-12-13-session-store-open-contention.zh.md)

## Problem

Caching a rejected database open prevents recovery after temporary contention ends.

## Decision

Share each in-flight open and release a rejected attempt only for a busy or locked SQLite result. Retain path, schema and ownership failures, and reject calls after close.

## Alternatives considered

An automatic retry loop would extend the journal wait budget. Clearing every rejection would repeat permanent failures.

## Consequences

The original caller receives the failure. A later caller starts a new attempt with its own wait budget.
