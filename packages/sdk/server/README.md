---
description: "Stdio JSON-RPC server plugin for out-of-process DeepSeek Harness SDK clients"
kind: "package-reference"
---

# @deepseek-ai/dsh-sdk-jsonrpc-server

English | [中文](README.zh.md)

The `jsonrpc` plugin serves newline-delimited JSON-RPC over stdio so out-of-process SDK clients can drive harness agents. [`HarnessSdkJsonRpcServer`](src/server.ts) owns the protocol methods and notifications; the transport and the named wire types live in [`dsh-sdk-protocol`](../protocol/README.md), shared with the client SDKs; [`jsonrpc-demo`](../../examples/jsonrpc-demo/README.md) supplies the surrounding `cordis.yml` application.

## Summary

`dsh-sdk-jsonrpc-server` serves the SDK wire protocol over stdio so out-of-process clients can drive harness agents: it opens one session per `sessionId`, queues user prompts, and streams every session event and agent status transition back to the client. Mount it as the `jsonrpc` plugin in a Loader composition; the surrounding tree supplies everything else — agents, model adapters, persistence, and tools. Stdout carries only JSON-RPC frames, so a deployment must not compose a stdout logger. It answers `shutdown` by disposing the root runtime and exiting 0; the app bin owns EOF and signal exits.

## Table of Contents

- [Wiring](#wiring)
- [Config](#config)
- [stdout is the protocol](#stdout-is-the-protocol)
- [Shutdown and exit semantics](#shutdown-and-exit-semantics)
- [Wire notes](#wire-notes)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="wiring"></a>
## Wiring

`inject: ['agents']`. The server gets or creates one agent per `sessionId`. It forwards subagent completions only when the service-snapshotted lifecycle `local` flag is true; provider names, child ids, and durable lineage never establish locality. A registered adapter wins, an unowned `deepseek-official` route mounts `dsh-llm-deepseek`, and any other unowned provider fails initialization. Other capabilities come from the surrounding `cordis.yml`.

<a id="config"></a>
## Config

`maxTokensAsSuccess` defaults to `false` and affects only the deployment-mapped status on `subagent.finished`; root-session prompts have no prompt-level status. `JsonRpcConfig.input`, `output`, and `exit` are runtime-only transport hooks; production uses process stdio and `process.exit`. The JSON-RPC transport defaults to 1 MiB input lines, 1,000 pending requests, 100 concurrent inbound handlers, and 8 MiB queued output. The server additionally limits live sessions to 1,000, prompt content to 4 MiB and 1,000 content blocks; all bounds are configurable positive integers and reject excess work.

A successful child setup publishes `subagent.started` before its setup events. Each setup event reaches the SDK once, in log order. Setup failure emits neither the child start nor its private events.

<a id="stdout-is-the-protocol"></a>
## stdout is the protocol

Stdout carries only JSON-RPC frames. The deployment must not compose a stdout logger; diagnostics belong on stderr.

<a id="shutdown-and-exit-semantics"></a>
## Shutdown and exit semantics

The plugin answers `shutdown`, flushes the response, disposes the root context so SDK-owned agents, subscriptions, and persistence reach quiescence, then exits with code 0. EOF and signal exits belong to the app bin, which also disposes the root context. Unloading only this plugin stops serving without exiting the process.

Shutdown cancels any model lookup started by initialization and waits for that initialization to settle.

<a id="wire-notes"></a>
## Wire notes

The server validates an explicit `timeZone` on `session/prompt` and `session/query` before opening a Session or routing a native command. An ordinary prompt records its canonical UTC or IANA name in `source.clientTimeZone`. Native commands and prompts without a zone leave the field absent.

`initialize` waits for the Loader to settle when present. It can then wait up to `startupWaitMs` for the MCP manager’s initial connections. The server defaults to zero. The SDK profile sets 5,000 ms. If connections remain pending at the deadline, initialization continues and their tools become available on later prompts. `initialize.serverInfo.name` is the wire-stable `deepseek-harness-sdk-runtime`. An optional positive `initialize.maxTokens` becomes the request output cap of each SDK-created agent and its in-process descendants; invalid values reject initialization, while omission sends no SDK cap and allows the selected adapter or provider route default to apply. `session/prompt` queues one identified user message and immediately returns `{ messageId }`. The server streams committed Session events as `session.event` and every whole-agent lifecycle transition as `session.status`; it does not assign an assistant message or `turn/end` to that prompt. The Session checkpoint policy controls when those events reach storage. Independent requests may enqueue more work on the same session. Persistence roots and persona come from `cordis.yml`.

`session/query` routes one input: content blocks are validated before any session is created, then a first text block naming a supported command definition (matched by definition id, not display name) executes natively through `dsh-commands` while all other input queues as an ordinary prompt. Command execution returns `{ kind: 'command', execution }`, emits `command/run`/`command/done` session events, and ends the query at `session.query.completed`; prompts return `{ kind: 'prompt', messageId }`. Unrecognized slash text stays a literal prompt, argument whitespace is preserved verbatim including Unicode separators, mixed non-image content attached to a recognized command rejects without executing, and native admission honors each definition's image-attachment rules. A first query may open an Agent to resolve its scoped command catalog. If admission fails, the server releases the slot after concurrent admissions settle when the Agent still has an empty log and permits idle release.

Overlapping native commands retain their own invocation and completion id. Follow-up inputs belong to the command that enqueues them. If the Agent becomes idle before claiming them, the notification reports `blocked` for input still queued and `aborted` for withdrawn input. When a turn claims those inputs, the command observes the turn's result and waits for the Agent to finish queued activity before reporting completion. A goal create or resume also observes the goal's automatic rounds, including the closing reply of its terminal round. The completion retains that command's response and finish reason even when another prompt is already queued.

Two opt-in server-to-client flows bridge the runtime's interaction capabilities: `initialize.approvalRequests` forwards `approval/request` calls to the client and fails approvals closed on rejection or transport loss, while `capabilities.userQuestions` forwards `user-question/ask` batches for agents the SDK created directly and emits `user-question.cancelled` when the asker withdraws. Neither applies to unrelated agents in the composition.

`session/resume` accepts a persisted `{ sessionId, permissionMode? }` after initialization and returns `{}` once its Agent is ready. It loads history through `agents.resume()`, repairs an interrupted final turn, and preserves the stored origin and effective directory while applying the initialized model route. It sends no new input. Missing, unreadable, incompatible, or occupied sessions reject without creating a replacement, and an id already owned or still opening rejects as occupied. Prompts for an identity currently being restored wait for that restoration; shutdown drains pending restoration and releases its Agent. Historical events stay in the stored log rather than streaming again as new notifications.

The server validates a supplied permission preset before opening the session and applies it before the Agent accepts work. Omitting `permissionMode` keeps the saved selection. With [agent presets](../../bundle/sdk-preset/README.md), restoration mounts the session’s selected tools and instructions before publishing the Agent. Direct subagent restoration requires its root session.

`session/wait` observes an existing SDK-owned session through managed descendant completion and any resulting root turns. It rejects unknown or retired roots, never creates a session, and responds after the root stays idle across the descendant check. Idle children with parked inbox messages remain resident but do not delay this response; later waking input can resume them. Session notifications emitted before completion precede the response on the stdio transport. A live Agent failure stays associated with that exact session until a later committed `turn/end` accounts for the outcome; otherwise the wait rejects, including when the failure preceded the wait request. Errors already represented by a terminal remain in Session events, and later successful activity clears an earlier live failure.

<a id="model-experience"></a>
## Model Experience

### SDK user message

#### What the model sees

For each accepted `session/prompt`, text and durable content references enter one user message verbatim. The attachment store validates and commits the entire inline `SdkEncodedImageBlock` batch before the first prompt opens its Session. The session log keeps content-addressed references for these images. System prompts and tool schemas come from the composed plugins.

#### Token effect

Data-dependent user-message tokens enter retained session history and are resent on later turns until another package compacts them. The JSON-RPC frames, session notifications, and server bookkeeping add zero model-context tokens.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

- **The wire has no per-session close or prompt-cancel method** — retained SDK sessions remain live until process shutdown.
- **There is no per-prompt result** — `MessageId` identifies inbox admission only; clients that own an automation interval must define and observe that interval themselves.
- **stdout purity is deployment-enforced** — a surrounding config can still load a stdout logger and corrupt the JSON-RPC channel; this plugin does not inspect or veto sibling loggers.
- **Automatic adapter mounting is DeepSeek-specific** — `initialize` can reuse any pre-registered model adapter, but its only fallback mounts `dsh-llm-deepseek`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
