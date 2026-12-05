# Agent Note: Bind external command executions to their owners

Status: implemented

English | [中文](2026-12-01-external-command-ownership.zh.md)

## Problem

Hook commands can run in a Session whose sandbox differs from the deployment default. Their captured output can be incomplete after cancellation, a timeout or a stream limit. MCP stdio connection attempts resolve templates afresh, while their process owner persists across attempts.

## Decision

Hook bridges supply the owning Session to the shared runner. The runner resolves its policy through the configured shell's sandbox provider and records an execution failure when the command cannot supply a complete result. Failure records provide no permission decision or model context.

The MCP process owner retains native process ownership and deadlines across attempts. Discovery and serving processes use the same attempt's resolved command, arguments, environment and working directory. The process owner confirms termination before the stdio transport publishes closure. Stdio processes with template expansion enabled drain stderr privately because upstream programs control its contents.

Bridge disposal joins active turn hook commands and detached continuations. A one-shot MCP probe releases its temporary process owner after confirmed exit.

Hook bridges check recovery approval before evaluating matchers and before running a matched command. One hook point has a shared regex budget. Claude path variables travel through the process environment so their values keep the selected shell's data semantics. Stop hooks observe whether the same turn is a continuation, with an explicit bound on the number of extra model steps.

Gateway selects built-in Windows control executables from the operating system's `SystemRoot`. The ordinary subprocess provider preserves Windows executable search for work requested by the caller.

Shell executors retain pending argv preparation even after a foreground deadline returns. Executor disposal cancels and joins preparation. Started processes retain their subprocess owner across executor reloads. Persistent-shell tools release their Agent cache effects when the corresponding shell closes, while the terminal registry retains the mode fence for any sessions that survive backend reload.

## Alternatives considered

**Keep launch data in the process owner.** This binds the command before credential resolution and would also retain old values after rotation.

**Redact stderr as each chunk arrives.** A credential can span chunks and appear in a program-specific encoding. Private draining preserves subprocess progress without publishing the byte stream.

## Consequences

Hook failures retain their execution status in the existing Session record. MCP startup and cleanup diagnostics retain their structured status and the credential binding's redaction rules.
