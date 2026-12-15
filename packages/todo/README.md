---
description: "The model-facing todo capability. It is a single **product** package because one agent session owns the list; there is no replaceable provider contract."
kind: "package-group"
---

# todo/ — todo / planning capability family

English | [中文](README.zh.md)

The model-facing todo capability. It is a single **product** package because one agent session owns the list; there is no replaceable provider contract.

| Package | Role | ctx key |
|---|---|---|
| [`tool-todo/`](tool-todo/README.md) | Stores and exposes the session's todo list. | (registers on `ctx.tools`) |

The child README owns the tool, persistence, and rendering contract.

The event payload is documented on [docs/subsystems/session.md](../../docs/subsystems/session.md).

## Summary

Agents use `todo_write` to add tasks, mark work in progress and check off completed tasks. Each update replaces the current list for the session. The latest list remains visible when the turn ends and when the session reopens. Starting the next turn clears it. Interactive hosts display the list. This package provides the tool and leaves presentation to the host.
