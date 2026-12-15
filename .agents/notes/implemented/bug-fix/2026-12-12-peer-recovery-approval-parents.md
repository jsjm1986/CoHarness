# Agent Note: Preserve parents of recovery approvals

Status: implemented

English | [中文](2026-12-12-peer-recovery-approval-parents.zh.md)

## Problem

An immutable recovery approval references a specific backup point and policy through immediate foreign keys. Replacing either row by deletion breaks that reference even inside a transaction.

## Decision

Keep referenced rows in place after matching the point, policy ownership and repository against the destination. Restore the saved policy values in place and advance the revision. Replace unreferenced rows as before.

## Alternatives considered

Deferring constraints would require a schema change and would still permit a different point to inherit an approval.

## Consequences

A mismatch stops maintenance. Revoked approvals retain their historical links. Installations without the approval table still use the original replacement path.
