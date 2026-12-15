# Agent Note: Opening plugin settings

Status: implemented

English | [中文](2026-12-13-plugin-configuration-read.zh.md)

## Problem

Detail views selected an entry without resolving its settings. A failed read left an editable blank value.

## Decision

Resolve both supported entry selectors and enable saving only after a successful read for the current entry.

## Alternatives considered

Using blank text for an error would let a save remove an existing value.

## Consequences

A failed read can be retried. An explicitly empty result still opens an editable form.
