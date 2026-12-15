# Agent Note: Monthly alerts for concurrent receipts

Status: implemented

English | [中文](2026-12-12-monthly-usage-alert-order.zh.md)

## Problem

Two uncommitted receipts could each miss a threshold reached only by their combined usage.

## Decision

After insertion, take a transaction lock for the billing owner and month. A subsequent read under READ COMMITTED sees previous commits.

## Alternatives considered

The alert uniqueness constraint prevents duplicate rows but cannot create a missing warning. A single global lock would serialize independent owners.

## Consequences

Duplicate receipts return before locking. Alerts and usage commit together.
