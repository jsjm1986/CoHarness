# Agent Note: Default object plugins in the config catalog

Status: implemented

English | [中文](2026-12-13-config-catalog-object-plugins.zh.md)

## Problem

Both Session persistence providers expose an object with an apply method. Treating the objects as libraries hides their config fields and omits them from the two composition references.

## Decision

Read the apply signature on the selected object and follow local service class references for Config and inject. Use the same schema and declaration checks as for class plugins.

## Alternatives considered

An allowlist of provider names would miss later plugins and would not validate their fields.

## Consequences

A default data object without a callable apply stays in the library list. Catalog updates also affect both package lists derived from it.
