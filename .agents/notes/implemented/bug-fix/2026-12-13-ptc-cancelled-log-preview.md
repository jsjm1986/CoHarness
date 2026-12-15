# Agent Note: PTC log previews during cancellation

Status: implemented

English | [中文](2026-12-13-ptc-cancelled-log-preview.zh.md)

## Problem

A slow preview could delay cancellation after the nested tool had already settled.

## Decision

Caller cancellation selects the original content while the turn still owns the append.

## Alternatives considered

Abandoning the entire append would omit a completed dispatch from history.

## Consequences

The preview may finish later. Only the selected content reaches the event log.
