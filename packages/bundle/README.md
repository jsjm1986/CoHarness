---
description: "Profile bundles: npm packages whose manifest declares `\"dsh\": { \"bundle\": { \"patch\": \"./cordis.patch.yml\" } }`, making them installable patch layers for `dsh --profile` compositions (profile contract). A bundle's substance is its patch list; some also ship runtime glue plugins their patch mounts."
kind: "package-group"
---

# bundle/ — profile plugin bundles

English | [中文](README.zh.md)

Profile bundles: npm packages whose manifest declares `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`, making them installable patch layers for `dsh --profile` compositions ([profile contract](../boot/app-boot/README.md#profiles)). A bundle's substance is its patch list; some also ship runtime glue plugins their patch mounts.

The manifest declaration, not this directory, defines Bundle identity. Domain packages can carry their own optional Profile layer; the [Codex and Claude Code subagent packages](../subagent/README.md) are directly installable examples.

| Package | Role | ctx key |
|---|---|---|
| [`base/`](base/README.md) | Shared first layer for `web`, `headless`, `acp` and `sdk` | — (patch only) |
| [`web-app/`](web-app/README.md) | Browser surface: web patch layer + runtime glue plugin | mounts rows |
| [`headless/`](headless/README.md) | Direct one-shot task mode over base, with no Host or Web layer | mounts `headless-runner` |
| [`acp-app/`](acp-app/README.md) | ACP stdio application over `base` | — |
| [`sdk-app/`](sdk-app/README.md) | SDK stdio application over `base` | — |
| [`sdk-preset/`](sdk-preset/README.md) | SDK agent presets over `base` and `sdk-app` | — |
| [`sdk-minimal/`](sdk-minimal/README.md) | Standalone configuration for `sdk-minimal` | — |

In-box bundles resolve from the dsh installation; out-of-tree bundles install into a profile through `dsh plugin --profile <name> add <package>`.

## Summary

This group maps the installable patch layers used by `dsh --profile`. Each package declares `dsh.bundle.patch`; the launcher stacks those patch documents to assemble a named profile. The `web`, `headless`, `acp`, and `sdk` profiles build on `dsh-base`, while `sdk-minimal` supplies its complete tree in one bundle. Domain packages can declare additional layers outside this directory.
