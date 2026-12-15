# Agent Note: Account preferences and plugin refresh errors

Status: implemented

English | [中文](2026-12-13-preferences-and-list-read-errors.zh.md)

## Problem

A temporary HTML response could direct account writes to the local Host. A failed plugin refresh left old results without a warning.

## Decision

Treat a successful non-JSON response as a read error. Keep the visible plugin list with a warning that clears after a successful read.

## Alternatives considered

Inferring an unsupported service from HTML changes the storage destination. Discarding cached plugin rows loses useful context.

## Consequences

An explicit missing endpoint still selects local settings. Users can retry either read.
