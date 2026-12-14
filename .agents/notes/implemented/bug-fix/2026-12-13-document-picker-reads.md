# Agent Note: Paging and retrying document choices

Status: implemented

English | [中文](2026-12-13-document-picker-reads.zh.md)

## Problem

The compact picker displays a local filter over the locations loaded so far. Copying also needs a successful folder listing for the chosen target.

## Decision

Expose the next page in the picker and allow another request with the same cursor. Require a successful directory response before accepting the destination.

## Alternatives considered

Substituting an empty list on failure would make the root appear to be the only available folder.

## Consequences

A retry preserves the location query and only repeats the affected read.
