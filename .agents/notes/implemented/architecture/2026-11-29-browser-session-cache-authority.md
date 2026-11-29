# Agent Note: Restoring browser Session previews

Status: implemented

English | [中文](2026-11-29-browser-session-cache-authority.zh.md)

## Problem

The sidebar and recent conversations can survive a document reload. While the browser was closed, the Host could have changed project membership, restored an earlier archive revision, or rejected a pending workspace edit.

## Decision

Partition previews by the authenticated account, runtime and scope. Render cached sidebar rows while directory reads are pending. Open a persisted conversation body only after a current Host list includes its Session. Keep pending workspace edits in the display projection and persist confirmed rows and archive state. Project body storage requires explicit Host configuration. Identity invalidation stops local owners before deleting browser data.

## Alternatives considered

Restoring cached archive revisions into the live registry can suppress a lower revision from a restored Host. Publishing a disk tail on the first click can expose a previously readable conversation after its access changes. Waiting for both directories before drawing the sidebar also delays the titles that identify the destination.

## Consequences

A repeat visit can display sidebar titles immediately. Opening a conversation while its first live list is pending reads history from the Host. Restricting storage to compact previews, bounding tail retention and evicting at expiry limit the cost of reopening a long-lived account.
