# Agent Note: Shortcut save and refresh

Status: implemented

English | [中文](2026-12-13-shortcut-save-and-refresh.zh.md)

## Problem

Two tabs can edit one stored document. Displaying an accepted shortcut also depends on command labels.

## Decision

Compare the last observed document at replacement time. Serialize cooperating tabs with Web Locks and report catalog failures independently.

## Alternatives considered

Retrying the write after a label failure would submit an already saved change again.

## Consequences

A competing edit can return stale. Without Web Locks a synchronous comparison narrows the race but cannot serialize independent processes.
