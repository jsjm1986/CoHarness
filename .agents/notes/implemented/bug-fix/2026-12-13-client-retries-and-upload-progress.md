# Agent Note: Reload and upload acknowledgements

Status: implemented

English | [中文](2026-12-13-client-retries-and-upload-progress.zh.md)

## Problem

A temporary bundle read error could mark a revision as published. Page-owned upload carriers lacked progress callbacks.

## Decision

Wait for the registry revision before updating the watcher. Report stream consumption and successful Blob completion according to the carrier.

## Alternatives considered

Retry loops inside publication would bypass the poll interval. Converting every Blob into a stream would change the input expected by custom carriers.

## Consequences

An unchanged failed build can recover on a later poll. Blob uploads expose completion only.
