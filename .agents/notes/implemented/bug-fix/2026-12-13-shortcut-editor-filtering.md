# Agent Note: Shortcut editing during search

Status: implemented

English | [中文](2026-12-13-shortcut-editor-filtering.zh.md)

## Problem

A search could unmount a recorder while its save was pending. On Windows and macOS, recording also captured Tab and treated Esc as a conflict.

## Decision

Keep the edited row visible for its entire lifetime. Esc alone cancels before key capture. Overlapping keys still go through conflict checking.

## Alternatives considered

Blocking search during writes would also block users who want to look up another command.

## Consequences

The dialog can show one extra result. A failed write keeps its draft and retry control, and a reply leaves the search input focused while the user is typing.
