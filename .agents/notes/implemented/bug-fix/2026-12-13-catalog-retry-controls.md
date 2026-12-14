# Agent Note: Catalog retry controls

Status: implemented

English | [中文](2026-12-13-catalog-retry-controls.zh.md)

## Problem

A failed read could leave a retry unreachable or cache an empty application list.

## Decision

Let Tab reach the visible retry when there are no model rows. Share application reads and only cache a confirmed list.

## Alternatives considered

Repeated automatic reads would keep polling an unavailable service.

## Consequences

The user can retry without reloading the page. An empty confirmed list still hides the launcher.
