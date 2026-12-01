# Agent Note: Match Session reads to the log and source owner

Status: implemented

English | [中文](2026-12-01-session-query-current-sources.zh.md)

## Problem

A nested fork contains the seed markers of its ancestors. Migrating at the first marker can move the fork cut. An exact query can also encounter a released message transformation while its producer is absent. In the search index, a live Session can conceal rows from a replaced storage provider until it detaches.

## Decision

The V3 migration takes the final accepted seed marker and maps its position after folding the assistant chunks. Exact reads validate message transformations with the current Session interpreters and published format definitions. A cold observation checks immutable metadata before preparing or reusing a log.

Within-session search reconciles the requested Session. Cross-session search reconciles the corpus. When the persistence owner changes, the index clears the former provider’s rows in the reconciliation transaction, including rows shadowed by live Sessions.

The title projection folds the same eligibility rules as direct title reads. Its checkpoint stores the source sequences needed to identify legacy titles derived from injected content. Only title checkpoint state advances, and the published title remains a string or null.

## Alternatives considered

Reconciling the full corpus before an exact search makes that search depend on unrelated bodies. Reusing a snapshot revision across providers can carry rows from a different store because revisions have meaning only within the source that issued them.

## Consequences

Tests cover nested fork restoration, a released image selection read without its producer mounted, conflicting immutable metadata, overlapping live and cold ownership, and eligibility of projected titles. See the [Session query](../../../../packages/session-query/session-query/README.md) and [SQLite search](../../../../packages/session-query/session-query-sqlite/README.md) references.
