---
description: "One-shot Codex subagent provider over the official app-server protocol"
kind: "package-bundle"
---

# @deepseek-ai/dsh-subagent-codex

English | [中文](README.zh.md)

This package registers a Profile-named Codex subagent provider whose default name is `codex`. Each accepted run starts the official package-local Codex wrapper with `app-server --stdio` in the delegating Session's workspace, creates one ephemeral Codex thread, submits one self-contained text task, and returns either the selected final answer or a separate safe failure diagnostic through the shared [`dsh-subagent`](../subagent/README.md) result contract.

## Summary

Install `@deepseek-ai/dsh-subagent-codex` into a Profile when delegated work should run in a genuine, unattended Codex session in the parent Session's workspace. Each one-shot delegation uses a fresh isolated Codex thread for one self-contained text task and returns only its final answer or a safe failure diagnostic. Independent runs retain native Codex configuration and authentication; managed runs use the parent model route, while `permissionMode` selects the non-interactive approval and sandbox behavior. The Bundle supplies a compatible native Codex payload, but it exposes no model capability until a delegation tool is configured.

## Table of Contents

- [Start and ownership](#start-and-ownership)
- [Capabilities and context](#capabilities-and-context)
- [Configuration](#configuration)
- [Persistent members](#persistent-members)
- [Product compatibility and evidence](#product-compatibility-and-evidence)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="start-and-ownership"></a>
## Start and ownership

A one-shot task needs at least one nonblank text block. Non-text blocks are rejected separately. The completion status must be a string from the supported status list.

`start(request)` accepts only a non-empty sequence of text blocks and derives the child cwd from the parent Session. It then spawns the fixed command through [`dsh-subprocess`](../../subprocess/subprocess/README.md), performs `initialize` → `initialized`, maps the Profile-selected mode into official `thread/start` approval/reviewer/sandbox fields beside `{ cwd, ephemeral: true }`, and publishes the run only after Codex returns a valid ephemeral thread. A failure or cancellation before publication closes the wire, terminates the managed process tree, waits for it to exit, and rejects `start()`. Non-cancellation rejections expose only the fixed `initialize` or `thread-start` stage plus an already observed process outcome; raw product and Host errors remain on internal cause chains.

The published `run.result` starts exactly one turn. It accepts only notifications for that run's thread and turn, then waits for the authoritative `turn/completed` terminal notification. The latest `agentMessage` with `phase: "final_answer"` wins; when Codex emits no explicit final phase, the latest message with `phase: null` is the compatibility fallback. Commentary never replaces either answer, and a successful turn with no nonblank answer settles as an error.

For command and file approvals, the unattended provider selects a non-approval decision offered by the request, preferring `cancel`; the stable 0.153.4 request shape without an offered-decision list falls back to `decline`. It answers permission requests with an empty turn-scoped permission set, answers user-input requests with no answers, and declines MCP elicitation. A request with no legal unattended response, or any unknown server request, fails the run. The wire records only the effective mode, request category, decision, and fixed safe reason. It also recognizes declined command/file items and `sandboxError` terminals. Codex 0.153.4 writes some early `never` rejections and sandbox violations only to structured stderr, so the Provider pipes stderr, forwards it unchanged to the host, and matches two fixed signatures in a bounded per-run tail; raw stderr never enters the diagnostic.

Local cancellation wins the result race and maps to `aborted`. For failed turns, the diagnostic preserves all eleven string and five object variants in the Codex 0.153.4 `codexErrorInfo` union; the four connection/stream variants retain a numeric `httpStatusCode` when supplied, while `activeTurnNotSteerable` does not expose `turnKind`. The diagnostic also names `turn-start`, `turn`, or `process`, independently includes available exit code and signal, and uses `unknown` for unrecognized or malformed values without copying raw fields. `contextWindowExceeded` remains `max-tokens`; every other remote interruption or failure remains `error`, and the provider produces no `refusal`. A contributing permission decision follows the structured failure line. Successful and locally cancelled runs omit both facts.

`dispose()` is idempotent: it requests a best-effort `turn/interrupt` with both current ids when they are known, closes the JSON-RPC wire, ends stdin, invokes the shared process-tree termination escalation, waits for whole-tree exit, and detaches the stderr observer. Independent cleanup rejection uses the fixed `teardown` stage and any available process outcome. When startup and rollback both fail, the top-level aggregate message preserves both safe stage lines while the raw failures remain internal.

<a id="capabilities-and-context"></a>
## Capabilities and context

The provider advertises no optional start-time capabilities and reports `inheritsParentContext: false`. Codex receives the standalone text task and the parent Session cwd, but not the parent conversation, persona, tool filter, depth policy, or structured-output contract. Native thread and turn ids route the app-server exchange for this run. Managed inference records its native model input as described below.

<a id="configuration"></a>
## Configuration

| Key | Default | Meaning |
|---|---|---|
| `providerName` | `codex` | Non-empty registry name on `ctx.subagents`; each mounted instance needs a unique value. |
| `modelProvider` | parent selected route in managed runs | Registered parent Responses route; setting it explicitly enables managed inference. |
| `model` | parent selected model in managed runs | Model on that registered route; independent runs inherit native settings when omitted. |
| `modelRequestBytes` | `8388608` | Maximum child request bytes. |
| `modelResponseBytes` | `67108864` | Maximum provider response bytes. |
| `modelRequestTimeoutMs` | `120000` | Authenticated HTTP body deadline; expiry returns `504 TIMEOUT` before model admission. At most `MAX_TIMER_DELAY_MS`. |
| `modelPendingRequests` | `32` | Positive per-run bound on connections and pending requests. |
| `env` | `{}` | Explicit child environment layered over the subprocess seam's credential-scrubbed parent environment. |
| `permissionMode` | `never` | Native non-interactive approval and sandbox mode fixed for every thread from this Provider instance. |
| `disposeGraceMs` | `3000` | Positive finite grace in milliseconds, no greater than [`MAX_TIMER_DELAY_MS`](../../util/timeout/README.md), between the shared process-tree owner's termination tiers; disposal then waits for whole-tree exit. |
| `stateDir` | `~/.dsh/external-members` | Directory holding instance-specific binding stores; `codex.jsonl` belongs to the default instance. Used only by persistent members. |
| `memberCwd` | member Session cwd | Workspace override for persistent members, validated on their execution target. |
| `remoteCommand` | `codex` | Preinstalled program resolved inside an SSH target; local execution keeps the bundled program. |

Managed runs send every native Responses request through the initiating Agent’s registered model adapter. Parents with execution authority alone also use this route. Each request records `subagent/codex-model-request` before its durable checkpoint, obtains a separate parent permit and rechecks parent plus registration policy after queue and credential waits. Model capability lookup also rechecks retained policy before listener startup. Replacing or withdrawing either retained resource owner refuses further model requests; start a new child after restoring admission. Parent execution scope retains Session and actor attribution. Only a private loopback credential reaches the child; upstream credentials stay in the parent. Native WebSocket inference and internal request retries are disabled. Unsupported routes refuse execution. Malformed JSON and substituted request fields return `400 INVALID_REQUEST`; unexpected parent failures return `502 SERVER` with a fixed safe message. A failed Session durability checkpoint prevents upstream dispatch. See the [model-control decision](../../../.agents/notes/implemented/architecture/2026-10-25-external-runtime-model-control.md).

Managed SSH runs use the initiating Agent’s standing SSH connection to forward a remote loopback port to that same parent model listener. The remote program receives the temporary bridge credential and the preinstalled `remoteCommand`; upstream authentication stays on the Harness host. The server must permit remote TCP forwarding. Missing realm connections or denied forwarding refuse startup. Connection disposal drains model requests before releasing their SSH forwarding owner; the [SSH package](../../ssh/ssh/README.md) defines cancellation and failure handling.

<a id="persistent-members"></a>
## Persistent members

A Codex member route is an orchestration, so the outer turn holds no model permit and is not billed as a native model. Before publication, its binding store pins native authentication or the exact managed provider and model, inheriting the initiating parent selection when omitted. Later turns and cold resumes retain that selection even when parent or instance settings change. A member delegating through the same provider instance inherits its saved upstream when `modelProvider` or `model` is omitted; explicit instance settings override the corresponding value for the new delegation. Each native request is logged and metered under the actual member Session and captured actor. Recovery only reads rollouts and opens no model listener or process. Legacy bindings without model selection remain intact and require a new member.

SSH uses the target’s `remoteCommand`, without sending Host Node or package paths. A pending remote turn cannot be proven from a Host rollout, so it remains unknown and is not automatically resent; later explicit prompts still use the remote durable thread.

Each call resolves its workspace and subprocess provider through the actual member Session. An SSH Session requires filesystem and subprocess providers in the same standing realm; missing providers refuse execution without Host fallback. Before first launch, the binding store pins the canonical cwd and execution target and rejects changes after restart. Corrupt or unreadable records cannot become new members. Legacy bindings without target evidence remain intact and require a new member before execution.

A missing or unreadable local rollout leaves an issued prompt’s outcome unknown. It does not prove non-delivery and cannot authorize automatic resending.

The default `codex` instance keeps its existing model route and `codex.jsonl` store. Other names receive separate deterministic routes and files derived from the full provider name. Names remain distinct on case-insensitive filesystems; removing one instance releases only its route. Renaming an instance changes its persistent identity and does not adopt another instance's bindings.

This provider’s persistent member route follows the active `llm` service, including service replacement. `ctx.subagents.startContinuable` and the Team roster can start its members while the route is available. A member child is an ordinary in-process Agent owned by the continuation manager (durable identity, inbox, persistence, restart); this package contributes only the model route: every member model call spawns `codex app-server --stdio`, attaches to the member's durable thread (`thread/resume` when bound, `thread/start` with `ephemeral: false` on the first turn), issues one turn, and disposes the process.

The binding store records the child ↔ thread mapping, pending prompt, acknowledged turn id, and consumed cursor. Recovery requires one start for that id, the exact prompt, a final answer and a successful completion with the same text, in that order. The prompt can appear once as a user event and once as a response item. Only string-valued input text blocks contribute to the match. Repeated entries in the same format, malformed blocks, missing evidence and failed turns leave the outcome unknown. The adapter never automatically resends the prompt. Healthy members still resume their durable thread. Without `llm`, continuable starts reject `UNSUPPORTED_CAPABILITY`.

| `permissionMode` value | `thread/start` fields | Native behavior |
|---|---|---|
| `never` | `approvalPolicy: never`; sandbox omitted | Never ask for approval; execution failures return to the model under the native sandbox. |
| `approve-for-me` | `approvalPolicy: on-request`, `approvalsReviewer: auto_review`, `sandbox: workspace-write` | Route permission requests through Codex automatic review without a human. |
| `dangerously-bypass-approvals-and-sandbox` | `approvalPolicy: never`, `sandbox: danger-full-access` | Skip approval and sandbox enforcement; this value must be selected explicitly. |

Production resolves the `codex` bin declared by its pinned `@openai/codex@0.153.4` dependency and launches that JavaScript wrapper with the current Node executable. The wrapper selects the matching native platform payload; the provider neither inspects nor falls back to a host `codex` on `PATH`. Independent runs retain native Codex configuration and authentication through the parent cwd, `HOME`, and `CODEX_HOME`, while the Provider overrides only the selected thread approval/reviewer/sandbox fields. All other project, model, provider, MCP, hook, skill, and account settings remain native. Independent mode does not create `CODEX_HOME`, log in, or probe an account. Credential-shaped ambient variables are removed by the subprocess seam before the explicit `env` overlay is applied.

This package is an optional Profile Bundle. Install it into the target Profile, then restart that Profile; installation brings the official wrapper and one compatible native platform payload into that Profile, while the declared `cordis.patch.yml` layer registers only the dormant `codex` Host provider and starts no Codex process. Removing the package withdraws that provider and its private runtime closure on the next Profile start.

```sh
dsh plugin --profile <name> add @deepseek-ai/dsh-subagent-codex
dsh plugin --profile <name> remove @deepseek-ai/dsh-subagent-codex
dsh --profile <name>
```

Installation controls Host availability, not model permission. The Bundle supplies the dormant default `codex` row; the Profile may replace that row's complete config or mount additional rows with distinct `providerName`, `permissionMode`, and `env` values. Loading an instance starts no Codex process until a bound tool calls it. Each `dsh-tool-subagent` row names one provider and needs its own `toolName`, so the model sees static tools rather than a dynamic provider selector. Full Agent Presets carry a matching default product tool row with `disabled: true`; copy a preset and remove that field to expose `subagent_codex` only to agents composed from the copy. Its `one-shot` policy keeps omitted or `false` `run_in_background` calls in the foreground, while explicit `true` returns a parent-owned Job id for `job_output` or `job_kill`. The base host and full presets already provide the generic Job registry and controls.

The standalone composition below shows the complete explicit capability. A Profile based on `@deepseek-ai/dsh-base` keeps its existing Job rows, adds the product provider and tool rows, and does not mount duplicate Job services.

```yaml
- id: subagent-codex-safe
  name: '@deepseek-ai/dsh-subagent-codex'
  config:
    providerName: codex-safe
    permissionMode: never
    env:
      OPENAI_API_KEY: !!js process.env.OPENAI_API_KEY

- id: subagent-codex-bypass
  name: '@deepseek-ai/dsh-subagent-codex'
  config:
    providerName: codex-bypass
    permissionMode: dangerously-bypass-approvals-and-sandbox
    env:
      OPENAI_API_KEY: !!js process.env.OPENAI_API_KEY
```

```yaml
- id: jobs
  name: '@deepseek-ai/dsh-jobs-local'

- id: tool-jobs
  name: '@deepseek-ai/dsh-tool-jobs'

- id: tool-subagent-codex-safe
  name: '@deepseek-ai/dsh-tool-subagent'
  disabled: true
  config:
    provider: codex-safe
    toolName: subagent_codex_safe
    backgroundMode: one-shot
    maxDepth: provider-managed

- id: tool-subagent-codex-bypass
  name: '@deepseek-ai/dsh-tool-subagent'
  config:
    provider: codex-bypass
    toolName: subagent_codex_bypass
    backgroundMode: one-shot
    maxDepth: provider-managed
```

<a id="product-compatibility-and-evidence"></a>
## Product compatibility and evidence

The production wire intentionally implements only the app-server methods required by this one-shot contract. The runtime dependency and all six optional-dependency aliases are pinned to `@openai/codex@0.153.4` / `codex-cli 0.153.4`. A normal install selects one payload for the current OS and CPU. For the current darwin-arm64 payload, `npm pack --dry-run --json @openai/codex@0.153.4-darwin-arm64` reports 115,672,312 packed bytes and 288,140,243 unpacked bytes. That package contains native `codex`, `codex-code-mode-host`, `rg`, and `zsh` resources; other platforms may differ, and these values are disclosure rather than an installation threshold.

Generated schema evidence and package tests pin all sixteen error-info variants, HTTP-status locations, six lifecycle stages, process outcomes, stop-reason mapping, unknown fallback, sanitization, permission ordering, cancellation, concurrency, and cleanup aggregation. The keyless real-product test drives the package wrapper against a loopback Responses fixture and observes the package-local argv, exact Bearer key, original task, byte-exact final answer, thread-level `never` overriding ambient `on-request`, automatic-review startup, unattended rejection without file side effects, a real `internalServerError`, explicit dangerous-bypass writing in suite-owned temporary storage, process/protocol failure with safe exit facts, and wrapper/native quiescence. The same tier proves two named instances retain separate environments and native modes. Resource-only compositions cover explicit and inherited routes for one-shot runs and resumed members, per-request attribution, and complete permit settlement with one model slot.

Installing with optional dependencies omitted, using an unsupported platform, or losing the selected payload makes the first delegation fail at `initialize` with the safe `unknown` category and any observed process outcome. Raw wrapper text remains on Host stderr; the provider neither probes a host CLI nor retries with one. An isolated wrapper fixture separately proves the native payload failure and absence of host fallback.

<a id="model-experience"></a>
## Model Experience

### Child request

#### What the model sees

The Codex child receives the standalone text blocks as one turn in a fresh ephemeral thread. Its workspace is the parent Session cwd; the selected Provider instance fixes any configured model, environment, non-interactive approval policy, and sandbox mode, while an omitted model and every other product setting come from native Codex configuration. The executable version comes from the Bundle's pinned platform payload.

#### Token effect

The child pays for an independent Codex context and turn. Child tokens do not enter the parent's context.

#### KV Cache effect

Independent of the parent request cache. Reuse depends only on Codex's own provider, model, instructions, tools, and ephemeral-thread request.

### Parent scheduling and results, indirectly

#### What the model sees

Through `dsh-tool-subagent`, a foreground call gives the parent the selected final Codex answer or an error containing the stop reason and optional safe diagnostic for a non-completed result. The diagnostic can distinguish a coarse action category, protocol stage, applicable numeric HTTP status, and observed process outcome without copying product prose or stderr. A background call first returns a Job id; the generic job controls later deliver a completion notice, expose the same final answer or failed status detail through `job_output`, and let `job_kill` request cancellation. Codex commentary, reasoning, tool activity, raw stderr, workspace diffs, usage, product ids, commands, paths, and protocol payloads stay outside the parent Session. The app-server uses stdout for JSON-RPC, and the one-shot provider forwards stderr to the Host’s diagnostic stream.

#### Token effect

Foreground input grows by the retained final answer or error. Background input also includes the start acknowledgement, completion notice, and any `job_output`, `job_kill`, or later status results; child tokens still do not enter the parent context. This provider adds no parent tool schema by itself.

#### KV Cache effect

Append-only: foreground adds one result after the reusable parent prefix, while background appends the Job acknowledgement, notice, and later control or collection results. Background scheduling can add a notice-driven turn, but none of these messages rewrites the earlier prefix.

## Known Limitations and Deferred Work

- **Managed model control** — external starts and member turns follow the [shared parent-control restriction](../subagent/README.md#delegated-policy).

- **One fresh process per call**. One-shot runs use one ephemeral thread and return one final result. Persistent member calls reopen their durable thread in a fresh process.
- **Static instance selection** — Profile rows fix provider names and tool bindings; calls cannot choose a provider dynamically, and every exposed tool needs a unique `toolName`.
- **Authentication and account state remain native** — the Bundle supplies the CLI but does not create an account, log in, trust a project, or rewrite Codex settings; configuration and authentication failures surface with their lifecycle stage and the safe `unknown` fallback rather than a separate public taxonomy.
- **The native platform payload is required at delegation time** — installs that omit optional dependencies, unsupported platforms, and missing or damaged payloads fail at the first run; there is no host-CLI fallback.
- **Compatibility is pinned by development evidence** — upgrading from the verified 0.153.4 protocol baseline requires regenerating upstream schema evidence and rerunning handshake, answer-selection, approval, cancellation, keyless real-product, and credentialed DeepSeek nonce tests.
- **No human approval path** — known unattended approval requests are denied and unknown server requests fail closed; the three Profile modes never create a DSH interaction channel or per-call allow policy.
- **Assistant payload is final text only** — a failed run may additionally expose the separate safe diagnostic; reasoning, commentary, intermediate messages, tool traffic, usage, raw stderr, and workspace diffs remain outside the parent Session, while generic Job ids, notices, and status come from the shared job runtime.
- **No optional shared capabilities** — `agentPreset`, `agentOptions`, output schemas, and harness depth enforcement are rejected by the shared service for this provider.
- **No overall turn deadline or side-effect rollback** — the caller cancels long work, and files or external systems changed before cancellation are not restored.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
