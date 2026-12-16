---
description: "Automation-only Agent Client Protocol server for driving DeepSeek Harness agents over JSON-RPC stdio"
kind: "package-reference"
---

# @deepseek-ai/dsh-acp

English | [中文](README.zh.md)

Automation-only [Agent Client Protocol](https://agentclientprotocol.com) server over JSON-RPC stdio. Programmatic clients create, list, resume, configure, and close harness sessions, send text/image prompts, mount session-scoped MCP servers, collect committed assistant text/images, resolve one-shot permission requests by policy, and cancel work. The primary in-repository client is [`dsh-subagent-acp`](../../subagent/subagent-acp/README.md).

This package is a transport adapter, not a UI integration or a capability seam. It omits editor navigation, transcript replay, commands, modes, configuration pickers, elicitation, plans, titles, and custom tool presentation. Interactive rendering and human questions belong to the Web host and client modules.

## Summary

`dsh-acp` lets trusted programs automate persistent DeepSeek Harness agents through the standard [ACP](https://agentclientprotocol.com): create or resume sessions, select a model and reasoning effort, attach MCP servers, submit or cancel work, receive semantic updates, and close sessions independently. Choose it for out-of-process subagents, test runners, and scripted controllers; it intentionally omits DSH-specific presentation data and interactive UI features. Persistence supports listing, resuming, and closing sessions across process restarts, but deletion, forks, transcript replay, and additional directories are unsupported. Run `pnpm dsh --profile acp` to start the server; use `dsh-subagent-acp` as the repository client.

## Table of Contents

- [Plugin](#plugin)
- [Protocol contract](#protocol-contract)
- [Lifecycle](#lifecycle)
- [Running](#running)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="plugin"></a>
## Plugin

`apply(ctx, config)` builds a typed ACP `agent()` app, connects it to stdin/stdout, and drives `ctx.agents`. Stdout is reserved for protocol frames.

| Config | Default | Meaning |
|---|---|---|
| `provider` | — | Initial provider route for every created agent. |
| `model` | — | Initial model for every created agent. |

Both fields are optional so another agent/request listener may supply the target. The runnable ACP composition requires both.

<a id="protocol-contract"></a>
## Protocol contract

| Method | Behavior |
|---|---|
| `initialize` | Negotiates the supported version and advertises HTTP MCP mounting, session close/list/resume, and model configuration. Image prompts are advertised only when a durable attachment store is mounted and the configured exact provider/model resolves with explicit image input; audio and embedded context stay false. Editor, terminal, and filesystem capabilities are not advertised. |
| `authenticate` | No-op because the server advertises no authentication methods. |
| `session/new` | Creates a fresh agent with an absolute primary `cwd`; empty `additionalDirectories` is required, while stdio and HTTP `mcpServers` are validated and mounted in the session scope. |
| `session/list` | Lists persisted primary sessions that are not active, activating, or subagent-owned. An optional absolute `cwd` filters results, and an opaque cursor provides bounded newest-first pages. |
| `session/resume` | Restores a persisted primary session after checking that it is not active, its `cwd` matches, and the requested MCP declarations are valid. History remains durable and is available to subsequent prompts without replaying updates to the client. |
| `session/set_config_option` | Changes the session's model or reasoning-effort selection for later turns and returns the complete current option state. Reselecting the current model keeps its reasoning effort. Invalid or unavailable selections reject as invalid parameters. |
| `session/close` | Cancels and disposes one active session while retaining its durable history for a later `session/resume`. |
| `session/prompt` | Preserves ordered text and supported inline image blocks, renders resource links as bracketed textual references, and rejects audio, embedded resources, malformed/empty input, or an image when capability was not advertised. It validates the whole image batch and rechecks the session's latest exact route before any save, commits every image before the user event, permits one in-flight request per session, and waits for admission plus, once queued, whole-Agent idle and ordered output delivery. Normal quiescence reports `end_turn`. A correlated token-limit ending reports `max_tokens`. Explicit ACP cancellation, disposal, or a discarded admission reports `cancelled`. |
| `session/cancel` | Marks and aborts any in-progress admission without cancelling or waiting for unrelated Agent work; once this prompt has entered the Agent inbox, it cancels the addressed Agent and waits for the owned interval to quiesce. No late user message is published and the prompt settles as `cancelled`. With no in-flight prompt it cancels autonomous work; unknown ids are no-ops. |
| `session/update` | Projects committed content blocks in order as `agent_message_chunk` and `agent_thought_chunk`. Committed tool calls and results produce `tool_call` and `tool_call_update`. If a tool result block fails to convert, the bridge logs the error and skips that block. The update still reports the tool’s final status. Available context occupancy produces `usage_update`. Model catalog changes produce `config_option_update`. Images are re-read and verified for inline delivery. |
| `session/request_permission` | Offers one-shot allow/reject choices for bridge-owned approval requests carrying a tool call id. Clients may answer automatically. |

Resume looks up the requested Session header by ID. Each list request resolves repeated directory paths once for that page while observing the current saved headers.

One connection may own several sessions. The bridge keys records by branded session id and checks exact agent identity before routing events or permission requests. Each session has an independent prompt slot, workspace, cancellation path, and disposer.

Committed-message output intentionally trades token-by-token latency for a clean automation result. Uncommitted provider chunks and retry attempts cannot leak partial text or images; committed reasoning and tool activity come from the same Session log as assistant messages. Per-session delivery is serialized because attachment reads are asynchronous, and a missing or corrupt committed image fails the prompt response instead of emitting a placeholder.

<a id="lifecycle"></a>
## Lifecycle

When a prompt ends before step admission, ACP withdraws only its returned message and pending model selection. A subsequent prompt cannot replay that failed request.

For a new session the filesystem service resolves the requested working directory to the process path before the Agent opens. Restoring a saved session preserves its directory history.

If admission rejects without an error value, the bridge reports that the prompt was not queued and releases the slot for a retry.

Client disconnect and Cordis disposal share one memoized teardown. The bridge first rejects new sessions and prompts, cancels and quiesces prompt admission, agent activity, and ordered output delivery, then drains continuable descendants only below this connection's exact owned Agents before disposing those handles in parallel and awaiting every result before reporting any failure. Other frontends sharing the Context retain their continuable forests and admission. An ACP-only plugin reload therefore leaves no orphan agent.

Initialization passes connection cancellation into its model capability lookup. Closing a Session cancels its wait for model configuration options. The registered model adapter owns the catalog reads that have already started.

ACP requires each prompt response to carry a `stopReason`, but the bridge does not claim a prompt-specific turn outcome. The operation interval starts when the prompt enters the Agent inbox and ends after admission, whole-Agent idle, and ordered output delivery all quiesce; failures from unrelated Agent work before that inbox receipt are not attributed to the prompt. Committed assistant messages stream across the owned interval, and steering or injected work may contribute before idle. Settlement precedence is explicit cancellation, output-delivery failure, interval-wide Agent failure, then the correlated turn ending. Token-limit endings settle as `max_tokens`. A correlated model error rejects at the same point.

<a id="running"></a>
## Running

`pnpm --dir /path/to/deepseek-harness run demo:acp` boots the repository's automation server composition. A parent harness can spawn it through [`@deepseek-ai/dsh-subagent-acp`](../../subagent/subagent-acp/README.md); other ACP clients need only the core methods above.

<a id="model-experience"></a>
## Model Experience

### Prompt content

#### What the model sees

`session/prompt` preserves text and image order in one user message: adjacent text concatenates, and a resource link appears as a bracketed `[resource_link name=… uri=…]` reference the model may open with its own tools. Inline image base64 is discarded after batch admission, so the durable message contains only verified attachment references. Protocol metadata, client capabilities, permission choices, and session ids never enter the model request.

#### Token effect

Prompt content, tool calls/results, and durable image references remain in that session until compaction. Concurrent sessions retain independent contexts.

#### KV Cache effect

Append-only while the selected route and assembled prefix stay unchanged. A model change starts the next ACP turn on the new route.

### Permission decisions

#### What the model sees

Nothing directly. The owning tool records its allowed, rejected, cancelled, or unavailable outcome through the normal tool-result path.

#### Token effect

Only the owning tool result contributes tokens.

#### KV Cache effect

Append-only through the owning tool result.

## Known Limitations and Deferred Work

- **No load, delete, or fork method** — persisted primary sessions use the standard `session/list`, `session/resume`, and `session/close` controls; ACP `load`, deletion, and unstable fork operations are not implemented.
- **Raster images and one workspace only** — image prompts require a durable store plus an exact route that declares image input; only PNG, JPEG, WebP, and GIF are accepted. Audio, embedded resources, and non-empty additional directories reject; resource links flatten to textual references rather than fetched content. Session MCP mounts are limited to ACP stdio and Streamable HTTP declarations.
- **Committed answers only** — live progress, reasoning, tool activity, plans, titles, and usage stay off the wire.
- **Connection-owned lifetime** — one connection releases all of its active sessions during teardown; `session/close` is available while the connection is open.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
