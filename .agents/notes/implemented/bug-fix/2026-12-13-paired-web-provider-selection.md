# Agent Note: Saving a paired provider selection

Status: implemented

English | [中文](2026-12-13-paired-web-provider-selection.zh.md)

## Problem

A single switch edits the search and fetch providers. Saving the fields separately can leave a combination the user never selected.

## Decision

Submit the staged provider changes as one namespace mutation and acknowledge their drafts together after checking the user layer.

## Alternatives considered

Two independent writes can fail at different times and compensation can also fail.

## Consequences

Endpoint and credential writes keep their separate ownership. A later edit survives an earlier acknowledgement.
