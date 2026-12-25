# Agent Note: CoHarness retains ownership of durable data and execution authority during upstream alignment

Status: implemented

English | [中文](2026-12-16-coharness-session-and-execution-ownership.zh.md)

## Problem

The [alignment plan](../../../../upgrades/plans/UPGRADE-PLAN-dsh-v0.3.0-rc.3.md) changes the components that build sessions, publish views and dispatch tools. CoHarness also serves existing JSONL generations, a local SQLite schema, Gateway projects and remote workers. Two packages can have the same name and store incompatible data. A reconnect or a plugin reload can leave an outstanding operation bound to a previous owner.

## Decision

The local [Session store](../../../../packages/core/session/README.md) creates and restores data through its own SessionData service. A prepared instance belongs to that store. The persistence provider verifies the stored parent prefix before reserving a child writer. An explicit prefix length separates persisted history from recovery events. Host state can be restored from a matching checkpoint. Only registered public projections are visible to clients.

The [local SQLite provider](../../../../packages/session/session-persistence-sqlite/README.md) retains its schema and import rules. JSONL keeps its released generation chain. An incompatible database must be identified before writes. The Gateway retains project authorization, account ownership and process generations. A remote stream stops the previous attempt when reconnecting. The [MCP client](../../../../packages/mcp/mcp-client/README.md) may repeat a refused tool request once when the connection settings and advertised definition still match, subject to the live execution policy.

The [request metadata decision](2026-08-29-deepseek-request-metadata-opt-in.md) applies independently of model access. The adapter supplies the selected endpoint and rechecks the contributing registration and delivery eligibility at dispatch. A withdrawn field has no delivery acknowledgement. Worktree access requires both a valid registration in the common Git directory and current filesystem authority.

The Agent and tool registries own creation and dispatch. A retained worker belongs to a Session. The [Node provider](../../../../packages/ptc-runtime/ptc-runtime-node/README.md) checks protocol 6 before sending code. The host, bootstrap and remote helper must agree. Disabling Node APIs limits language capabilities while the process sandbox still enforces access.

## Alternatives considered

**Replace the storage packages with the upstream tree.** A shared package name gives no guarantee that the SQLite tables or JSONL generation numbers represent the same history. An implicit import would put existing data at risk.

**Replay every interrupted operation.** Losing a reply can leave an external action completed. Repeating it under another identity, tool definition or project could duplicate the effect or exceed the original grant.

**Raise the Node minimum across all installations.** Existing deployments retain their declared support range. Verification uses Node 24.22.3 with separate checks on older nodes. A hard runtime dependency requires a deployment decision before that range changes.

## Consequences

The local providers and worker protocol require separate compatibility checks. A host and helper must be upgraded or rolled back together. The implementation record tracks platform and data checks separately from the active upstream tag. Promoting that tag requires the remaining integration and release checks in the alignment plan.
