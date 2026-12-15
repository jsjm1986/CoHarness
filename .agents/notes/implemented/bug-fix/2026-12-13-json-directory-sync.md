# Agent Note: JSON storage directory creation

Status: implemented

English | [中文](2026-12-13-json-directory-sync.zh.md)

## Problem

A file sync and a rename in a new directory leave its parent entry unsynced.

## Decision

Use the first directory created by recursive mkdir to bound parent sync attempts, deepest first. File replacement retains its existing commit point.

## Alternatives considered

Rejecting an already committed rename on a directory sync error could prompt a duplicate write.

## Consequences

An orderly process restart can reopen the data. Filesystem support and sync results determine resilience to power loss.
