# Agent Note: Bound browser authentication and retain password-change authority

Status: implemented

English | [中文](2026-12-01-browser-password-admission.zh.md)

## Problem

Anonymous sign-ins could start database work and password verification without one process-wide capacity limit. Password changes depend on a browser session and on the precise credential or required first-use state current at commit.

## Decision

Sign-in and current-password confirmation share Gateway admission and account/source lockouts. The stores check current lockouts before verification. PostgreSQL rechecks lockouts with its existing advisory locks and preserves credential rereads before accepting.

The password store changes the credential and revokes the other sessions in one transaction. The browser supplies its live session and proof for an ordinary change. A forced change requires the currently active store flag. PostgreSQL waits on credential and session rows before taking the organization row needed by its access invalidation triggers. A competing organization mutation causes this write to decline admission so callers can retry.

## Alternatives considered

**Issue a new sign-in session for password confirmation.** A new session would introduce a second token and require cleanup even when the password change could not commit.

**Lock the organization before waiting for the session.** Revocation can retain that session while an access-invalidation trigger needs to update the organization. This creates a lock cycle.

## Consequences

Queue exhaustion is retryable and leaves account counters untouched. Browser password changes keep the initiating session. Gateway removes only the matching owner-private bootstrap password file after a committed first change.
