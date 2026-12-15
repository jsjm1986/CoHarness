# Agent Note: Expansion after a partial directory listing

Status: implemented

English | [中文](2026-12-13-partial-directory-listings.zh.md)

## Problem

An entry cap can hide a child directory during a refresh. Removing its cached subtree also stops ongoing observation.

## Decision

Both the store and the watch tree use the same membership rule. An omitted directory remains known until a complete listing omits it or an entry replaces it with a file.

## Alternatives considered

Skipping all checks on truncated pages would retain watches for paths already known to be files.

## Consequences

Only listed rows render. Expansion and pending restoration survive a partial listing without opening extra watches.
