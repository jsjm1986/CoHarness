# Agent Note: Tuple order in generated Zod schemas

Status: implemented

English | [中文](2026-12-13-typert-tuple-rest-position.zh.md)

## Problem

A TypeScript tuple can end with fixed elements after a variable-length segment. Moving the segment to the end changes which values each position accepts.

## Decision

The Zod emitter reports a non-final rest element before constructing the schema. Both authored and inferred tuples carry their original element order.

## Alternatives considered

A custom validator would also need to preserve transformation and error paths for suffix elements.

## Consequences

Fixed tuples and tuples with trailing rest elements keep their existing validators. Authors using a middle rest must change the exposed type before generation.
