# Agent Note: Recover idle generations after a node reconnects

Status: implemented

English | [中文](2026-12-12-runtime-reconnect-and-rescue-rollback.zh.md)

## Problem

A node can reconnect while a resident process still owns terminals or work. The old connection cannot execute new requests. The normal idle policy intentionally retains residents. The original bearer token is unavailable after the Gateway restarts. A separate deployment hazard occurs when old Gateways reject nested console addresses before startup.

## Decision

The Gateway derives a separate challenge key from the organization, the generation credential digest and its signing key. The private launch credential carries that key. Only the reconnect challenge can request a signed report about a resident's outstanding work. The Gateway checks supervisor ownership, generation, launch compatibility, leases and that report. The database admits replacement only for the same ready generation with an expired connection, a live replacement connection, an active owner and no conflicting operation or resource request. A manual stop takes precedence.

The console address has its own environment variable. Earlier Gateways can still read the per-node map during rollback. The [rescue guide](../../../../docs/user/guide/steward-rescue.md#advertise-the-entry) describes migration and the private inventory used to rebuild the console.

The rescue editor uses a document-relative URL so a deployment prefix remains part of the request. The authenticated Host resolves credential references and discovery protocols through its injected services. This keeps validation consistent with the installed providers and avoids bundling a second implementation into the UI plugin.

A rollback target needs the same migration ledger as the migrated database. The release manifest lists every governance and node-content migration so installation can reject an incomplete archive before draining a host.

## Alternatives considered

Rebinding an expired bearer credential would restore the old generation's authority. Treating a failed readiness probe as proof of exit would risk interrupting work. Disabling strict discovery parsing would hide invalid routes.

## Consequences

A missing probe key, a changed signer or an unconfirmed process leaves the old generation in place for maintenance. Confirm both release configurations and their migration ledgers before draining. Keep the independent console and its checksum separate from managed releases.
