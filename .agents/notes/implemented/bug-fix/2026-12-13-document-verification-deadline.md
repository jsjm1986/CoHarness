# Agent Note: Upload verification deadline

Status: implemented

English | [中文](2026-12-13-document-verification-deadline.zh.md)

## Problem

One status read could outlast the entire verification budget.

## Decision

Use the remaining time for each status read and settle independently of transport cancellation. Keep the resume metadata under its usual retention policy.

## Alternatives considered

Checking the time only between reads requires a response before the deadline can take effect.

## Consequences

A timeout leaves the server outcome unknown. Users can check their document list before resubmitting.
