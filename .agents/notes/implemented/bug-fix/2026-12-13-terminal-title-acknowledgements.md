# Agent Note: Overlapping title edits

Status: implemented

English | [中文](2026-12-13-terminal-title-acknowledgements.zh.md)

## Problem

An earlier rename can finish after a newer edit. The displayed title can also change while an editor is open.

## Decision

Give each submitted rename a sequence number and compare an edited value with both its initial and current title.

## Alternatives considered

Comparing only with the current title can turn blur into a request to restore an earlier name.

## Consequences

The latest ordinary response controls the label. Terminal control and access errors keep their existing handling.
