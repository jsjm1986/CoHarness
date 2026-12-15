# Agent Note: Listed workspace filenames

Status: implemented

English | [中文](2026-12-13-workspace-listed-file-names.zh.md)

## Problem

A colon in the first component of a POSIX filename can resemble an address scheme.

## Decision

Carry an explicit relative marker from the file tree through preview lookup. Use the same spelling for change events.

## Alternatives considered

Accepting arbitrary colon prefixes would conflate local names with externally supplied addresses.

## Consequences

The Host still checks the workspace, platform and file identity. The marker identifies a relative entry.
