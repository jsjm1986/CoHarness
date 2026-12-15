# Agent Note: Restart diagnostics for the current plugin set

Status: implemented

English | [中文](2026-12-13-profile-restart-restoration.zh.md)

## Problem

An entry that cannot resume leaves part of the previous composition inactive while a new mapping waits for restart.

## Decision

Preserve the restart reason and collect per-entry diagnostics in the existing warnings list. Continue with the other entries in their original order.

## Alternatives considered

A rejected reload alone would hide the required restart and the status of the other entries.

## Consequences

The manager can show the affected entries. A required restart still applies even if every entry resumed.
