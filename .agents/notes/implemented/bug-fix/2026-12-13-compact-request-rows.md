# Agent Note: Standalone requests in the compact trajectory feed

Status: implemented

English | [中文](2026-12-13-compact-request-rows.zh.md)

## Problem

A request may finish before the assistant produces any output. A zero-height separator leaves no control to inspect it on a phone.

## Decision

Render one full-height action per standalone request and use the same height in the virtual list. The action selects the request by turn, group and sequence.

## Alternatives considered

Showing a button while continuing to group mobile separators would put later rows at the wrong scroll positions.

## Consequences

Desktop separators retain their dimensions. Nested request buttons handle activation independently from their containing rows.
