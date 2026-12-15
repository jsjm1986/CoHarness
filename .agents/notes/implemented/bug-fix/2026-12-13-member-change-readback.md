# Agent Note: Confirming membership after an application error

Status: implemented

English | [中文](2026-12-13-member-change-readback.zh.md)

## Problem

A saved project membership can be visible before all consumers apply the change.

## Decision

Reload the affected list after an error. Report the saved state separately from any downstream warning.

## Alternatives considered

Repeating the mutation could duplicate an accepted request.

## Consequences

The administration page can display the current membership and retain an unconfirmed application warning.
