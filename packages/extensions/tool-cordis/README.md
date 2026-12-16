---
description: "Read-only Host and Client runtime API and session-owned package inspection"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-cordis

English | [中文](README.zh.md)

## Summary

Read-only discovery of Host and Client APIs and existing session-owned Cordis Packages. Creator mode combines these tools with [Plugin Manager](../../boot/plugin-manager/README.md), whose installation workflow owns persistent profile changes.

## Table of Contents

- [Usage](#usage)
- [Implementation](#implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="usage"></a>
## Usage

Mount the toolset alongside [the Cordis host runner](../cordis-host-runner/README.md), which provides the inspection registry. Call `cordis_inspect` with `{}` to list providers or `{"query":{"platform":"host","provider":"Tool","method":"listTools"}}` to inspect tools visible to this Agent. Add `input` inside `query` when a method needs arguments. `cordis_inspect_self` reads existing Plugin summaries, version pointers, or an exact Package's source and diagnostics. An explicit `@pluginId` adds read-only context for that Session's definition. The Host `Config` provider pages the live Loader entry directory (`offset`, `limit` up to 100, optional exact plugin `name`; `total` and `nextOffset` bound the walk) with each entry's Loader id, patch-addressable id, and Config status (`schema`, `absent`, `unsupported`, `tree` for group and include carriers, `inactive` for disabled, never imported, or disposed entries), and projects one entry's native Config into a self-contained JSON Schema document beside its `packageDir` when the profile package lookup resolves it. For a package query, `runtime.state` describes the selected version and `plugin.state` describes the plugin as a whole.

The toolset cannot define, activate, stop, or remove dynamic Plugins. Those retired tool names fail through the tool executor. Historical definition and lifecycle cards remain readable; reading a log never recreates its runtime effects. Persistent changes use the installed `cordis-plugin-development` skill and Plugin Manager's authorization path. The [retirement decision](../../../.agents/notes/implemented/simplification/2026-09-22-retire-dynamic-cordis-model-tools.md) records the security and compatibility scope.

<a id="implementation"></a>
## Implementation

The [Host runner](../cordis-host-runner/README.md#client-inspection) owns the providers for its lifetime. Each tool plugin owns only its tools, prompt and reference listener. Profiles that still load `@deepseek-ai/dsh-tool-cordis/host` alongside the runner keep one set of providers. Historical cards for `cordis_inspect_list` and `cordis_inspect_query` remain readable.

<a id="model-experience"></a>
## Model Experience

### Runtime inspection

#### What the model sees

The [two read-only tool schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-cordis), the [inspection guidance](src/prompt.ts), and exact query results. Package source is returned only for an explicit Plugin and Package pair. API declarations describe available interfaces; they do not grant execution authority. Query results include the live entry directory with Config status, or one entry's projected Config JSON Schema. `cordis_inspect_self` accepts a bare plugin ID or its explicit `@pluginId` reference.

#### Token effect

Schemas and guidance enter requests while the plugin is visible. Results append to history; targeted queries avoid unrelated declarations.

#### KV Cache effect

Unchanged schemas and guidance remain prefix-stable. Results append to history, while other plugin changes can alter later tool schemas.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Client queries need a responding page and use the Host runner's [bounded wait and retry policy](../cordis-host-runner/README.md#client-inspection). Inspection cannot invoke service methods, configure plugins, or execute generated code.
- `Config.listConfigs` walks the profile Loader tree only. Agent preset `plugins` lists mount in detached preset trees, so a plugin present only inside a preset declaration is not listed unless the profile tree also mounts it.
- Session-owned dynamic references are process-local and may be unavailable after restart. Inspection neither restores definitions nor executes recorded code.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
