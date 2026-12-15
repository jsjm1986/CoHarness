# Agent Note: Monthly usage selection

Status: implemented

English | [中文](2026-12-12-admin-usage-month-selection.zh.md)

## Problem

A failed month change could leave earlier totals under the newly selected month.

## Decision

Clear previous results on selection and publish the overview and health together for the current request.

## Alternatives considered

Keeping old values without a date would still make their billing period ambiguous.

## Consequences

A failed read can retry the selected month. An empty result appears only after a successful read.
