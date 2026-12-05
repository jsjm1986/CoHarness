# Agent Note: Serialize nested recursive Schemastery schemas

Status: implemented

English | [中文](2026-12-02-schemastery-recursive-serialization.zh.md)

## Problem

The Settings RPC serializes registered schemas before redacting secrets. A cycle beneath a separate root can revisit a schema before it has a reference entry and exhaust the stack. A failed traversal can also leave a reference table active for the next request.

## Decision

The serializer reserves a schema ID before visiting fields. Reference entries added during a failing subtree are rolled back, and the outer call releases the table when it finishes. The table is shared by the ESM and CommonJS copies of Schemastery so a schema graph can contain nodes from both entry points.

## Alternatives considered

Localizing the table to each module would split graphs containing schemas from both entry points. Expanding each reference inline would lose shared identity and cannot represent cycles.

## Consequences

Consumers hydrate the same `{ uid, refs }` format. Settings uses the regular serialization and redaction path for recursive registrations. The [RPC regression](../../../../packages/host/apiproxy/tests/api-proxy-config.spec.ts) verifies nested references, redacted defaults and values, and hydrated validation.
