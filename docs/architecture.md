# DeepSeek Harness Architecture

English | [中文](architecture.zh.md)

Read this before changing anything under `packages/`. It assumes you know Cordis; if you do not, start with the [primer](cordis-primer.md) or the [tutorial](cordis-tutorial/index.md).

We recommend using an agent to explore the codebase and understand its architecture.

## Cordis

[Cordis](cordis-primer.md) is the framework under dsh: plugins contribute services, typed events, and reversible effects to a shared context. Every part of the product is a plugin, including the model adapter, the tool registry, the session log, and the agent loop itself, so every part is replaceable from configuration.

There is no privileged core to patch: you extend dsh by mounting a plugin beside the others, and registrations are effects that unwind when their plugin unloads.

## Runtime surface boundaries

"Everything is a plugin" applies to replaceable runtime product capabilities. The bootstrap loader, browser boot kernel, protocol and utility libraries, statically linked UI primitives, and Python/Native platform carriers remain infrastructure outside the runtime plugin tree. `pnpm run verify-plugin-surfaces` reports this partition from package manifests and composition files without adding runtime metadata or dispatch cost.

## Profiles and bundles

A running `dsh` is a plugin tree composed at boot from ordered layers.

A **profile** is a named composition stored in the Harness home. It lists the bundles it stacks, holds any out-of-tree plugins it installs, and keeps the user's own `cordis.patch.yml`. `web`, `headless`, `sdk`, `sdk-minimal`, and `acp` ship as templates.

A **bundle** is a distribution format for Cordis config rows and the code they mount, so whatever it inserts stays patchable by the layers above it.

Each declares itself in its own `package.json` under a `dsh` field: `dsh.profile` lists a profile's bundles, and `dsh.bundle` points at a bundle's patch file.

[`dsh-base`](../packages/bundle/base/README.md) is the shared first layer of the `web`, `headless`, `sdk`, and `acp` profiles: model adapters, tools, persistence, sandbox and approval policy, settings, credentials, telemetry. [`dsh-web-app`](../packages/bundle/web-app/README.md) adds the browser application, [`dsh-headless`](../packages/bundle/headless/README.md) adds a one-shot runner with no server, [`dsh-sdk-app`](../packages/bundle/sdk-app/README.md) adds the SDK JSON-RPC server, and [`dsh-acp-app`](../packages/bundle/acp-app/README.md) adds the automation-only ACP server. [`dsh-sdk-minimal`](../packages/bundle/sdk-minimal/README.md) is the deliberate exception: one bundle owns its complete explicit SDK tree and does not apply `dsh-base`.

Layers apply to an empty entry list in this order: each bundle in the profile's listed order, then the profile's `cordis.patch.yml`, then the home-level one, then any `--patch` overlay. A patch targets a row by id and replaces its whole config, or inserts new rows.

YAML controls HMR: base enables config-only `dsh-hmr`; headless, SDK and ACP disable it; `sdk-minimal` omits it. Profile patches override these defaults. HMR coordinates watching and reloads; the launcher provides profile data and readiness.

To see the tree your machine actually boots:

```sh
dsh --profile web --dump-config
```

Any row it prints can be replaced by a patch of your own.

Composition mechanics are in [app-boot](../packages/boot/app-boot/README.md#profiles); config fields are in the generated [config catalog](config-catalog.md).

## Application launch

Supported Node applications launch through named `dsh` profiles. The shipped profiles are `web`, `headless`, `sdk`, `sdk-minimal`, and `acp`, selected with `dsh --profile <name>` or `dsh <name>`. `plugin` names the management command; a profile with that name requires `--profile plugin`. The TypeScript SDK resolves its same-version `dsh` dependency and selects `sdk`; custom plugin composition remains a profile plus ordered patch files, not another executable or inline application tree. `sdk-minimal` is a repository-owned standalone bundle behind the same launcher, not a caller-supplied Cordis tree.

Vendored CLIs, build-only and test-only executables, direct in-process plugin mounting, and the private browser WebWorker preview are not Harness application launchers. [`verify-application-entrypoints`](../scripts/verify-application-entrypoints.ts) keeps every package bin, executable source, and root demo in an explicit class and rejects a Node application path that bypasses `dsh`.

The Python SDK follows the same application architecture. Its runtime wheel packages the normal `dsh` CLI as `deepseek-harness-sdk-runtime-<platform>-<arch>`, and the client launches `dsh --profile sdk` with an explicit Harness home by default. The minimal example selects the shipped `sdk-minimal` profile. Python exposes profile selection and ordered patch files rather than a complete Cordis tree; persistent external plugins are installed through `dsh plugin`.

## Core packages

Here are some core packages that contribute to the Cordis tree.

| Package | Owns | `ctx` key |
|---|---|---|
| [`core/session`](subsystems/session.md) | The append-only `SessionEvent` log and in-memory store | `ctx.sessions` |
| [`core/system-prompt`](subsystems/system-prompt.md) | Prompt-section and tool-schema assembly | `ctx.systemPrompt` |
| [`core/tools`](subsystems/tools.md) | The scoped tool registry and guarded execution pipeline | `ctx.tools` |
| [`core/agent`](subsystems/core.md) | The `Agent` interface, live registry, and `agent/*` events | `ctx.agents` |
| [`core/agent-loop`](subsystems/core.md) | The default driver implementing that interface | `ctx.agentLoop` |
| [`core/scope`](subsystems/scope.md) | The per-agent scoped-registration primitive | library, no key |
| [`llm/llm`](subsystems/llm-streaming.md) | Message and stream vocabulary plus the adapter seam | `ctx.llm` |

## Events

Events are the extension points, and picking the right domain is the first decision in most changes.

- **Session events** are durable facts appended to the log and broadcast through `session/event`. Use one when the fact must survive a reload.
- **Agent events** (`agent/*`) carry a live `Agent`: inbox, step, status, request, validation, continuation. Use one to observe or intercept work in flight.
- **Capability events** attach policy and adapters to a seam (`fs/*`, `tools/*`, `telemetry/*`) without importing the loop.

The [event map](event-producer-consumer.md) lists every event's producers and consumers.

## Turn flow

A **step** is one model request plus the tools it calls. A **turn** is zero or more steps: it opens before its first input is claimed and closes once nothing is owed.

The Agent driver enters the `agent/background` waterfall before driving turns. A context provider can clear its request-scoped state around `next()`. Managed plugins authorize background work from admitted input or durable execution scope.

```text
turn/start
  -> agent/before-inbox-claim          park | history | ordinary claim
     first step with neither a pending wake nor history admission -> close the turn
  claim next-step input plus one queued message
  assemble prompt sections + tool schemas
  -> agent/pre-step                   reject | enter(messages)
     reject, or a first enter rewritten empty -> close the turn with no step
     step/start
     append entered messages as user/message
     derive model history from the log
     agent/request -> llm/stream -> assistant/chunk* -> assistant/message
     tool/call* -> tools/pre-execute -> tools/execute -> tools/post-execute -> tool/result*
     step/end
     tools owe another request, or next-step input arrived -> claim -> next step
  -> agent/turn-stopping
turn/end
```

`turn/*`, `step/*`, `user/message`, `assistant/*`, and `tool/*` are durable session events; the rest are live extension points across three domains. `agent/pre-step`, `agent/request`, `llm/stream`, and the three `tools/*` events are waterfalls, whose listeners must call `next()` to delegate; `agent/turn-stopping` is serial and has no `next()`.

A `system/message` records the effective instructions before a request. For a prompt with `source.sections`, the loop compares text blocks joined by blank lines to the current rendering. Equal text keeps the original event and request series. The Session verifies section indices and text blocks both on append and on replay. The loop rebuilds section ownership for older prompts without attribution.

Each LLM service records [requests assembled by its loops](../packages/llm/llm/README.md#understand-the-implementation). External orchestration adapters use `llm/orchestration` for the outer step. Each physical model request inside that turn uses its own model waterfall, authorization, capacity and usage attribution; [LLM streaming](subsystems/llm-streaming.md) defines registration kinds.

Recovery admission belongs to the root composition: the Agent registry and default driver reject historical identities before preset loading, Agent construction or inbox consumption. Read-only history requires no Agent. [The Agent service](../packages/core/agent/README.md#create-or-resume-an-agent) defines this extension point; [recovery composition](../packages/boot/app-boot/README.md) controls which plugins may mount.

An exact configured Session ID waits only for the instance already shutting down. A live owner causes a startup failure. After an inbox limit decreases, the driver can still consume or remove restored messages while the backlog exceeds the new limit.

Input reaches the driver through one inbox. Some messages wake it immediately, while injected context waits for another message to wake it. A tool waiting for background output can inspect pending user steering delivered with a wake. Releasing the wait leaves the producer running.

An interrupted assistant message keeps the replay metadata for its retained text and reasoning in stream order.

The synchronous `agent/before-inbox-claim` hook can park a step with its inbox intact or enter it from committed Session history. A project decision uses the latter for its dedicated turn and leaves ordinary input queued. If a first step loses its waking input, the turn closes before claiming queued context or running pre-step plugins. The next waking input can claim the queued context. Removing input from both queues is atomic. If the initial message batch cannot enter history, the driver restores the claim immediately or on resume after an interrupted write.

The driver restores claimed input if step preparation fails or cancellation preserves the inbox. An explicit `agent/pre-step` rejection still consumes the claim and closes a turn without taking a step. Each accepted step keeps its prompt sources, variables, route and tool selection through retries. Request admission refreshes runtime context and records changed instructions in the Session.

Details: the [sequence diagram](agent-lifecycle.md), the [tool pipeline](tool-execution-pipeline.md), and [cancellation and error recovery](subsystems/core.md#the-agent-handle). AgentLoop publication awaits serial `agent/created` initialization within its rollback handler; this is the sole startup initialization event, and setup and publication hold waking input in maintenance until success. Unload retains resources through Agent teardown; [agent-loop](../packages/core/agent-loop/README.md#understand-the-implementation) defines ordering.

Both `ctx.agentLoop.create()` and `ctx.agents.create()` follow the calling plugin from the initial storage request. Resume follows the same rule. The factory reserves the Session id during setup. It publishes the Session only after setup, its synchronous commit and the write of any private history succeed. Agent publication follows the Session announcement. If the owner unloads during acquisition, the factory releases the reserved Session identity and closes any late writer without publishing it.

Planned process stop runs before profile unload. The launcher closes Agent execution admission and waits for the AgentLoop to drain scoped producers and verify final Session persistence while the storage provider is still mounted. The [managed launch reference](../apps/cli/reference/README.md#managed-launch) defines how the supervisor learns the outcome.

Permanent Session removal preserves the lifecycle owner: reservations fence new work, plugins can veto busy resources, and durable deletion follows confirmed idle release. Ordinary cancellation is unchanged. The [idle purge decision](../.agents/notes/implemented/architecture/2026-09-27-idle-session-purge.md) defines the ordering and failure behavior.

## Session log

The session log is the source of the context the model sees. `deriveMessages()` projects model history from it, and raw `assistant/chunk` events preserve replay and UI fidelity. Fork, resume, transcripts, telemetry, and persistence all derive from this stream.

**Model-visible means logged.** Every model request must be reconstructable from the log. New model-visible inputs require session events. Plugins changing existing message content register [pure message projections](subsystems/session.md#plugin-owned-message-projections); detached readers supply the same definitions explicitly. Tool changes are capability-independent; [Session tool history](../packages/core/session/README.md) supplies provider declarations.

[Working directories](subsystems/working-directory.md) supply user context and execution paths without changing original project identity, sandbox write roots, or existing process directories.

## Capability seams

A **seam** is a swappable capability with three roles: a **Service Definition** declaring the interface, a **Service Provider** implementing it, and a **Consumer** using it, commonly a model-facing tool. A package may combine roles, but one role alone is not a seam; adding a capability means designing all three ([capability graph](capability-seams.md)).

Seams are why one provider swap changes the whole product. Filesystem and subprocess providers share one execution world, so pointing them at a remote sandbox moves Bash, PTY, and LSP with them, with no provider forks. [Subagent providers](subsystems/subagent.md) vary just as widely behind one interface, from a fresh child agent to a delegated turn in another product.

[Experimental Agent Teams](subsystems/agent-team.md) is a private opt-in coordination seam on `ctx.agentTeams`, with a durable roster, task board, and mailbox layered over continuable subagents.

## Browser presentation

The Host folds `turn/start` and `turn/end` into [turn timing](../packages/core/agent-loop/README.md). The browser advances the clock locally. A clipped history tail can include [read-only excerpts](../packages/host/apiproxy/README.md) while older messages load.

The [client runtime](../packages/client/runtime/README.md) retains the current Session plus an explicit staged set, sharing one connection and bounded history windows. The [conversation plugin](../packages/client/ui-conversation/README.md) owns Session rendering and provides a root-scoped viewport capability; the optional [Workspace workbench](../packages/client/ui-workbench/README.md) composes up to four panes through its slots. Its account catalog is ACL-filtered and starts target runtimes lazily through the SessionRuntimePool, so each pane keeps an independent principal, event stream, and scope resources. Pane selection changes browser viewing state, while Session logs, model requests, sandbox policy, and Collaboration authorization retain their existing owners.

Remote Workspace file preview is a separate read-only capability: the Host ApiProxy resolves a Session-relative path through `ctx.fs` after Gateway authorization, while the Client runtime keeps metadata in `WorkspaceResourceRegistry` and routes each read through the owning runtime target. It does not replace User Documents, add a second write protocol, or invoke `host.openPath` from cloud Web.

## Where new behavior goes

New behavior attaches to a documented extension point. Changing the loop itself updates this map.

| Goal | Mechanism |
|---|---|
| Add a model provider | register its adapter on `ctx.llm` |
| Add a model-facing capability | register on `ctx.tools`; its schema joins prompt assembly |
| Give one session a different capability set | compose an agent preset; a service row there needs an `isolate` realm |
| Add shell execution | register a `ctx.shell` backend; the local one spawns through `ctx.subprocess` |
| Add persistent terminal execution | register a `ctx.terminals` backend plus `dsh-tool-terminal` |
| Add a human command | register on `ctx.commands`; it dispatches without a model turn |
| Add background work | register on `ctx.jobs`; `job_*` tools collect or stop it |
| Add filesystem access or policy | register a `ctx.fs` provider or listen to `fs/*` events |
| Confine spawned processes | use a `ctx.sandbox` backend; consumers wrap argv before spawning |
| Intercept a request, tool, or turn | use its `agent/*` or `tools/*` event; `agent/turn-stopping` stops a turn |
| Add model-facing context | call `agent.inject()`; it lands in the next admitted request |
| Add UI or editor integration | drive `ctx.agents` and render from `session/event` |
| Add a Web Client Chat node | register a `ConversationNodeDefinition` + keyed renderer |
| Add durable session state | extend `SessionEventMap`; render and replay from the log |
| Generate session titles | register the sole `ctx.sessionTitle` provider |
| Manage a same-session objective | use `ctx.goals`; continue through `agent/*` |
| Remember facts across sessions | save entries through `ctx.memory`; memory-context publishes the catalog |
| Fork a live session | `ctx.sessions.fork(source, boundary?, childSessionId?)` |
| Scope a registration to one agent | use that agent's `agent.ctx` |

The [extension cookbook](cookbook/extension-cookbook.md) maps features to capabilities and indexes the step-by-step guides for [packages](cookbook/adding-a-package.md), [tools](cookbook/adding-a-tool.md), [LLM adapters](cookbook/adding-an-llm-adapter.md), [Chat nodes](cookbook/adding-a-conversation-node.md), and [settings cards](cookbook/adding-a-settings-card.md).
