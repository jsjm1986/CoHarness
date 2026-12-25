# Agent Note: CoHarness preserves administrator choices at request time

Status: implemented

English | [中文](2026-12-16-coharness-request-and-integration-ownership.zh.md)

## Problem

A model switch, an MCP reload or a change to an installation can happen during a request. Selecting a different search backend can change billing. A shared home file can override a project setting, and a plugin description can outlive the permission to read it. Existing sessions and SDK clients depend on the exact messages sent during earlier turns.

## Decision

The [Web service](../../../../packages/web/web/README.md) keeps the fixed Search API selection until a manager enables model routing. Each search call captures the logged route once. Fetch and the saved manual search selection remain independent. Model adapters retain their own admission and accounting checks.

The [plugin manager](../../../../packages/boot/plugin-manager/README.md) checks read access again after inventory and bundle lookups. A revoked read drops both results. A managed profile cannot edit an override shared across profiles. An explicit local edit follows the existing override and reports a higher command-line override before writing. A cited package adds one bounded, logged context message. The [persistence record](../../../../docs/persistence-changes/2026-12-16-coharness-plugin-reference.md) defines how readers consume that source.

The [MCP client](../../../../packages/mcp/mcp-client/README.md) ties loaded tools to the server generation and requesting Agent. A reloaded connection cannot inherit prior tool choices. The [SDK preset](../../../../packages/bundle/sdk-preset/README.md) uses the deployed preset registry. Restoring a session keeps its selected preset and permission state. The minimal SDK retains a separate composition.

## Alternatives considered

Choosing a backend from the model for every existing project could change the price of an unchanged search. Writing every edit to the profile would leave an existing home override in effect. Rebuilding cited metadata on every resume would make earlier model input depend on the current installation.

## Consequences

Changing the model affects future automatic searches. A failed provider selection is visible to the caller. An old permission, a stale loader callback or a failed installation cannot authorize a different operation. Operators can replay prior requests without resolving the original plugin again.
