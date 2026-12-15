---
description: "Read-only Cordis API discovery for models, Host and Client runners, and browser controls."
kind: "package-group"
---

# extensions/ — Cordis API discovery and runners

English | [中文](README.zh.md)

Models can discover the live Cordis API with read-only inspection tools. Programmatic and browser consumers use separate runners. The group keeps both browser packages alongside the Host packages and compiles them separately. See the [toolset Agent Note](../../.agents/notes/implemented/feature/2026-07-08-self-referential-cordis-toolset.md).

| Package | Role | ctx key |
|---|---|---|
| [`tool-cordis/`](tool-cordis/README.md) | Model-facing read-only API discovery with `cordis_inspect_list`, `cordis_inspect_query` and `cordis_inspect_self` | registers on `ctx.tools` |
| [`cordis-host-runner/`](cordis-host-runner/README.md) | Definition registry, the `node:vm` sandbox for host halves, and the request-run round trip | provides `ctx.dynamicCordisRunner` |
| [`cordis-client-runner/`](cordis-client-runner/README.md) | Browser half of a dual-half package: evaluates the definition into a live browser plugin and answers the run request | client face; provides the browser `ctx.dynamicCordisRunner` |
| [`ui-cordis/`](ui-cordis/README.md) | Browser surfaces: the frame-wide panel that operates every definition, and the read-only define card | client face; registers slots |

The [extensions subsystem page](../../docs/subsystems/extensions.md) records the generated `ctx.cordisInspect` and `ctx.dynamicCordisRunner` service API.

## Summary

The extensions group provides read-only runtime API discovery for agents, process-local runners for programmatic and browser consumers, and historical generated-plugin cards. Creator mode installs persistent plugins through [Plugin Manager](../boot/plugin-manager/README.md). Choose a child package for inspection, Host execution, Client execution, or browser controls.
