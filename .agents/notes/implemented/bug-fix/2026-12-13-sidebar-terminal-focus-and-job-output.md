# Agent Note: Preserve the active control and visible job output

Status: implemented

English | [中文](2026-12-13-sidebar-terminal-focus-and-job-output.zh.md)

## Problem

An unrelated title error or a background pane becoming writable could interrupt typing. Finishing one watched job could hide its output while another continued.

## Decision

Handle title errors separately from connection failures. Check the selected pane and current focus before moving focus. Keep the finished section open for the watched row.

## Alternatives considered

Focusing every visible terminal would still interrupt the conversation editor. Expanding every finished job would discard the reader’s fold preference.

## Consequences

A failed rename can be retried. Folding the finished section releases its output observation.
