# Agent Note: Git release cache completeness

Status: implemented

English | [中文](2026-12-13-market-release-cache.zh.md)

## Problem

A transient read error could leave a version out of a listing cached under unchanged refs.

## Decision

Only skip a tag when its object type rules out a commit. Route read failures to the existing source fallback and version the affected cache keys.

## Alternatives considered

Caching a partial listing would require separate retry metadata for each missing version.

## Consequences

The last successful snapshot remains available. A later run can fill the listing without a ref change.
