# Agent Note: Complete sealed project publication after reopening Admin

Status: implemented

English | [中文](2026-12-12-sealed-project-publication.zh.md)

## Problem

Central placement can commit before the computer marks the verified snapshot as published. Reopening Admin discards the earlier selection.

## Decision

A new project check offers completion for a committed copy job whose current verified snapshot is still sealed on the same volume and writer epoch. The administrator sends the reviewed coordinates through the existing publish operation.

## Alternatives considered

Completing publication during a status read would give a read operation a durable side effect.

## Consequences

The final write checks current administrator authority and the committed placement again. Repeated completion makes no further storage switch. Historical copy review remains a separate operation.
