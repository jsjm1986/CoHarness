# Agent Note: Skill discovery on menu opening

Status: implemented

English | [中文](2026-12-13-skill-menu-refresh.zh.md)

## Problem

A session can outlive its workspace catalog. A new menu may start with a populated query.

## Decision

Mark opening requests in the trigger controller. Refresh the session catalog once per opening, ignore superseded completions and use the result for local filtering.

## Alternatives considered

Refreshing on empty text misses pasted queries and re-reads the catalog on backspace.

## Consequences

The menu picks up changes when it reopens. Discovery uses the existing session route and visibility rules.
