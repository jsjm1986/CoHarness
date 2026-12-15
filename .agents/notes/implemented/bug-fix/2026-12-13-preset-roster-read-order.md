# Agent Note: Preset roster read order

Status: implemented

English | [中文](2026-12-13-preset-roster-read-order.zh.md)

## Problem

A pending roster can predate a confirmed copy or removal.

## Decision

The management page and settings row supersede pending reads on a confirmed change and check ownership again after loading settings.

## Alternatives considered

Joining the old read cannot establish that the change is visible.

## Consequences

Ordinary loads still coalesce. Late replies cannot remove a new copy from the list.
