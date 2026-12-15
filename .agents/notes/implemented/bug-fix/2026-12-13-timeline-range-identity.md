# Agent Note: Keep a timeline selection when history expands

Status: implemented

English | [中文](2026-12-13-timeline-range-identity.zh.md)

## Problem

Prepending a page changes the numeric positions of every loaded record. A saved interval can then highlight unrelated records.

## Decision

Keep the identities of both endpoint records and their fractional offsets in sequence mode. Resolve them against the visible timeline after each update.

## Alternatives considered

Shifting by the size of a page assumes that every new record has a marker. Requests without output can be absent from the timeline.

## Consequences

An endpoint that disappears clears the interval. Duration mode keeps its time coordinates.
