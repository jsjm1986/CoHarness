---
description: "Abstract subagent seam (ctx.subagents): named-provider registry for delegating to child agents"
kind: "package-reference"
---

# @deepseek-ai/dsh-subagent

English | [中文](README.zh.md)

The subagent seam lets one agent delegate work to a child through a named provider. Callers use one service API (`ctx.subagents`); providers decide whether the child runs in this process, in another process, or through a future transport.

The [subagent family overview](../README.md) maps implementations and model-facing consumers. This package owns the provider registry, shared request and result contracts, durable descriptors, and continuable-child orchestration. Multiple named providers may coexist behind that contract.

## Summary

Use `dsh-subagent` to delegate work to named child agents, collect their results, and continue named child conversations across the whole subagent tree. A composition can offer in-process, ACP, SDK, Codex, or Claude Code children side by side. Choose one-shot children for a single result or continuable children for later messages and interruption. You can also inspect available children, their mode, activity, and lineage without loading or resuming them. Enable at least one supported child backend and a delegation tool.

## Table of Contents

- [Service API](#service-api)
- [Configuration](#configuration)
- [Capabilities](#capabilities)
- [Child presets](#child-presets)
- [The durable descriptor](#the-durable-descriptor)
- [Restoring child composition](#restoring-child-composition)
- [Delegation depth](#delegation-depth)
- [Delegated policy](#delegated-policy)
- [One-shot ownership and lifecycle](#one-shot-ownership-and-lifecycle)
- [Continuable children and Activations](#continuable-children-and-activations)
- [Parent-owned catalog](#parent-owned-catalog)
- [Agent names](#agent-names)
- [Lifecycle events](#lifecycle-events)
- [Collection model](#collection-model)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="service-api"></a>
## Service API

`SubagentRuntime` has these operations:

| Member | Meaning |
|---|---|
| `registerProvider(provider)` | Register one trusted same-process implementation by name. Registration is effect-scoped; removing it prevents new starts but does not revoke runs already returned to callers. Duplicate names fail loud. |
| `getProvider(name)` | Return the provider, or `undefined` when absent. |
| `list()` | Return provider names in insertion order. |
| `start(name, request)` | Validate an ordinary caller request, resolve its detached `one-shot` descriptor, then await the provider until a real one-shot child is published. Fulfillment returns a holder-owned `SubagentRun`; provider rejection owns unpublished startup rollback, while post-publication turn or infrastructure faults settle through the run. Continuable children never enter through this operation. |
| `retainFailedCleanup(parent, run)` | Transfer failed foreground cleanup to the originating service and exact parent. Later admission and service disposal join it; holder-owned background runs keep their controls. A foreign runtime or parent is refused. The returned release confirmation is observed asynchronously. |
| `startContinuable(spec)` | Establish one durable continuable child and deliver its initial prompt. Resolves with `{ childId, name, messageId }` when the child's inbox accepts that prompt, without waiting for the turn to start or for the message to reach the Session log; any earlier failure rejects with no ids and rolls the child back entirely, including its sibling-name reservation. `spec.name` requests a durable name unique among the creator's children — 1–32 lower-case letters, digits, or hyphens starting with a letter, other than `lead` — and omission selects the first free `agent-N`; the resolved `name` is the model-facing path from the tree root, or the child Session id when any link below the root is unnamed. A caller-reserved `childId` is rejected when the live registries or configured persistence already own it. Requires `ctx.agents`, session persistence, and a provider with the `prepareContinuable` capability. Replacing its registration during preparation rejects the start with `PROVIDER_CHANGED`. |
| `sendMessage(sender, targetId, content, { signal })` | Steer one model-authored message from the exact live `sender` to another member of the sender's subagent tree — the root, a sibling, a deeper descendant, or the sender's own parent — and return the accepted `MessageId`. The sender must be the live tree root or a resident continuable member; the target must belong to the same tree and cannot be the sender itself. A running target admits the message at its nearest step boundary; an idle target starts a turn; an absent member cold-resumes under the shared tree root without requiring its own creator live. The service derives durable `{ kind: 'agent-message', form: 'relay', senderSessionId }` attribution from the sender and never treats it as authority. Host protocols (browser prompts, Teams) queue distinct direct-child turns through the internal symbol-keyed adapter in `src/internal.ts` (`queueHostSubagentPrompt`) instead of impersonating an Agent sender; that path admits upload-shaped images before delivery, and a resolved text-only child model rejects an image without creating a partial user message. Requires `ctx.agents`; cold resume also requires session persistence. |
| `rootOf(caller)` | Resolve the exact live Agent at the root of the caller's subagent tree. A root is the caller itself when it never became a subagent member; a member's root stays reachable only while that exact root Agent is live. Rejects `UNAUTHORIZED` for a stale caller or a member whose tree root is not live. |
| `namesOf(agent)` | Report the model-facing names of a live member and its direct creator: `lead` and no parent for the root; a member's slash-separated path — or raw Session id where a historical catalog link was unnamed — and its creator's name by the same rule. |
| `resolveName(caller, name, signal?)` | Resolve one model-facing name or Session id into the durable member id it addresses. `lead` names the caller's tree root and a slash-separated path walks committed catalog names from it; a simple name matching no committed entry falls back to the raw Session id; an unmatched slash path rejects `AGENT_NAME_NOT_FOUND`. Resolution grants no authority — `sendMessage()` re-checks tree membership. |
| `interrupt(targetSessionId, authority)` | Interrupt one live continuable child's current turn under a human durable parent address (`{ kind: 'user', parentSessionId }`) or an exact live ancestor Agent (`{ kind: 'ancestor', agent }`). Admission is synchronous and the effect asynchronous: it issues `Agent.cancel(cause, { keepInbox: true })` and returns without waiting for the target to observe the signal. Unclaimed pending inbox work, the Activation, and published descendants are preserved; work already claimed into the interrupted turn is not requeued. An absent target is an accepted no-op; a wrong parent address or a stale, self-targeting, or non-ancestor caller rejects with `UNAUTHORIZED`. |
| `drainContinuableDescendants(parents)` | Close admission below exact live host-owned parent Agents, stop only their visible continuable descendants, await materializations admitted below those roots through publication or rollback, then release the selected forests child-first. The cutoff lasts until each exact parent leaves the registry; unrelated parent forests and manager-wide admission remain live. |
| `drainContinuableChildren(parent, childIds)` | Release only the named resident continuable direct children of one exact live parent, recursively and child-first. It does not close admission or touch siblings, accepts absent ids as no-ops, and rejects a resident child owned by another parent. This is teardown, so unlike `interrupt()` it does not preserve pending inbox work. |
| `listChildren(parentSessionId, signal?)` | List direct session-backed subagents with their `one-shot`/`continuable` mode, `running`/`inactive` activity, origin-classified one-level `hasChildren` hint, and per-child diagnostics, ordered by `createdAt` then id, without loading or resuming them. Reads the live session store and optional session persistence directly (live-only enumeration when persistence is absent) and requires the mounted `sessionProjections` registry; it does not require `ctx.agents`, the continuation manager, or any query service. Cold inspection admission is capped at 10,000 candidates and 16 MiB of serialized headers; an oversized listing fails with `SUBAGENT_LIST_CAPACITY_EXCEEDED` before per-child reads begin. |
| `listDescendants(rootSessionId, signal?)` | Flatten the root's complete session tree in stable pre-order from the same live-preferred corpus, adding each subagent entry's durable `parentId`, root-relative `depth`, and slash-separated catalog `path` — absent when the member or an ancestor below the root recorded no name or its creator's catalog is unreadable. Ordinary sessions and one-shot children remain traversal nodes so continuable descendants below them are discovered. Identity, diagnostics, dependencies, and cancellation follow `listChildren()`. |

Browser catalog, prompt and interrupt requests retain the collaboration provider that authorized them. Provider withdrawal cancels pending reads and delivery before inbox acceptance; a replacement provider cannot adopt the old request. Catalog reads withhold data after withdrawal, and control requests report `collaboration-forbidden` with reason `gateway-unavailable`. Carrier cancellation retains `gateway/cancelled`. Accepted messages remain owned by the continuation manager.

`SubagentStartRequest.label` is an optional short durable display label for a session-backed one-shot child. Model-facing delegation supplies its existing `description`; lower-level callers need not invent presentation metadata. Continuable starts always carry their own required label. `signal` is required and is the canonical cancellation channel for a one-shot `start`. An abort before publication makes `start()` reject after rollback; an abort after publication cancels the returned run's remaining turn work without hiding its id. The request may also select a model, require structured output, cap delegation depth, or select a child preset. For a continuable start or an Agent-to-Agent message, the caller signal owns lookup, materialization, and admission only until inbox acceptance; afterward the manager owns the Activation independently, so later caller cancellation neither cancels the accepted turn nor disposes the child.

Agent-message authority is shared tree membership: the sender must be the exact live root Agent or a resident continuable member, and the target must be another member of the same tree. Membership comes from the resident Activation's recorded lineage or, for an absent target, its durable creation ancestry verified through each creator's committed catalog before reconstruction — a cold-resumed member joins the live root's residency without requiring its own creator live. Admission is re-checked in the final no-await inbox-admission span, so a root unregistered during materialization cannot authorize delivery. The recorded `source` names who supplied the delivered message and grants no authority; `resolveName()` maps a name to a Session id without granting any either.

Same-process requests, descriptors, results, and event payloads are trusted typed values borrowed as immutable. The service does not clone or freeze them; serialization and hostile-input validation belong at actual process, worker, persistence, and model boundaries.

<a id="configuration"></a>
## Configuration

| Key | Contract |
|---|---|
| `maxContinuableActivations` | Positive safe-integer limit for resident plus materializing continuable Activations in one runtime; default `128`. |
| `maxContinuableActivationsPerParent` | Positive safe-integer limit for resident plus materializing continuable Activations with one direct parent Session; default `32`. |
| `maxActiveSubagents` | Positive safe-integer limit for resident plus materializing continuable Activations sharing one live subagent tree root; default `8`. |
| `maxDepth` | Non-negative safe-integer delegation depth supplied to delegation tools that omit their own; default `1`. |

The plugin registers the `subagent` settings section with this same `Config` schema and its `cordis.yml` entry as the composition `base`; a field present in the user layer overrides that entry and a reset clears the override. `maxDepth` defaults to `1` and supplies the delegation tools' depth when their own configuration omits it. An explicit tool depth, including `provider-managed`, takes precedence. Depth `0` disables delegation through tools inheriting this setting; depth `1` permits direct children only. Changes apply on the next delegation attempt. Direct service callers continue to supply their own optional request depth.

Project managers may edit only `maxDepth` and `maxActiveSubagents` through Gateway settings. Other members cannot write; continuation activation budgets remain deployment-managed. The Web Plugins settings card exposes the two limits with independent reset and help.

Materialization reserves both residency slots before creating or resuming an Agent. Exceeding either residency limit rejects with `ACTIVATION_CAPACITY_EXCEEDED`; rollback or final Activation disposal releases the slot, while durable inactive child Sessions consume no slot.

`maxActiveSubagents` limits live continuable Activations inside one subagent tree — a separate axis from the residency quotas above. The pool keys on the exact live tree root resolved by `rootOf()`: the root starts a pool shared by every member it ever admits, and since the root is never itself a resident Activation it consumes no slot. Fresh creation and cold resume reserve before reconstructing the Agent, and cleanup returns the slot after handle disposal. A waiting member, pending inbox work, and an Activation being stopped still occupy slots. Messages to a resident member reuse its slot. One-shot and external-provider runs are outside this limit. Depth remains the delegation tool's separate policy.

The current `maxActiveSubagents` value is sampled before every new or cold-resumed Activation. Raising it admits more children in existing trees; lowering it leaves resident children running and refuses further admissions until usage is below the limit. At capacity, creation or cold resume rejects with `ACTIVATION_LIMIT_REACHED` (browser prompts receive `subagent/delivery-unavailable`): wait for a child to finish or continue using the existing agents. Admission does not queue, because a parent waiting for descendants must not wait for its own occupied slot. Slots are process-local and do not constrain cumulative Session history or token usage.

<a id="capabilities"></a>
## Capabilities

Start-time features are advertised in `provider.capabilities` because the service must reject an unsupported one-shot request before child creation:

- `outputSchema` — enforce a structured final result, for one-shot and continuable starts alike.
- `depthLimit` — enforce `maxDepth`.
- `agentPreset` — mount an independently selected child preset.
- `agentOptions` — override supported child model settings.

Every in-process child is composed by one call, `applyChildComposition(childCtx, parent, composition)`, which either mounts the child's independently selected preset or joins the parent's agent-preset composition before applying the child's persisted descriptor overrides. The join is what gives the child its capabilities: with every model-facing row on the agent plane, a child that joined nothing would reach the model with an empty tool registry ([`dsh-agent-preset-registry`](../../preset/agent-preset-registry/README.md)). Taking the parent as a parameter is deliberate — it makes composing a child WITHOUT that join unrepresentable at the call sites, which is the defect the one call exists to prevent. A deployment composing no preset roster joins nothing and needs nothing: its model-facing rows sit in the host composition, where the child already resolves them through the tool registry's global layer.

`childSessionMeta()` records the joined preset id on the child's durable header for the same reason a top-level session records its own: the preset decides the tool schemas and prompt sections the model saw, so a cold read of the child's history has to rebuild that composition rather than the deployment default. An independently selected preset supplies its own id; otherwise the id is read from the parent's live scope chain, not from the parent header, because a parent that switched preset while blank runs on the newer composition while its header still names the older one.

<a id="child-presets"></a>
## Child presets

In-process spawn accepts an independent `agentPreset`; fork and external backends reject this option. Without a selection, a local child joins the parent's current preset revision. An explicit id mounts the currently mounted revision, even when that id matches the parent's. Configure model choices through [`dsh-tool-subagent`](../tool-subagent/README.md) and persona and tools in the [preset composition](../../preset/agent-preset-registry/README.md). Cold resume preserves persona and tool restrictions recorded in historical child descriptors.

Continuable creation is the optional `SubagentProvider.prepareContinuable?()` method: its presence is the capability check, so the service rejects a configured continuable start on a provider without it, while a provider that has it may still serve ordinary one-shot delegations. The method returns only a detached `ContinuableCreateSpec` (`{ seed? }`) — data, never a capability: it carries no Agent, `AgentHandle`, prompt delivery, result, disposal, or resume operation, because the continuation manager owns identity reservation, composition, Agent creation, prompt delivery, cold resume, ownership, and disposal after preparation. A one-shot `SubagentRun` represents one disposable foreground delegation with one result and no cold-resume operation. The service may invoke one provider concurrently for distinct siblings: each start or preparation owns its mutable state and cancellation path, and one operation's failure, result, or cleanup must not settle or release another. A provider may queue its own capacity internally without changing that independence contract.

A continuable start may also carry `outputSchema` when the provider advertises the capability: the manager attaches the same scoped `structured_output` capture an in-process one-shot uses (`attachStructuredRuntime` in `src/structured.ts`, shared with the in-process driver package). The schema budgets one activation's result contract, so the durable descriptor omits it and a cold resume restores none. Capture commits only after the authoritative tool result accepts a schema-valid call, and only once the child's inbox queues and its owned descendants are empty; child-bound input stays closed from capture staging through that result, reopening when the call is rejected. A child that ends without a committed capture settles `error`, and a committed value rides the settlement notice as `Structured result: <JSON>`.

<a id="the-durable-descriptor"></a>
## The durable descriptor

The Service Definition owns the versioned `subagent/descriptor` session event vocabulary (`src/descriptor.ts`): `snapshotSubagentDescriptor()` validates and detaches the record before provider work, and `foldSubagentDescriptor()` validates the complete current-version payload before recovering it from a loaded child log. Every local session-backed start appends one descriptor with the provider name and lifecycle `mode`. A `one-shot` descriptor optionally carries the caller-owned durable display `label`; a `continuable` descriptor requires its durable creation label and additionally records resolved child `agentOptions.provider`/`model` and optional `persona`/`toolFilter` for cold resume. These are explicit fields, never the merge-extensible `AgentOptions` object, so an unrelated extension value cannot break continuation. The descriptor omits `subagentDepth` (the persisted header's `delegationDepth` is the monotone floor) and `outputSchema` (an Activation's result contract). The event is log-only: no `surfaceOp`, absent from model history, and retained by the append-only log across compaction. Malformed current-version payloads are corrupt; unsupported versions cannot be classified by this runtime.

<a id="restoring-child-composition"></a>
## Restoring child composition

An independently selected spawn records `agent-preset/selected` before its first own `subagent/descriptor`. Cold resume excludes the inherited event prefix and checks that ordering, then reads the preset id from the existing `agentPreset` projection. It mounts that id without requiring the original subagent provider to remain registered. A missing or broken selected preset rejects restoration; it does not fall back to the parent or deployment default.

Logs without that selection before the first own descriptor inherit the exact live creator’s composition when available. If the creator is offline, recovery uses a compatible live root composition or the recorded local preset. Recovery refuses an SSH child if no matching live composition supplies its target. A header preset id, an inherited selection, or a selection after the descriptor does not make a child independently selected. Independent cold resume uses the currently discovered preset. For an SSH child, both initial delegation and cold recovery require a live owner on the recorded target and a current mount of the selected preset in that owner’s authorized realm.

<a id="delegation-depth"></a>
## Delegation depth

The seam owns the depth vocabulary shared by Service Providers and Consumers: the `AgentOptions.subagentDepth` declaration, `assertSubagentMaxDepth`, and `delegationDepthOf(agent)`. The persisted `SessionHeader.delegationDepth` is authoritative and monotone — runtime options may deepen the count but never lower it, so a resumed child cannot be re-counted as top-level.

`inheritsParentContext` is descriptive rather than enforceable. It says only whether the child sees completed parent conversation history (`fork` does; `spawn` and the out-of-process one-shot providers do not), not whether it inherits tools, services, or authority.

<a id="delegated-policy"></a>
## Delegated policy

Both in-process delegation paths fix the child's permission scope at the delegation boundary through the shared child-agent helpers. `captureDelegatedPolicyOverrides(parent)` snapshots the parent session's explicit sandbox override (`sandboxPolicy.overrideOf()`) and pins the child's approval policy to `'never'` whenever the approval capability is composed — regardless of the parent's own policy — so a delegated child acts only within its inherited sandbox scope and every ask (for example a `sandbox_permissions` escalation) is rejected deterministically instead of waiting on a prompt no one is watching (both services are optional `ctx.get` consumers). `appendDelegatedPolicyOverrides()` writes each value onto the child's own log during unpublished setup, after any fork seed — so fresh policy wins stale seed state and the child's effective policy stays reconstructable from its log alone. A captured execution scope persists through the mounted execution-authority writer (`inherit`), which emits the `gateway/scoped-execution` reader admission before the first scoped event; sandbox and approval pins land as `source: 'delegation'` `sandbox/mode` / `approval/policy` events. The sandbox deployment default is never copied: an unswitched parent stamps no `sandbox/mode` and its child follows the deployment default dynamically. A continuable start captures before its first await and seeds only fresh materialization; a cold resume replays the persisted delegation events instead of re-capturing the parent, so a parent switch after creation never retroactively changes a durable child. Every in-process child also receives a scoped runtime-context statement (`subagent:delegation`) telling it the scope is fixed and that a task needing wider access ends with a reported limitation, not retries. See the [one-shot](../../../.agents/notes/implemented/feature/2026-07-25-subagent-policy-inheritance.md) and [continuable](../../../.agents/notes/implemented/feature/2026-08-10-continuable-subagent-policy-inheritance.md) delegation-policy Agent Notes.

`requiresParentModelControl()` identifies model authorization, resource admission or execution authority installed or required in a Context. SDK and Codex providers use it to retain parent control; `assertExternalModelExecution()` refuses opaque external execution whenever it applies to the registration or actual Agent Context. Reserving an external process or turn cannot establish per-request policy, capacity or usage attribution. ACP and Claude Code member routes use `llm/orchestration`; an unsupported governed turn refuses before model admission, including while capacity is exhausted. Missing required model policy remains `MODEL_POLICY_UNAVAILABLE`. Governed runtimes use an in-process backend, a managed SDK child, or [Codex with parent model control](../subagent-codex/README.md#configuration). Claude Code and opaque ACP remain unsupported. Independent external compositions remain available.

<a id="one-shot-ownership-and-lifecycle"></a>
## One-shot ownership and lifecycle

`provider.start(request): Promise<SubagentRun>` is the ownership-transfer boundary; the delegation tool also uses it inside its one-shot Task-backed background path. Before fulfillment, the provider owns setup and must cancel, roll back, and quiesce unpublished resources on every failure. After fulfillment, the caller owns the run and must call `dispose()` on every path; remaining prompt and turn work belongs to `SubagentRun.result`.

`SubagentRun.result` resolves to `{ output, structured?, diagnostic?, stopReason }`. Child-level failures resolve with a non-`completed` reason; only an infrastructure fault that the seam cannot represent may reject. A provider may add a safe `diagnostic` to a non-completed result after removing tool inputs, file contents, environment values, credentials, and raw protocol payloads and limiting the complete text to 4096 UTF-8 bytes. The common result type does not define provider categories or lifecycle stages: an out-of-process provider may derive fixed display text from its version-pinned structured product facts and an observed process outcome, while consumers render that text without parsing it. The field is not assistant output: consumers present it separately, and it does not enter `subagent/end.lastAssistantMessage`. `dispose()` is idempotent, cancels remaining work, and waits for both result settlement and child-resource quiescence. A result rejection remains on `result`; `dispose()` rejects only for an independent resource-release failure. `output` and the `subagent/end` event's `lastAssistantMessage` use the exported `AssistantOutputFold`/`finalAssistantOutput` helpers to select the child's last non-empty assistant message, or its accumulated assistant text when no such message exists. `output` is `[]` and the event field is absent when the child produced neither ([`SubagentResult`](../../../docs/subsystems/subagent.md#the-terminal-result-subagentresult) owns the terminal result contract).

A local run publishes an ordinary child agent/session before `start()` fulfills, returns that shared session id as `SubagentRun.id`, exposes the exact child as `SubagentRun.localAgent`, records `request.parent.session.id` in the child's `parentSession` header, and appends the resolved descriptor inside its initial turn. Remote providers instead mint a parent-scoped lifecycle id and return `localAgent: undefined`; without a local child session, their one-shot runs are not part of trace-backed enumeration.

Rejected one-shot cleanup retains its original holder. Pending and successful disposal remain shared; another call can retry a rejected backend teardown or resource completion without starting a new child ([SDK resource ownership](../../../.agents/notes/implemented/architecture/2026-10-24-sdk-subagent-process-ownership.md)). A foreground caller hands failed cleanup to `retainFailedCleanup(parent, run)` before releasing its handle. The runtime retains that cleanup under the exact parent; a catalog publication failure transfers automatically. Another start for that parent retries handed-back failures; continued failure refuses new allocation. Concurrent retries share one attempt. Cleanup handed back during retry collection or a pending retry is checked again before provider dispatch. Service disposal also drains newly transferred cleanup; its idle-release check remains registered until the drain settles. A recreated Agent with the same Session id has separate ownership.

Adopted failures retain an idle-release veto and recovery registration in the original parent scope after runtime removal. Replacement runtimes join original cleanup before allocating more work for that exact parent. Parent teardown retries retained cleanup and joins transfers made during the wait, including operations from retired runtimes. An existing recovery accepts the original owner's retry operation through `subagent/cleanup-retain`; handles stay with their owners. A departing parent creates no registration. An unaccepted late hand-back starts its original lease's coalescing retry; failure retains occupation. Other parents remain independent.

The foreground tool uses `withSubagentForeground()` from the internal Host adapters to keep result collection and failed-cleanup transfer inside the originating service drain. Withdrawal waits for that Consumer before retrying adopted cleanup.

Runtime withdrawal refuses new starts, cancels pending directory preparation and provider startup, and waits for their settlement before removing the idle-release check. A provider publication received after cancellation is disposed before refusal; failed rollback transfers to retained cleanup. Once a run reaches its holder, runtime withdrawal leaves its caller cancellation and ownership intact.

Caller cancellation and the exact provider registration are checked after preparation and cleanup, immediately before backend dispatch. Re-registering the same provider object cannot authorize an earlier waiting request. See the [admission cleanup decision](../../../.agents/notes/implemented/bug-fix/2026-11-01-subagent-admission-cleanup.md).

<a id="continuable-children-and-activations"></a>
## Continuable children and Activations

A browser retry with the same request ID, participant and accepted content returns the original message ID, even after disposal. A different payload with that ID is rejected. The Host checks the parent and child before returning a receipt and excludes the inherited log prefix.

A continuable child has one durable Session and at most one process-local **Activation** — one residency epoch for a reconstructed child Agent, not a request, result, cancellation, or Task boundary. The Agent inbox is the only turn queue, so the continuation manager owns residency while the Agent loop owns all turn ordering and execution. No continuable path creates a Task or an intermediate result-bearing wrapper.

The manager derives three internal residency conditions from Agent quiescence and the owned-child set rather than maintaining a second state machine: running (an active admission, open turn, or waking inbox work), waiting (quiescent but still owning at least one undisposed child), and settled (quiescent with every owned child disposed, so the manager disposes the `AgentHandle` and removes the Activation). A model-authored `sendMessage()` reaches any other member of the sender's tree through Steer: a running target admits it at its nearest step boundary, an idle target starts a turn, and an absent member cold-resumes a new Activation under the shared tree root. Host-protocol prompts keep the Queue path (`Agent.followup()`, one later FIFO turn) through the internal adapter.

The manager reserves the child identity, resolves the durable descriptor, calls `ctx.agents.create()` (or `ctx.agents.resume()` for cold resume) through a private activation-owner scope, installs the returned `AgentHandle` in the Activation, establishes any continuable-parent ownership, and then submits the prompt. Cold resume never dispatches through a provider because the persisted Session already holds the initial prefix and the folded descriptor is the whole reconstruction input.

### External-runtime members

A provider whose runtime lives outside the harness (Claude Agent SDK, Codex app-server, a resume-capable ACP agent) can still host continuable children: `prepareContinuable` marks the capability and contributes detached data only, while the continuation manager keeps owning the in-process child Agent. The provider additionally registers an `LlmAdapter` route and advertises `agentRouteDefaults`, so each member model call becomes one turn on the durable external session keyed by the child's Session id.

`@deepseek-ai/dsh-subagent/external` holds the shared member machinery: an append-only JSONL binding store (child session ↔ external session plus the pending prompt and consumed cursor), the trailing-user prompt window, and the recovery rule — a settled external answer replays without resending, a provably absent prompt resends once, and an unprovable outcome drops with `EXTERNAL_TURN_OUTCOME_UNKNOWN` rather than risking a duplicate delivery.

`ExternalBindingStore.selectModel()` persists an immutable `ExternalModelSelection` before publication: native authentication or one registered upstream provider/model. `modelSelection()` returns a detached value after reload; conflicting, malformed or late selections reject. Providers must refuse adopting a legacy native binding into a new model authority.

`resolveChildExecution` selects workspace and target from the actual Agent’s Session; `externalMemberAgent` refuses model requests without an active owner. External bindings record canonical cwd and target before first launch and reject changes on resume. Corrupt storage or read failure blocks execution instead of becoming an empty store. Legacy bindings without target evidence remain intact but cannot resume automatically.

Idle Session release waits for pending delegation and retained one-shot runs, including their resource disposal after results settle. Continuable materialization and resident children also veto release. Removal reservations reject new delegation, while ordinary stop and cancellation retain their existing behavior.

When a provider acknowledges a turn identity, the shared driver persists it in the pending record before accepting completion. Older records without that identity do not gain inferred proof from matching prompt text.

### Settlement delivery

When a resident Activation settles, the manager tells the child's durable direct parent, in the parent's own turn stream, that the child produced everything it is going to. Delivery is unconditional for every child whose id a caller actually received: it does not consider whether the child ever sent a message back, because the endings that most need an account — a token ceiling, a model failure, cancellation, teardown — are exactly the ones where the child never got to choose. A materialization rolled back before its first accepted message stays silent, since that caller was told the child was not established. The message carries the epoch's stop reason, its final assistant content when it produced any, a serialized `Structured result:` block for a committed structured value, and a provider-authored diagnostic when one exists, and durable source `{ kind: 'subagent-settled', form: 'notice', senderSessionId: <child-id> }` — a different source kind from a child-authored `subagent-report`, so a transcript never credits the child with words the runtime wrote.

Two ordering rules make the delivery reliable rather than lucky, and both are why this belongs to the manager instead of an external `subagent/end` listener. First, the send happens **before** the child's ownership release, while the parent still counts the child and is therefore structurally unable to be judged settled. Second, a parent that is itself a resident Activation receives the message through the same waking-admission accounting as a child-to-parent message, so the window between the synchronous send and the microtask that admits it is not mistaken for quiescence — `Agent.status` folds context maintenance into `idle`, and a waking send behind maintenance only arms a deferred wake. Without either rule the parent can be disposed with the notice still in an inbox that `cancel()` clears, which loses it silently.

An idle parent receives the notice as one ordinary later turn. A busy parent is steered into its nearest step boundary instead, so several children settling together cost one step rather than one turn each; steering rather than injecting also means a driver that retires between the status read and the send still claims the message. A parent whose own lineage is already draining receives the notice by injection, with no wake at all: `Agent.followup()` on a quiescent parent starts a turn and `cancel()` does not arm against a later one, so waking during teardown would spend a model request on an Agent its host is about to dispose — once per tree layer, since each layer's notice then wakes the layer above it. The injected message reaches a parent that is still reading its inbox, and the log records the account either way, but it does not outlive that parent's own disposal: `AgentHandle.dispose()` is a `keepInbox: false` cancel, which durably cancels an unclaimed notice. A resumed parent therefore has no pending notice to read: `list_agents` tells it which children exist and whether each is live or stored, while the outcome itself stays in the child's own Session, which a `send_message` reaches by resuming that child. A parent that has left the registry is not an error: the notice is dropped and the child's own Session remains the durable record. Delivery never blocks or fails teardown — a rejected send is logged, because retaining a child to retry a notice would pin its whole ancestry in `waiting` forever. Headless hosts repeat `agent.whenIdle()` and `waitForChildren(agent)` until no child work remains and the parent stays idle with an unchanged Session sequence across the child check, so completion notices can produce the final parent answer.

A continuation-managed parent Activation records each child Session id in an `ownedChildren` set before the child can run and disposes only after every owned child Activation completes `AgentHandle` disposal (child-first). Teardown propagates Agent cancellation top-down before awaiting slow descendants, while handle release remains child-first. Top-level and other non-continuation Agents have no Activation and stay outside this waiting graph. Final settlement awaits a best-effort `ctx.sessions.flush(child.session)` before handle disposal. A listener rejection is logged without failing the Activation because listener participation does not identify a persistence backend; the persisted state may therefore be missing or stale on resume.

The Agent registry binding installs the Workspace archive listeners for this runtime. They report running subagent descendants at every depth and cancel each with the parent cause; idle intermediates preserve lineage, while independent forks stay outside it. A failed child cancellation is reported without stopping sibling cancellation, including when the thrown value cannot be rendered. Unloading the binding unregisters both listeners.

<a id="parent-owned-catalog"></a>
## Parent-owned catalog

Within a single listing, siblings share one lookup of their parent's catalog. Traversing descendants skips the starting agent even if a stored parent chain contains a cycle.

Successful child creation appends a `subagent/catalog` fact to the parent Session. One-shot local creation records it after the provider returns; continuable creation records it after initial inbox admission and before returning the child id, carrying the claimed sibling name as a version-3 `continuable` leaf. An external execution — a run with no local child Session — instead records a version-2 `external` leaf carrying the provider-minted id and caller label, so descendant discovery lists remote work beside local children; version-1 `unknown` entries from synchronized catalogs are accepted as leaves too. Failure releases the child without publishing a compensating catalog event. A one-shot catalog append failure rejects the run and preserves the catalog error; disposal failures are logged separately with contained text conversion. The `subagentCatalog` projection excludes fork-inherited facts and exposes a direct-child list through `projections.values.subagentCatalog` in Session observations and client snapshots. Invalid own catalog payloads, including unsupported versions, reject projection restoration. Its immutable storage and checkpoint validation use [`dsh-chunked-list`](../../util/chunked-list/README.md). Its view preserves parent catalog event order in O(D) time for D facts. [The parent-catalog decision](../../../.agents/notes/implemented/architecture/2026-09-01-parent-owned-subagent-catalog.md) owns ordering, persistence costs, and alternatives.

<a id="agent-names"></a>
## Agent names

Version 3 catalog entries store a durable `name` with the child record. Entries from versions 0–2 can omit it. Names are unique among siblings and contain 1–32 lowercase letters, digits or hyphens, starting with a letter. The root reserves `lead`. `startContinuable()` claims the requested `spec.name` synchronously before startup awaits, so concurrently created siblings cannot share it; an invalid name rejects with `INVALID_AGENT_NAME`, a taken one with `DUPLICATE_AGENT_NAME`, and omission selects the first free `agent-N`. Rollback releases the claim; catalog commit makes it durable. A member's full model-facing name is the slash-separated path of sibling names from the root — `reviewer/checker` — while a member at or below a historically unnamed link reports its Session id instead. Session ids remain the execution identity for routing, persistence, and authorization; names are how members address each other, so `resolveName()` reads committed catalogs from the live root and grants no authority.

<a id="lifecycle-events"></a>
## Lifecycle events

The service emits a `subagent/start`/`subagent/end` pair for each one-shot run and each resident continuable Activation epoch, so continuable children are observable with the same vocabulary as one-shot runs without exposing whether the manager materialized, woke, or cold-resumed them. For a one-shot start it attaches the result observer before the synchronous `subagent/start`, so even an already-settled child still produces `subagent/start` before `subagent/end`; a continuable epoch that fails before residency emits neither edge. The pair shares a service-minted `runId`; the `local` flag is snapshotted from the provider's exact `localAgent` (always true for a continuable child), so observers never infer run identity or locality from reusable provider/session names. The `provider` field contains the provider name recorded when the child was first created rather than claiming current registration: an accepted one-shot run may settle after provider removal, and a cold-resumed epoch reads the initial provider name from its descriptor without calling or registering that provider.

Run events are scoped to the delegating parent. Every listener is independently contained: a synchronous throw or rejected returned promise is logged without starving peer listeners or changing the run.

Provider additions and removals also emit `subagent/provider-added` and `subagent/provider-removed`. Consumers such as the model-facing tool use those events because Cordis may load sibling plugins concurrently; configuration order does not prove registration order.

Continuable children do not create `SubagentRun` or Jobs. The continuation manager directly owns one process-local Activation and retained `AgentHandle` per resident child Session, uses the Agent inbox as the only FIFO, and cold-resumes from the durable descriptor. Shared tree membership authorizes model messaging: the exact live tree root or any resident continuable member may target another member of its tree; the manager derives settlement recipients from durable `parentSession`, and `MessageSource` records the sender without granting authority. Interrupt authority is deliberately wider than delivery authority: a human presents the durable direct-parent address so a live child stays stoppable while its parent Agent is offline, and any exact live ancestor recorded in the Activation's materialization lineage may stop its descendant, because stopping a turn is idempotent and delivers no content.

When `ctx.sessionProjections` is available, the service registers two projection units. `subagentTiming` resets at each descriptor so a fork seed's ancestor work cannot enter the child's total, then accumulates `turn/start` → `turn/end` active time and retains same-cut `active.since` and `active.through` bounds for an open turn; while that turn remains open, `active.through` follows the latest folded event, giving an inactive consumer a conservative crash bound without mixing in newer session metadata. `subagent` folds the durable identity — mode plus creation label — from `subagent/descriptor` events with the same last-wins reset discipline, so a fork seed's ancestor descriptor stands only until the child's own overrides it; a malformed or unrecognized-version payload folds to the serializable `null` sentinel — indistinguishable from a log with no descriptor, and surviving every JSON push frame so a consumer replaces a stale identity instead of keeping it — and never throws.

<a id="collection-model"></a>
## Collection model

One-shot background settlement releases the child after a result rejection and retains both result and disposal failures. A failure value that cannot be rendered uses a fixed label without skipping disposal or rejecting the job outcome.

The model-facing tool collects synchronously by default: it awaits the child result and disposes the run before returning. One-shot background delegation registers a plain Task in the tool, whose generic status, collection, and cancellation tools own later interaction, and persists its model-supplied `description` as the optional display label. Continuable background delegation calls `ctx.subagents.startContinuable()` and returns the child's durable name alongside its session and message ids; the child owns its own turns from inbox acceptance, so there is no Task and no result promise — a caller sends later work with the `send_message` tool, and `interrupt()` stops only the current turn without disposing the child, and the durable child Session remains the source of the child's detailed output. The continuation manager exists only while `ctx.agents` is available, and session persistence is resolved per continuation operation. Independently, `listChildren()` enumerates the live-preferred merge of the live session store and optional session persistence — live-only when persistence is absent, since a cold child cannot be resumed then either — and serves each child's durable mode/label from the registered `subagent` projection unit: the registry's watermark snapshot for a live child; for a cold one, a durable projection-cache row when it serves an own-suffix identity — its `seq` gate proves the value postdates the fork seed, where a child's own descriptor is immutable once appended — else one bounded-concurrency persistence inspection folded through the registry, whose result must still name the enumerated lifecycle (a re-published id degrades to a `corrupt` diagnostic). A throwing cache read renders no verdict — the cache is derived data — and silently falls through to that authoritative re-fold. The projection fold is the single classification authority; listing parses no descriptor itself. A served identity produces a child row; a settled candidate whose fold served no identity is a `corrupt` diagnostic, a failed inspection is a transient `unavailable` retried on the next listing, and a running candidate without an identity yet is omitted (the creation window before its descriptor is appended). It never consults the continuation manager, Agent registrations, Activations, or providers. Each child row derives its read-time `hasChildren` hint from merged headers carrying durable `origin: 'subagent'`; it does not read descendant event logs, and the descriptor-backed child catalog remains authoritative when expanded. Service consumers such as a UI can retain both modes and choose a fallback for an unlabeled one-shot child; the model-facing `list_agents` tool walks `listDescendants()` from the live tree root and renders only the root and `continuable` entries, refining `running`/`inactive` through the live Agent registry. The listing forwards the caller's signal to every persistence read, checks cancellation around each of those awaits, and reports every observed abort as `SubagentError` code `CANCELLED`; an unmounted projection registry fails loud with `SUBAGENT_CONTROL_PROJECTIONS_UNAVAILABLE`, and a missing session store with `SUBAGENT_CONTROL_SESSION_STORE_UNAVAILABLE`. See the [background subagent tasks Agent Note](../../../.agents/notes/implemented/feature/2026-07-08-background-subagent-tasks.md), the [continuable background subagents Agent Note](../../../.agents/notes/implemented/feature/2026-07-21-continuable-background-subagents.md), the [durable catalog Agent Note](../../../.agents/notes/implemented/feature/2026-07-22-durable-subagent-catalog-and-list-agents.md), the [merged-service Agent Note](../../../.agents/notes/implemented/simplification/2026-07-26-merge-subagent-control-service.md), the [capability-seam Agent Note](../../../.agents/notes/implemented/feature/2026-06-21-subagent-capability-seam.md), and `src/types.ts` for the complete contracts.

Continuable Activations await a best-effort final session flush without treating listener participation as durability confirmation. One-shot runs retain best-effort session checkpointing, so a completed one-shot child is discoverable after disposal only when its session actually reached persistence; the service does not invent a catalog entry from Task history when that checkpoint is absent.

Member-facing control operations follow the [application authorization requirement](../../context/collaboration/README.md#application-authorization).

<a id="model-experience"></a>
## Model Experience

### Settlement notice

#### What the model sees

One user-role parent message opening with the outcome — `Background subagent <name> finished and will do no further work unless you send it more.`, or the matching line for a child that was stopped, ran out of room, declined, or failed — followed by `Its closing message:` and the nonempty text blocks from the child's final assistant output, preserving their content and order. Reasoning and other nontext blocks are excluded; when no nonempty text remains, the notice says `It left no closing message.`, and when the child's last action was a message to that parent the notice says `It sent you a message just before finishing, so its closing message is omitted.` A committed structured result appends `Structured result: <JSON>` and a provider diagnostic appends its own text block, both independently of closing text. This runtime-owned notice is distinct from model-authored parent/child messages, which use `sendMessage()` and `AgentMessageSource`; delegation schemas and model controls belong to the Consumer packages.

#### Token effect

One notice per settled Activation in the parent's request, sized by the child's final text. A child that sends its own message and then settles costs the parent both.

#### KV Cache effect

Append-only in the parent: the notice follows its reusable request prefix. Reaching an idle parent starts one independent model request; reaching a busy one does not.

### Child delegation-scope statement

#### What the model sees

Every in-process child's runtime-context snapshot carries the `subagent:delegation` statement below, after the sandbox-policy and approval-policy sentences.

##### The delegation-scope statement

```markdown
You are a delegated subagent: your permission scope was fixed when you were started and cannot be widened from inside this session — operations that require approval are rejected automatically. When the job needs access beyond that scope, do not retry the denied operation; state the limitation in your reply so the delegating agent can handle it.
```

#### Token effect

One fixed statement in each child's runtime-context snapshot; none in the parent's requests.

#### KV Cache effect

Prefix-stable within a child: the statement never changes during the child's lifetime, so it is written once into the first runtime-context snapshot. Parent-side, no direct invalidation; the named tool consumers own any request-prefix changes.

## Known Limitations and Deferred Work

- Managed launches with `DSH_MANAGED_DATA_MANIFEST` register the shared external-member binding file before data writes. An invalid inventory refuses initialization; [inventory and backup rules](../../util/managed-data/README.md) govern retained roots and deployment approval.
- **ACP children remain one-shot and are not trace-enumerable** — an ACP run has no local child session in the parent's session corpus. An ACP `prepareContinuable` requires persisting the remote session id in provider-specific descriptor data and a per-child continuation advertisement, since ACP `loadSession` support is negotiated per child rather than established by the method's presence. Remote providers also require a separate Activation ownership contract with equivalent authenticated control and child-first quiescence before they support continuable children.
- **Model messaging stays within one tree and dies with its root** — `sendMessage()` requires the exact live tree root or a resident continuable member as sender, and the target must be another member of the same tree. The root itself is a valid target but cannot be cold-resumed: a member outliving its root loses tree access while its durable Session remains listable. Browser and Team prompts use the separate internal Queue adapter, and only `interrupt()` accepts a durable parent-address user authority, because stopping a turn is idempotent and delivers no content.
- **Only absent members cold-resume** — a missing member target materializes under the shared tree root from its durable creation ancestry without requiring its own creator live; the durable Sessions keep the full creation lineage, but residency always belongs to the live root's process.
- **Wake gap during cancellation convergence** — a waking message accepted after the interrupt signal is issued but before the active driver becomes idle remains queued until another waking send. Issue #1838 owns the agent-loop wake latch, which also affects ordinary session cancellation.
- **Process-local residency** — the Activation inbox and ownership graph do not coordinate two harness processes; concurrent access to one persistence store still requires a durable mailbox and cross-process lease protocol.
- **No replay of accepted-but-unlogged messages** — only messages written to the child Session log are reconstructable with the source that supplied them. A crash may lose an accepted initial prompt or later message that never reached the log; a later authorized message can cold-resume the child, but the lost message is not replayed automatically.
- **No durable member mailbox** — member messages require an exact live sender and a live tree root, and provide acceptance identity rather than exactly-once delivery or a read receipt.
- **Lifecycle events are observe-only** — a run-affecting `subagent/end` continuation or decision API waits for a concrete consumer.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
