# Agent Note: Confirming document changes before catalog refresh

Status: implemented

English | [中文](2026-12-13-document-catalog-receipts.zh.md)

## Problem

Moving a document or renaming a folder commits a change before the catalog can confirm it. A subsequent listing can also fail.

## Decision

Return the saved public reference with an optional pending flag for these two operations. Keep validation and storage outside the handler for catalog failures.

## Alternatives considered

Reporting an undifferentiated failure invites retries against an obsolete name or location.

## Consequences

The manager can keep only unfinished moves selected and advise refreshing the listing. Refresh may still fail.
