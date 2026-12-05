# Agent Note: Check authority where Runtime work is performed

Status: implemented

English | [中文](2026-12-01-recheck-runtime-authority-at-use.zh.md)

## Problem

Node routing proofs, provider settings and tool approvals describe an intended operation. The selected browser login, model credential and physical filesystem target can differ from the authority recorded at that point. Steward database connections and desktop IDs must also account for several organizations sharing one PostgreSQL server.

## Decision

The receiving Gateway verifies the browser session and its current account alongside authenticated forwarding. PostgreSQL resolves the current browser session in retained Runtime admission. Desktop grant and queue lookups use the same organization as their resource locks. Steward reads and previews authenticate separately to the restricted organization role. Approved writes bind the durable `steward_query` call to the organization, Runtime, Session, exact statement and execution mode.

Managed model adapters specify the Provider route and configured base URL when resolving a protected reference. Personal BYOK admission checks the source of the key used for the actual dispatch. Deployment web API credentials remain scoped to their configured endpoint and reference. Directory guards run after approval, and tools authorize the canonical targets they access.

A Steward management transaction locks its current computer-use grant. Managed plugin installation checks the source of the underlying dependency. The profile editor reserves Loader expression fields when it accepts JSON updates. Windows ACL commands receive decoded path values in a fixed PowerShell script.

## Alternatives considered

Continuing to authorize from forwarded metadata or mutable settings would avoid some authority lookups. Those records carry routing and configuration facts. The login owner, credential provider and filesystem provider define the permissions to use at execution.

## Consequences

The receiving Gateway bears an authority lookup on forwarded reads. Steward operators provision a reader login per organization. Model adapters that support personal BYOK report the credential source before provider I/O. Filesystem tools delegate path spelling to the active provider.
