# Agent Note: Cancellation of shared document reads

Status: implemented

English | [中文](2026-12-13-document-scan-retirement.zh.md)

## Problem

A read with no remaining waiters can still be settling when the next caller arrives.

## Decision

Keep cancelled scans in the disposal set and admit waiters only to live scans. Evict the cached operation only if it is still current.

## Alternatives considered

Waiting for cleanup before accepting another caller couples unrelated cancellations.

## Consequences

Active waiters still share scans. A retiring scan cannot evict its successor.
