---
description: "TypeScript client SDK for driving a DeepSeek Harness runtime subprocess over stdio JSON-RPC: the DeepSeekHarness high-level turns API and the lower-level HarnessClient"
kind: "package-library"
---

# @deepseek-ai/dsh-sdk-client

English | [中文](README.zh.md)

The TypeScript client SDK for driving a DeepSeek Harness runtime as a subprocess over stdio JSON-RPC — the design twin of the [Python SDK](../../../python/README.md) (`deepseek-harness-sdk`), sharing the same runtime peer, protocol, and layering: `DeepSeekHarness` is the high-level owned-run API, `HarnessClient` the lower-level protocol client. The package root enumerates the consumer interface: the two client layers, caller-facing types, and `JsonRpcResponseError`; source modules, normalization helpers, and subscription-delivery machinery are not consumer imports. A pure library: it registers nothing on a Cordis context; the runtime process it spawns is a complete harness whose composition its own `cordis.yml` decides.

The public launch options select `dshBin`, a runtime `profile` (default `sdk`), ordered `patches`, and `dshHome`. Without `dshBin`, the client resolves the same-version `@deepseek-ai/dsh` package; an unbuilt checkout uses its declared source launcher. The [`dsh-subagent-dsh-sdk`](../../subagent/subagent-dsh-sdk/README.md) backend uses the same options. Python additionally resolves its platform executable distribution.

## Summary

`dsh-sdk-client` lets TypeScript programs start and drive a complete DeepSeek Harness runtime over stdio JSON-RPC. Use `DeepSeekHarness` to open sessions, send text or image prompts, collect event and notification streams, and obtain the last committed assistant response when the runtime becomes idle; use `HarnessClient` for direct protocol requests and subscriptions. Callers may provide `dshBin`; otherwise the client resolves the same-version `@deepseek-ai/dsh` executable. The client owns the subprocess across runs, exposes typed transport and protocol failures, and reaps it on `close()` or `await using`. It is suitable when the caller can choose the runtime profile and launch settings.

## Table of Contents

- [DeepSeekHarness](#deepseekharness)
- [HarnessClient](#harnessclient)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="deepseekharness"></a>
## DeepSeekHarness

Call `session.run(input, { timeZone: "Asia/Singapore" })` to report the user’s zone for one prompt. `harness.run` accepts the same option and `client.prompt` takes it in the third argument. The SDK sends no zone by default and does not reuse an earlier value.

```ts
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'

await using harness = new DeepSeekHarness({
  profile: 'sdk',
  dshHome: './.harness',
  provider: 'deepseek-official',
  model: 'deepseek-v4-flash',
  maxTokens: 49_152,
})
const result = await harness.run('say hi')
console.log(result.finalResponse)
```

The subprocess starts lazily on first use and stays owned by the instance across `run()` calls; `close()` (or `await using`) is required so the child is always reaped. `start()` memoizes the `initialize` handshake (the workspace cwd — resolved absolute before it crosses the wire — plus the provider/model route and optional positive `maxTokens` output cap); a failed handshake reaps the runtime and swaps in a fresh client, so a later call retries with a new subprocess (until `close()`, which is terminal). The cap applies to each root-agent request and is inherited by in-process descendants; compaction plugins own their separate summary limits. `session(id?)` opens a named or fresh session handle.

`await harness.resumeSession(savedId)` restores a persisted session from the configured `dshHome` and returns a `HarnessSession` ready for `run()`. Save the original session id and reuse its home and workspace. Restoration preserves conversation history and its directory, repairs an interrupted final turn, and sends no new input. Missing, unreadable, incompatible, or occupied sessions reject without creating a replacement. `session(id)` remains a lazy handle for an in-process session; it does not request persisted restoration. Shell, browser, and other external processes are not restored by this API.

To change permissions before any restored work runs, pass `await harness.resumeSession(savedId, { permissionMode: "read-only" })`. Omit the option to preserve the saved permission preset. Use `profile: "sdk-preset"` for [per-session tools and instructions](../../bundle/sdk-preset/README.md).

`run(input, { sessionId?, onNotification? })` accepts text or `SdkPromptContentBlock[]` and routes both through `session/query`. Text whose first block opens with a registered command executes it natively and returns its command result at `session.query.completed`; other input owns one activity interval — it queues the prompt, waits until its `MessageId` appears in an `agent/inbox/spliced` notification confirming inbox admission, then collects through the next whole-agent `idle`. The Session checkpoint policy controls when an admitted prompt reaches storage. Both paths return `RunResult { sessionId, finalResponse, finishReason, events, notifications }`. `finalResponse` is the last committed root-session assistant text in that interval, not a response causally assigned to the prompt; steering, injected context, and other queued work may contribute before idle. `events` contains root-session events, while `notifications` also contains descendants discovered from `subagent.started`, all in wire order. A command completion without its matching `command/run`/`command/done` lifecycle raises `SdkProtocolError`; routing, transport loss, timeout, and protocol violations reject without retrying as prompts, while model outcomes remain observable in the event stream without being attributed to one input. For literal slash text, `HarnessClient.prompt()` still queues an ordinary prompt.

<a id="harnessclient"></a>
## HarnessClient

The protocol client under the owned-run API: explicit `start()`/`initialize()`/`prompt()`/`request()`/`close()`, plus notification subscriptions. `prompt()` returns the queued message id as soon as the runtime accepts it; it never waits for agent activity. `onRequest(handler)` answers runtime-to-client requests such as `approval/request` when the initialize handshake opts in with `approvalRequests: true` — the handler must be installed after `start()` and cannot be added after `close()`; a throwing handler fails the approval closed. `onUserQuestion` (launch option) answers `user-question/ask` batches, advertises `capabilities.userQuestions` at initialize, and aborts pending questions on cancellation, disconnect, or close. `resumeSession(sessionId)` restores a persisted session in the running runtime and resolves once its Agent is ready. `subscribe(filter?)` returns a `NotificationSubscription` (awaitable `next()`, non-blocking `tryNext()`, async iteration); `subscribeSessionTree(id)` scopes to one session and the descendants discovered from `subagent.started` lineage edges — the runtime notifies for every session in its context, and scoping is client-side, exactly like the Python SDK. `subagent.finished` releases the relationship only if the child still belongs to the parent named in the notification. `maxSessionRelationships` bounds active ancestry independently of `maxNotificationQueue`; its default is 10000. Exceeding it fails notification delivery with `TransportClosedError` instead of evicting active ancestors. A filter that closes its subscription prevents that frame from being delivered to it. Task-owning consumers can subscribe before `prompt()`, then call `request('session/wait', { sessionId })` and drain queued notifications with `tryNext()`; this waits for managed descendants and their root summary turns, while `HarnessSession.run()` retains its next-idle interval. `validatedSessionEvent()` validates the event envelope and the assistant/turn fields consumed by SDK readers before they enter an output fold. Error surfaces are typed and exported from this package: `JsonRpcResponseError` (wire error response, code/data preserved), `RequestTimeoutError` (a configured bound elapsed), `SdkProtocolError` (a response outside the documented protocol), `TransportClosedError` (the runtime is gone — message carries the exit code and a bounded stderr tail).

`close()` requests protocol `shutdown` (bounded by `shutdownTimeoutMs`, default 1000 ms), then walks a stdin-EOF → SIGTERM → SIGKILL ladder (`disposeEofGraceMs` default 6000, `disposeGraceMs` default 3000) until the process has actually exited. The ladder is private to this client: it runs outside any harness context, so it cannot ride the [`dsh-subprocess`](../../subprocess/README.md) service — the seam's documented exception for SDK-managed transports. The first call permanently refuses new work. Pending or successful calls share cleanup; a rejected attempt retains its child and may be retried. Only confirmed process exit completes teardown.

Active subscriptions receive trailing stdout frames through stdio close, including completion events read after the child exits. An explicit `close()` gives the remaining streams up to `disposeGraceMs` to drain after process exit. When the transport ends, subscribers drain delivered frames and pending runs without a terminal result reject with `TransportClosedError`, even if the runtime process remains alive.

`HarnessClientOptions.env` replaces the child environment entirely when given (`undefined` inherits the parent's); callers own credential policy — `scrubbedParentEnv` from `dsh-subprocess` is the shared scrub base for isolation-minded launches. Selecting a different `dshHome` removes an inherited `DSH_MANAGED_DATA_MANIFEST`, so an independent child does not claim files in its parent's backup inventory. A same-home launch retains it; an explicit complete `env` may name the child's own inventory.

The client exposes the transport's line, pending-request, inbound-concurrency, output, and per-subscription notification-queue limits; each defaults to the protocol bounds and rejects non-positive values. Timeout and teardown grace values must be positive safe integer milliseconds no greater than Node's 2,147,483,647 ms timer limit. High-level `HarnessSession.run()` calls for the same session id are serialized, while different session ids may progress concurrently.

<a id="model-experience"></a>
## Model Experience

None, as this is a client-process library; model-facing behavior lives in the spawned runtime's composed plugins.

#### KV Cache effect

None in the client process. Profile, patch, provider, model, and history choices determine cache reuse in the child.

## Known Limitations and Deferred Work

- **Explicit module versions** — default resolution checks the installed `dsh` and SDK package versions; an explicit `dshBin` requires the caller to supply a compatible runtime.
- **No mid-turn cancel** — the wire has no prompt-cancel method; abandoning a turn means closing the runtime (see the protocol's [Known Limitations](../protocol/README.md)).
- **No per-prompt result or cancel** — low-level `prompt()` returns only an enqueue receipt; high-level `run()` owns receipt-to-idle collection, and abandoning it means closing the runtime.
- **Client→server notifications and server→client requests are unimplemented** on both wire ends; the transport carries them for future approval flows.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
