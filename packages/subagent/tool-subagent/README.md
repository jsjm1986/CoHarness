---
description: "Model-facing subagent delegation tool over the ctx.subagents seam"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-subagent

English | [中文](README.zh.md)

The model-facing delegation tool over one configured `ctx.subagents` provider. Changing the provider changes transport without changing the execution contract.

## Summary

Use this package to give an agent a named tool that delegates work to a configured child-agent backend. In `one-shot` mode, calls wait for the child by default; in `continuable` mode, they start a persistent child in the background and return a name for later messages. Supported backends can also expose approved child LLM providers, models, and reasoning effort for selection. Each instance can select a child preset and depth limits, while failed runs return errors instead of partial success.

## Table of Contents

- [Provider selection and lifecycle](#provider-selection-and-lifecycle)
- [Config](#config)
- [Concurrency](#concurrency)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="provider-selection-and-lifecycle"></a>
## Provider selection and lifecycle

Each plugin instance binds one `provider` to one `toolName`; the model receives no provider selector. Load another distinctly named instance to expose another transport. The tool registers only while its provider exists, avoiding sibling load-order and provider-reload dependencies. Its description follows `provider.inheritsParentContext`: fresh children require standalone prompts, while forked children already see completed parent turns. A standing preset tool waits for its per-Agent definitions to be withdrawn when it unloads.

Each delegation captures its originating runtime before child model preflight. Runtime withdrawal cancels and joins preflight before child or Job creation. Foreground result collection and cleanup hand-back remain in that runtime’s drain; published background holders keep their independent cancellation and cleanup. It passes the combined signal through startup and execution, awaits `run.result`, and always awaits `run.dispose()` before returning. Only `completed` returns the canonical `{ kind: 'foreground', runId, output: JsonValue[] }`, rendered as the same final text. Abort, refusal, token limit, and other failures become errored tool results whose message contains the stop-reason headline, an optional provider-authored `SubagentResult.diagnostic`, and then any preserved partial assistant text. The diagnostic remains separate from `SubagentResult.output`, so a truncated answer is never reported as success or confused with infrastructure detail. If result collection and disposal both reject, the errored result preserves both failures.

On disposal failure, the foreground Consumer hands the handle back to its original subagent service through [`retainFailedCleanup()`](../subagent/README.md#one-shot-ownership-and-lifecycle) before reporting the error. Background Jobs retain their own termination controls.

`backgroundMode` selects both the background route and the omitted `run_in_background` default. `one-shot` waits in the foreground by default; an explicit `true` registers a plain parent-owned Task and returns canonical `{ kind: 'background', jobId }`, rendered as `started background subagent job <id>`, even when the provider supports continuable children. Generic task tools own its later status, collection, cancellation, and notices; a failed Task keeps the stop reason and the same optional provider diagnostic in its detail. `continuable` runs in the background when the argument is omitted or `true`; an explicit `false` waits for the result in the foreground. Its background route requires a provider with the `prepareContinuable` capability, calls `ctx.subagents.startContinuable()`, and returns `{ kind: 'continuable', name }`, rendered as `started subagent <name>`. The route resolves at inbox acceptance: the child owns its own turns from there, so this call neither waits for nor collects a result. The child's transcript by that name's Session id remains the source of its detailed output, and the optional global `send_message` tool sends it more work. The continuation service delivers one settlement notice whenever the child's Activation ends, containing its outcome and any final assistant message independently of `report`. Starting continuable work does not require `send_message` to be loaded. See the [background subagent Agent Note](../../../.agents/notes/implemented/feature/2026-07-08-background-subagent-tasks.md), the [continuable subagents Agent Note](../../../.agents/notes/implemented/feature/2026-07-28-continuable-subagent-conversations.md), and the [background-first delegation Agent Note](../../../.agents/notes/implemented/feature/2026-08-11-background-first-continuable-delegation.md).

One-shot background jobs retain their exact and root tool-call ids in the owning Session lifecycle records. Startup failures produce failed outcomes even when the thrown value cannot be rendered, preserving `producerReported: true` rather than violating the producer promise.

If a published one-shot child's disposal fails, its job remains live with an unconfirmed-cleanup progress notice. A later `job_kill` retries disposal. A termination request received while disposal is still pending retains one retry if that attempt fails; requests received before the retry starts coalesce. Further failure keeps occupation and requires another termination request. The job settles as failed only after cleanup succeeds, preserving any independent result failure and withholding the child's answer. See the [cleanup ownership decision](../../../.agents/notes/implemented/bug-fix/2026-11-01-subagent-job-cleanup.md).

`agentPreset` gives every child an independent preset by default, and `allowedAgentPresets` lets the model choose an id through `agent_preset`; without the allowlist the model cannot override the configured choice. Only the in-process spawn provider supports these fields — fork and external backends reject them. Both must name declared presets: a tool inside a preset validates them during Agent initialization, while a Host-mounted tool validates at load. An omitted model choice uses the configured `agentPreset`, or joins the parent's current preset revision when no default is configured. Compose persona and tools in the preset plugin list; tool configuration containing `persona` or `toolFilter` fails at load with a migration error.

The `subagent-model-selection` settings section is project-owned. Project managers may change only `enabled` and `allowedModels`; the Host validates them atomically, including rejection of an enabled empty allowlist. This preference does not override runtime model authorization.

<a id="config"></a>
## Config

| Key | Meaning |
|---|---|
| `provider` (required) | Provider name (`spawn`, `fork`, `acp`, ...). |
| `toolName` | Model-facing name, default `subagent`; distinct for every loaded instance. |
| `enableRunInBackground` | Exposes background mode, default `true`; disabling also rejects forced background calls. |
| `backgroundMode` | Background lifecycle policy, default `one-shot`. `one-shot` defaults calls to foreground; `continuable` defaults them to background, requires the provider's `prepareContinuable` capability, and returns a durable child name without requiring the follow-up tool. |
| `modelSelectionSettings` | Opt-in sampling of the host allowlist for child provider/model/reasoning selection when a fresh top-level Session is composed; a restored Session without a recorded policy stays disabled, a child inherits its parent's recorded policy, and later settings edits never change a recorded Session. Defaults to `false` and requires the model-selection settings plugin. |
| `agentOptions` | Provider-specific child `provider`, `model`, optional `reasoningEffort`, and positive `maxTokens`; the provider treats explicit values as overrides of inherited parent options. |
| `agentPreset` | Default independent child preset id; requires the in-process spawn provider. |
| `allowedAgentPresets` | Non-empty preset-id allowlist exposed as the model's optional `agent_preset` enum; must include `agentPreset` when both are set. |
| `maxDepth` | Absolute delegation-depth cap (`0` forbids delegation); omission reads the current Host `subagent.maxDepth` setting, initially `1`, at each delegation. A numeric cap requires the `depthLimit` capability and fails the mount without it. `'provider-managed'` sends no cap for an out-of-process provider whose budget belongs to the child harness. The tool stays visible at the cap; each attempted start checks the calling agent's current depth and returns an errored tool result when rejected. |

<a id="concurrency"></a>
## Concurrency

Standing presets with `modelSelectionSettings` await Agent-scoped tool installation during serial `agent/created` initialization. An installation conflict rejects creation and rolls back the unpublished Agent and Session; it cannot admit first-turn input with incomplete tools.

Foreground and background calls are concurrency-safe: sibling delegations in one assistant message overlap under the loop's rolling pool (`maxParallelToolCalls`), and results still commit in model order. Children work in their own sessions and a run never mutates the parent session; the one-shot background form's one parent-owned write — registering a Task — is a synchronous, commutative insertion that tolerates concurrent dispatch, so overlapping background calls acquire their job ids in dispatch-race order. Coordinating sibling workspace effects belongs to the model, exactly as it already does for background and continuable children. See the [parallel subagent Agent Note](../../../.agents/notes/implemented/feature/2026-08-09-parallel-subagent-delegations.md) and the [parallel tool-call Agent Note](../../../.agents/notes/implemented/feature/2026-07-10-parallel-tool-call-execution.md).

<a id="model-experience"></a>
## Model Experience

### Tool schema

#### What the model sees

The delegation description uses `running` and `inactive` for follow-up availability; `inactive` does not imply a task result. The generated default [`subagent` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-subagent) under this instance's configured name while its provider exists. An enabled Session policy adds `provider`, `model`, and `reasoning_effort` plus inheritance and selection guidance; the provider must support `agentOptions`. `allowedAgentPresets` adds the `agent_preset` enum and guidance drawn from the presets' display descriptions. Provider context inheritance changes the tool and prompt descriptions. Enabled background mode adds `run_in_background`: continuable mode documents its `true` default, runtime settlement notice, and explicit foreground override, while one-shot mode documents its `false` default and the job id collected with `job_output` or stopped with `job_kill`. Continuable mode also adds an optional `name` for the child's durable subagent-tree name — unique among the caller's children, `lead` reserved, omitted names default to `agent-N` — which `send_message` and `list_agents` use to address the child. While the tool is visible in an assembly's scope, a `tool:<toolName>` system-prompt section tells the model to start independent continuable delegations together, keep working while they run, choose foreground only when its next action depends on the result, and end its turn instead of sleeping or polling when only waiting for their results remains; a tool restriction removes both its schema and this guidance.

#### Token effect

Fixed schema cost per parent request; LLM selection adds three parameters, preset selection adds one enum parameter and the preset descriptions, and continuable mode adds the optional `name` parameter. Each provider instance adds one schema, and each continuable instance adds one short system-prompt section.

#### KV Cache effect

Prefix-stable while provider instances and their configuration are unchanged. Adapter catalog changes do not alter the definition; a child route override may prevent a fork child from reusing the inherited parent prefix.

### Model selection and discovery

#### What the model sees

A settings-controlled instance whose Session carries a policy exposes the child LLM selection fields and `list_subagent_models`. Calls reject while the optional `ctx.llm` service is unavailable. Discovery returns only registered providers and advertised models in the exact route policy; an unauthorized provider is rejected before its adapter catalog is called, and an exact lookup must be allowed before it resolves the model's reasoning efforts and default. Execution independently enforces the same policy.

#### Token effect

One fixed discovery schema is present in enabled compositions. Directory contents enter the transcript only when the model calls the tool.

#### KV Cache effect

The schema is prefix-stable across adapter registration and catalog changes. Each discovery result is appended after the reusable prefix.

### System prompt

#### What the model sees

When `enableRunInBackground` and `backgroundMode: continuable` are both set, the model additionally reads a `tool:<toolName>` system-prompt section telling it to start independent continuable delegations together, keep working while they run, and end its turn instead of sleeping or polling when only waiting for their results remains. With the default tool name `subagent`, the section text is:

##### Tool-guidance section

```markdown
Use subagent in the background by default. Start independent delegations together in one assistant message and continue useful work while they run. Set `run_in_background: false` only when your next action depends on that subagent's result. When a background run settles, the runtime sends you a notice containing its outcome and any final assistant message. When only waiting for their results remains, end your turn instead of sleeping or polling; the next result starts a new turn.
```

#### Token effect

One short fixed section per continuable instance, paid on every parent request while the tool is in scope.

#### KV Cache effect

Prefix-stable while the section text and tool presence are unchanged; removing the tool or changing the section establishes a different parent prefix.

### Runtime depth context

#### What the model sees

When the calling agent reaches or exceeds a visible tool's effective numeric depth cap, an optional runtime-context snapshot tells it to do the work directly. The cap is resolved again at each request, including after settings changes or session resume. Hidden tools and `provider-managed` limits contribute no depth text. For a child at depth one with a cap of one:

##### Depth-limit notice

```markdown
Delegation depth for `subagent`: current 1, maximum 1, remaining levels 0. Do not call `subagent` at this depth; carry out the work directly.
```

#### Token effect

One short contribution per capped tool joins the user-role runtime-context snapshot. Unchanged snapshots are not appended again; agents below the cap receive no additional text. `includeRuntimeContext: false` suppresses this notice without changing runtime depth enforcement.

#### KV Cache effect

Depth changes do not alter the system prompt or tool schemas. Updated runtime context appends after existing history; the provider still enforces the cap if the model attempts delegation.

### Foreground result

#### What the model sees

The call retains the description and prompt. Success contains only the child's final text; other outcomes become `Error: <stop reason>`, followed by a safe provider diagnostic when present and then any partial assistant text. Intermediate child steps stay out of the parent.

#### Token effect

The prompt and result remain in parent history until compaction; child working context remains in the child.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

### Background result

#### What the model sees

Start returns exactly `started subagent <name>` in configured continuable mode, or `started background subagent job <id>` in configured one-shot mode. In one-shot mode the generic task surface provides later status, final output, cancellation responses, and notices; failed status detail includes the provider diagnostic when the result supplied one. In continuable mode this tool returns no result of its own: the child's settlement reaches the parent as a service-owned notice, an independently loaded `send_message` tool delivers follow-ups, and the child's transcript by its id is the source of its detailed output.

#### Token effect

The acknowledgement is retained; a one-shot final output enters parent history only when collected or injected, while a continuable child's output never returns through this tool — its settlement notice arrives independently of any tool result.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

- **Background runs expose no result through this tool** — a one-shot task's final output is collected through the generic task surface, and a continuable child's output stays in its own session, read by its Session id. The settlement notice states how that child ended and carries any final assistant message, but it is not this call's return value and cannot be awaited here.
- **Duplicate names across waiting one-shot instances are detected late** (`TODO(subagent-dup-toolname)`) — continuable instances reserve their prompt-section name during plugin application, but preventing provider-registration rollback for waiting one-shot instances requires a registry of intended names.
- **Child policy is fixed per instance** — another model, preset, or depth cap requires another distinctly named tool. Only the in-process spawn provider accepts `agentPreset`/`allowedAgentPresets`; other backends reject them at load.
- **Persistent cleanup failure keeps a one-shot job live** — its owner and service teardown may wait until another termination attempt can confirm release; there is no automatic retry or cleanup-abandonment deadline.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
