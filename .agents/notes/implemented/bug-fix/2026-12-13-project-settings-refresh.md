# Agent Note: Project credential acknowledgements

Status: implemented

English | [中文](2026-12-13-project-settings-refresh.zh.md)

## Problem

A failed read could obscure a successful project credential change.

## Decision

Track the acknowledged operation through the next read and offer a refresh on failure.

## Alternatives considered

Retrying both operations would repeat a confirmed write.

## Consequences

A later successful read clears the acknowledgement.
