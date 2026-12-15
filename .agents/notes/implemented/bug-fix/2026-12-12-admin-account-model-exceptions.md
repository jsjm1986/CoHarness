# Agent Note: Model exceptions for the selected account

Status: implemented

English | [中文](2026-12-12-admin-account-model-exceptions.zh.md)

## Problem

A late exception read or save result could appear under a different account.

## Decision

Bind displayed exceptions and pending updates to the selected account. Discard results that no longer match the selection.

## Alternatives considered

Suppressing only initial reads leaves the read after a save unguarded.

## Consequences

Switching accounts clears the previous rows. Failed loads keep the new account’s error visible.
