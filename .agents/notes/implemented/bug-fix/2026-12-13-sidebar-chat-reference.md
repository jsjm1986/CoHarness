# Agent Note: Sidebar chat reference lifetime

Status: implemented

English | [中文](2026-12-13-sidebar-chat-reference.zh.md)

## Problem

The chat body can unmount when another tab is selected while the original tab remains open.

## Decision

Share each pending or successful retention by tab signal and resource address. Remove failed attempts so another mount can retry.

## Alternatives considered

Releasing at every body unmount would lose the retained Session on a temporary tab switch.

## Consequences

Independent tabs have separate references. Closing a tab releases its references and prevents a late catalog response from acquiring another.
