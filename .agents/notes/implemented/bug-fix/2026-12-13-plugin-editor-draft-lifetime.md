# Agent Note: Plugin drafts during navigation and live changes

Status: implemented

English | [中文](2026-12-13-plugin-editor-draft-lifetime.zh.md)

## Problem

A filter or collapse could unmount an edited form. A successful RPC could clear a startup draft even when the Host declined the change.

## Decision

Guard actions that would hide edited settings. Retain the editor during a refresh. Read the Host application result before clearing a matrix draft.

## Alternatives considered

Blocking all filters would interfere with independent startup edits. The RPC receipt alone cannot establish the live state.

## Consequences

Filtering remains available when the editor stays visible. Pending, cancelled and failed changes retain the startup draft.
