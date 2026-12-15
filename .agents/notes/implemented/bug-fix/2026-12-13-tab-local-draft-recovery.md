# Agent Note: Retrying a draft recovery pointer

Status: implemented

English | [中文](2026-12-13-tab-local-draft-recovery.zh.md)

## Problem

A node can confirm a draft before the current tab records its recovery location.

## Decision

Keep local storage failure distinct from an uncertain node response. Retry a confirmed pointer locally and let newer edits supersede it.

## Alternatives considered

Reissuing an acknowledged mutation would unnecessarily advance its revision.

## Consequences

The tab keeps the navigation guard until it can recover the displayed text.
