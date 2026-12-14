# dsh-model-governance

English | [中文](README.zh.md)

Tree-external per-instance policy plugin. It loads the gateway-generated `model-governance.json`, publishes `ctx.modelAccess` and `ctx.modelProviderConfig`, registers Gateway-backed organization credentials as a read-only layer, enforces every `llm/stream` call before adapter dispatch, and commits usage to a crash-safe local outbox before reporting it to the bearer-authenticated loopback gateway intake. A running instance watches the policy's parent directory, so the Gateway's atomic replacement is applied without restarting the instance. Missing or malformed policy fails activation at boot; an invalid live replacement enters fail-closed mode until the next valid policy arrives.

The bundle mounts `dsh-gateway-runtime` for every Gateway-launched personal and project instance. Its peer service packages resolve from the host installation, so the plugin and the mounted runtime share one Cordis instance.

Policy and usage records contain no API key or prompt/response content. Organization credentials stay encrypted in the Gateway database and cross the authenticated loopback runtime API only when an adapter resolves their reference. Credential source distinguishes company and personal cost. Managed model requests use the actual initiating Agent’s execution authority, or immutable witnesses supplied by an already authorized Auto review. A captured callback without an explicit Session or current initiator uses fresh authorization from its live Agent. The outbox records one primary actor and `executionInputIds`. A request with several participants still creates one bill. Cold auxiliary requests without a live Agent remain explicitly unattributed. Missing managed authority, a retired captured Agent or incomplete Auto attribution refuses adapter dispatch.

Each admitted execution stream retains its original execution authority, executing Agent and billing witnesses through model preparation, capacity waits and physical requests. A replacement authority cannot approve that stream, including one returning identical fields. Fresh authorization must retain the billed input set and primary actor. Model checks confirm the issuer after asynchronous guards without querying authorization or reserving a model permit. The request checks and watcher publish fresh policy through the same ordered refresh. Observing an optional authority establishes managed behavior for this plugin lifetime, including after its removal.

Runtime infrastructure requests use an explicit Session only for tracing. Without caller-supplied `executionIdentity`, governance infers no actor, billing witness or Session from a current initiator, live Agent or copied message participant. Explicit billing proofs retain their existing checks. Runtime admission, required-service lifetime and model policy still apply; ordinary execution retains its initiator/Session conflict check. See the [infrastructure activity decision](../../.agents/notes/implemented/bug-fix/2026-11-01-infrastructure-model-activity.md).

The PostgreSQL intake validates the historical relationship between the witnesses, Session, Runtime, and primary actor. Project records retain project billing ownership and one activity actor. Personal records bill their account owner. Proof-bearing records keep their attribution. Legacy records without proof can retry once without unverifiable activity attribution. The intake returns HTTP 400 for invalid data or attribution. If that rejection persists, the original file moves atomically to `model-governance-outbox/rejected/` for inspection, and later records continue. Administrators can correct the report and return it to the queue with its original event ID. Database and content-volume outages return HTTP 503. Transport, authentication, throttling, and server failures stop the current pass and keep the original queued records. Intake deduplication prevents duplicate charges.

Personal settings commits also produce `model-registration` records for Provider/model creation, modification, and deletion. On mount, the plugin emits deterministic baseline records for identities already present in the user settings layer; replaying that baseline is idempotent across restarts. The records contain only route identities, action, scope, and timestamps; they never contain credential references' values, profile bodies, headers, prompts, or responses. They use the same outbox and intake token as usage records, while Gateway storage and administrator queries keep registration history separate from call usage. Project runtimes do not emit personal registration records. Each committed change gets a new event ID. Retries keep the original ID. If listing or removing outbox entries fails, the worker warns and leaves pending entries for the next pass.

Managed SDK child requests use `llm/delegated-stream` for the same live authorization, execution attribution and usage outbox as local calls. Global listeners cover isolated Session LLM services. The parent owns billing identity; the child retains its exact input log and transport.

Request contexts are isolated across iterator demand and closure. Governance tracks each admitted request from its first pull until its iterator settles. On unload, it cancels and closes the active iterators. It waits for their final usage writes before releasing request contexts and closing the outbox. Records awaiting an intake receipt remain on disk for retry. See the [execution ownership decision](../../.agents/notes/implemented/bug-fix/2026-11-01-model-request-execution.md).

## Organization Providers and credentials

The policy's `providers` array is the immutable enabled organization Provider snapshot consumed by LLM adapters. Organization route ids occupy the reserved `org-*` namespace and never enter editable user settings. The Gateway administration page reuses the complete Models settings plugin, so an administrator configures the protocol, endpoint, API key, model list, and model discovery through the same editor as a personal Provider, then configures role, user, and project defaults or route-specific exceptions. Each saved profile is persisted through the organization facade and projected into the snapshot; the governance page does not maintain a second, reduced Provider form. The Gateway facade and runtime loader validate the same managed pi-ai fields before persistence or publication: `compat` contains only `thinkingFormat` and `supportsReasoningEffort`, non-empty compat applies only to `openai-completions`, reasoning maps and thinking budgets use supported levels, retry policies use bounded backoff, and stream-idle timers fit Node's timer range. The publisher clones and recursively freezes the complete profile, so adapter Consumers cannot mutate headers, reasoning maps, retry configuration, modalities, or model entries in an active snapshot.

Managed Provider references are reserved in personal pi-ai settings. The credential layer resolves an active reference for the matching managed Provider route and base URL. The Gateway checks those coordinates against the current record in the same query that verifies Runtime access. Credential descriptions return availability. The adapter resolves the key for each dispatch.

Organization routes enumerate their models explicitly. `modelOverrides` is a catalog-route feature and is omitted from the organization editor; a non-empty value is rejected by both the Gateway settings facade and the runtime policy loader.

Personal runtimes combine authorized organization routes with user-declared personal BYOK routes. Project runtimes set `userDeclaredAllowed: false`; their model permissions come from the project default mode plus explicit route exceptions, so every member of one project runtime sees the same organization model set.

## Authorization decision order

For each `(provider, model)` route, the plugin decides in this order:

1. **Policy file unavailable** (invalid live reload) → deny with `POLICY_UNAVAILABLE`.
2. **Route listed in the policy catalog** → the catalog entry's `allowed` flag decides (a catalog denial cannot be overturned by a user-layer declaration).
3. **Route absent from the catalog and `userDeclaredAllowed` is `true`** → a provider declared by the settings user layer qualifies for personal BYOK. Each dispatch spends a credential from personal file storage or the personal workspace environment.
4. **Fallback to `defaultAllowed`** (the gateway now writes `false` for every role).

A forbidden route terminates the stream with `MODEL_FORBIDDEN` before provider dispatch. The `userDeclaredAllowed` flag is written by the gateway: `true` for personal runtimes, `false` for shared project runtimes.

## User-declared provider discovery

The plugin tracks provider routes the user layer of the instance's own settings document carries. The set is refreshed from `ctx.llm.listConfigurableProviders()` and `ctx.settings.describe()` on every `llm/adapters-updated` and `settings/document-updated` event, so a user adding a provider through the Settings UI takes effect without a restart.

## Model Experience

A forbidden route terminates the stream with `MODEL_FORBIDDEN` before provider dispatch. An initiating Agent whose identity disagrees with an explicit `sessionId` terminates with `MODEL_ATTRIBUTION_CONFLICT`. Missing or refused execution attribution terminates with `MODEL_EXECUTION_IDENTITY_FAILED`. The plugin adds no prompt content.

#### KV Cache effect

No direct effect.

## Live policy reload

The Gateway writes a complete policy to a temporary file and renames it into place. The plugin watches the parent directory, adds new Provider routes before replacing authorization, removes retired routes after authorization changes, and updates the usage intake destination from the same validated document. Entry checks, `llm/pre-dispatch` checks, and the watcher share one queue for asynchronous reads and publication. Calls arriving during a read share the next read. Cancelling a request releases only that caller's wait. Identical bytes reuse validation. One refresh publishes access rules, Provider configuration, and the usage intake destination from the same document. The final guard rechecks route access and actual execution authority after any resource wait, while retaining the prepared Provider generation. Once dispatch begins, a policy update does not replace its transport. A denied queued call emits one denied usage record. A malformed or missing live document denies new model requests and retains the last valid usage-intake destination until a valid document is published.

The policy owner becomes unavailable before shutdown awaits its watcher and outbox. Core model dispatch retains that owner's identity across middleware and admission waits and refuses withdrawal or replacement. Gateway runtime's root-lifetime requirement also refuses new calls while the provider is absent.

## Development

Build workspace declarations before this plugin’s `typecheck` or `build`. Gateway copies the tracked `lib` files into Runtime profiles. Run `npm run build --prefix plugins/dsh-model-governance` from the repository root to refresh those files after editing the plugin.

## Known Limitations and Deferred Work

- **Advisory quotas** — 80%/100% quota crossings notify but never reject an otherwise authorized call.
