---
description: "Authenticated Gateway request context and internal runtime transport for DeepSeek Harness"
kind: "package-reference"
---

# @deepseek-ai/dsh-gateway-runtime

English | [中文](README.zh.md)

Authenticated request context and private loopback transport for a Harness runtime launched by the Gateway. A launch credential binds the process to one organization, one personal or project runtime identity, and the Gateway key that verifies short-lived browser principals. Managed Gateway launches include the owning computer's ID in the credential. The Host reports it through `host.describe` so a directly opened conversation can recover a queued prompt under the original computer, Runtime and account.

The directory guard calls `verifyWorkspaceWrite` against the current inbox receipt and original message. The Gateway signature covers the organization, destination Runtime, chat, receipt, routing instructions and task text. Reply signatures cannot authorize changes. Directory permissions still apply at execution.

The plugin publishes settled Workspace metadata to the authenticated Gateway without transferring Session bodies. Personal Runtimes also require `apiProxy` and publish the root conversations visible in its Session listing; project Runtimes publish Workspace metadata without reading another participant’s conversation catalog. One in-flight publication coalesces later changes, and unloading aborts and settles that request. `workspaceCatalogTimeoutMs` bounds each publication; its default is 30000 milliseconds. User and assistant messages, title changes, and turn endings share a publication window of up to `workspaceCatalogDebounceMs` (default 300 ms). Set it to zero to publish immediately. Personal rows carry the SSH target ID when present so identical paths on different hosts stay distinct.

Both Runtime kinds retry transient publication failures without waiting for another directory change. Personal Runtimes send a complete directory on mount. After the owning Gateway acknowledges the committed organization, computer, account, Runtime, generation and storage revision, later publications carry changed rows, removals and ordering. The Host verifies its current sources on each notification. With stable personal storage it projects only changed Sessions, including changes discovered on disk. Workspace membership and archive changes refresh the affected rows. A source or permission provider without a reliable change record uses the complete Session listing. An unchanged directory checks the acknowledged revision. A missing or obsolete acknowledgment, a changed receiver or a lost delta response triggers a complete publication. A temporary transport failure on full publication or a change of source during its observation schedules a full retry after `workspaceCatalogTimeoutMs`. An authorization refusal ends the attempt. Receivers without delta support continue receiving complete directories.

A personal Runtime reports a completed turn after Session storage flushes. Only the Session id and event sequence go to the Gateway. The request shares the `workspaceCatalogTimeoutMs` deadline and is cancelled on disposal.

Publication revisions belong to the application root and increase across registry or transport-provider replacement. A replacement therefore supersedes the previous catalog, while a late older request cannot overwrite it. The counter stops at the safe-integer limit instead of wrapping; a new application remains subject to the Gateway's runtime-generation rules. See the [publication-order decision](../../../.agents/notes/implemented/bug-fix/2026-11-01-workspace-publication-revision.md).

Each Runtime stores its running policy in the `runtime-execution` settings section: `mode` is `resident` by default or explicitly `on-demand`. Project changes use the existing project-manager settings authorization. Resident mode preserves an already-running process; it does not start unused environments or restart a stopped computer. On-demand permits automatic idle release only after the Host reports no active Agent, maintenance, inbox, terminal, job, memory pass or future schedule obligation. Custom plugins with continuing work report `busy` through `runtime/idle-release-check`; retain resident mode until they implement that declaration. The authenticated readiness response signs the policy and idle decision independently. Unavailable dependencies or failed checks keep the Runtime running. See the [idle-release decision](../../../.agents/notes/implemented/architecture/2026-11-03-runtime-idle-background-protection.md).

After a node reconnects, the Gateway may replace a resident generation whose execution authorization expired. A private reconnect challenge must confirm both its identity and its idle state. Ordinary readiness requests cannot release resident processes. Older generations without a reconnect key require a maintenance drain.

## Summary

Use `dsh-gateway-runtime` for the authenticated request context and private loopback transport of a Gateway-launched Harness runtime. A launch credential binds the process to one organization and one personal or project runtime identity and verifies short-lived browser principals for other collaboration packages.

## Table of Contents

- [Runtime contract](#runtime-contract)
- [Resource admission](#resource-admission)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="runtime-contract"></a>
## Runtime contract

- The launch credential is read from exactly one of `DSH_GATEWAY_CREDENTIAL_FD` or `DSH_GATEWAY_CREDENTIAL_FILE`. It contains a loopback-only Gateway origin, runtime bearer token, runtime generation, organization, and Ed25519 public key. The application root retains the validated credential and decoded key across provider and module replacement; another application reads its own channel. Failed initial reads are not retained. Disposal removes the private, non-enumerable retained value. A different launch identity requires a new application.
- The runtime registers the `connection/authenticate` provider, so Connection admits a verified principal to the index, `/api`, generic channels, and event streams ahead of the browser token exchange and cookie; a gateway-launched process never admits a browser credential alone. Every purpose-bound assertion accepts only its declared HTTP methods and paths, and never serves the index or opens an event stream.
- The `connection/request` listener requires `x-dsh-gateway-principal`, verifies its signature, lifetime, organization, scope, runtime identity, and generation, then exposes it through request-local `current()` / `requireCurrent()` access.
- Allocated environments carry the same `runtimeId` in the private credential and every principal. Legacy single-assignment compositions omit it in both; a mismatch or one-sided omission refuses authentication.
- `interactive()` exposes that principal only while an authenticated HTTP operation remains active. `current()` identifies the originating authenticated dispatch and can follow its asynchronous context; it does not grant detached work interactive authority. The Agent driver begins with the request context cleared.
- `request()` accepts only absolute `/internal/runtime/` paths on the credential's loopback origin and rejects redirects. It adds the private bearer token and forwards a browser principal only when the caller explicitly requests it.
- Execution input and Session registration can correlate with the UUID of the active HTTP operation. The UUID has no effect on request authority.
- A Session creation registration returns the owner’s pending authorization. A factory registration lets the owner retry preparation while retaining the original request authority. Unregistering removes only that registration.
- Streaming request bodies explicitly supply `duplex: 'half'`; the transport preserves that Node fetch option without buffering the body.
- The private `/api/internal/gateway/readiness` endpoint accepts only a nonce plus an HMAC derived from the launch token and exact runtime identity, and returns a matching response proof; an arbitrary listener on the runtime port cannot satisfy Gateway readiness. `requiredPlugins` defaults to an empty list; each configured Loader entry id must identify exactly one active entry. Missing Loader, absent entries and inactive or ambiguous entries return503. Gateway composition requires model governance, execution authorization and its enabled directory guard.
- Credentials and principal assertions fail closed at their parsing and request boundaries. The runtime bearer token is never exposed through the public service fields.
- Consumers that read a private JSON response use `readGatewayResponseJson()` (or its byte-level companion) with a domain limit and optional `AbortSignal`; chunked bodies are cancelled when the limit or signal is reached, so `Content-Length` is not the only protection. Failed reads request cancellation without awaiting cleanup acknowledgement, preserve their original error, and release their reader lock. The transport owner still confirms physical shutdown independently.

The `runtime-asset` purpose binds one GET or HEAD to its exact versioned resource URL and process generation. The resource parser accepts revisioned plugin combos, published `client.*.js` chunks and source maps, or content-hashed `/assets/` files; arbitrary `rev` parameters grant no authority. A reversible WebServer guard applies Connection's Host/Origin checks and signed-principal verification before `/plugins/`, `/assets/` and `/favicon.svg` handlers. Resource assertions cannot serve the index, API, events or upgrades and do not install an execution context.

The `plugin-admin` purpose permits only declared profile-management HTTP methods, including the aggregate `pluginManager/catalog` read, plus `settings.describe` and `settings.mutate`. These settings methods recheck live administrator authority; mutations require a held revision and cannot edit account preferences. The purpose grants no native document opener, credential API, terminal or Session execution access.

The `archive-read` purpose permits only `GET /api/internal/archive/read`. The `document-admin` purpose permits only `POST /api/documents/trash`, `POST /api/documents/restore` and `DELETE /api/documents/purge`. An administrator role does not extend these assertions to other operations; the receiving service still checks domain authorization. The Gateway's private runtime API independently requires an explicit purpose allowance before invoking a principal-bearing operation; unrelated callbacks receive no authority from these assertions.

Credential origins accept canonical `127.0.0.1`, `localhost` and `[::1]` hosts over HTTP, without user information, path prefixes, queries or fragments. Malformed JSON and origin diagnostics omit input excerpts and engine error properties that contain input bytes. Channel I/O failures retain their file and error-code context.

### Execution authorization

The plugin marks its application with `executionAuthorityRequired`. That requirement remains until the application is disposed, including when an authorization provider unloads. [Gateway Execution](../gateway-execution/README.md) owns execution, permission-preset and profile-management policy. It uses this package's verified interactive caller and private transport, or the actual Agent's durable participant references for delegated and restored work.

The optional `personalDraft` claim binds an ordinary personal principal to one prepared HTTP operation on the exact allocated Runtime. `prepare` is valid on `POST /api/prepare/v1/session.create`. `admit-input` is valid on `POST /api/admit/v1/session.prompt`. The execution provider uses the claim while the original HTTP request is active. Requests without the claim use ordinary registration.

Project credentials retain the [collaboration requirement](../collaboration/README.md#application-authorization) on the application root while runtime or authorization providers are replaced.

Project launch credentials carry the operator's exact approved market URLs. The Runtime validates and exposes a read-only copy to Gateway Execution. A project credential without this field admits zero sources.

The standalone `./steward-statement` entry classifies SQL for the steward approval tool and Gateway executor. The executor applies the matching transaction and approval rules.

<a id="resource-admission"></a>
## Resource admission

The `./resource-budget` provider registers the exact Runtime generation before publishing `resourceBudget`. Managed composition orders LLM and subprocess startup after it; Gateway readiness also requires registration and a live local provider. `resourceBudgetRequired` remains on the application root until disposal, so provider withdrawal cannot restore unrestricted execution.

For scheduled reservations the provider sends digests of the execution target and each normalized name. It confirms one private receipt, waits for admission and reports contention without identifying the peer. An interrupted insertion is never replayed. A repeated finish addresses only that receipt.

`modelAccessRequired` also remains on the application root until disposal. Managed model requests require their original policy owner through admission and final dispatch; unloading or replacing that provider cannot enable an unrestricted call.

The optional `modelTimings` flag writes metadata-only samples to the Runtime log or systemd unit journal. It defaults to false and follows Gateway performance diagnostics in the managed launch profile. The samples report [input and request preparation](../gateway-execution/README.md#execution-authorization), resource admission, the model attempt through its first text, post-stream in-memory turn settlement (`[model-turn-tail-timing]`), and cold-boot summaries (`[runtime-boot-timing]` on the first authenticated readiness `200`, plus `[runtime-boot-settled]` if `boot()` finishes later; managed launch failures emit metadata-only `[runtime-boot-failed]`). Existing log retention applies.

`model-resource-timing` measures origin capture, local registration, submission, status calls and intervals before polling, and records `originKind` once origin capture resolves. `statusChangeWaitMs` is the reported coordinator hold inside `statusMs`, and `statusChangeWaitSamples` counts responses with this measurement. A qualified response can report `grantQueueMs` from durable reservation insertion to grant. It can overlap both polling and status-call time. The owning Gateway accepts `operationId` for submission and single-reservation status calls, and `lastStatusOperationId` identifies the most recent status exchange when it used a batch. On failure, the sample identifies the phase and any verified refusal, blocker or pressure. `model-resource-finish-timing` distinguishes an unacknowledged completion from the acquisition failure. An operation ID identifies a resource exchange independently of the model provider.

`model-resource-finish-timing` measures each HTTP completion exchange on the Runtime clock, including `startedAt`, optional `retry: true` on retries, and response parsing, excluding retry delays. When the owning Gateway reports phase or ingress headers on `finish`, the sample includes `gatewayHandlerBearerMs` (`0` when the handler reuses the ingress-verified `controlSubject`), `gatewayTransactionMs`, `gatewayIngressBearerMs` and `gatewayWriteAdmissionMs`. Match `operationId` to resource admission, `resourceOperationId` in the model-attempt and turn-tail samples, and `resourceFinish` on the owning Gateway. `originKind` identifies the attribution class, not a particular caller or model purpose. `acknowledged` indicates that the Runtime received and parsed a successful response. If false, the Runtime did not confirm the result; the coordinator may still have committed it. `[model-turn-tail-timing]` separately correlates non-retry completion with committed in-memory `assistant/message` or `assistant/attempt`, `step/end` (retaining up to 16 steps for multi-step turns) and `turn/end` on the same Runtime clock without recording prompts, replies or asynchronous persistence flush time.

The provider captures Session scope, signed interactive caller, or explicit infrastructure ownership before joining its bounded registration queue. Origin failures reject immediately. The Runtime service owns registration, repeated polling and completion after caller-scope capture. Cancelled requests that have not been sent release their local queue capacity independently of an earlier HTTP request. Validated live entries register serially; attempted registrations retain exact completion accounting until acknowledged.

It uses the committed node policy and serial operation identities. The provider delivers an active lease after a Gateway authorization for that exact operation. It checks each active result from a multi-operation poll individually before delivery. Its `requestTimeoutMs` defaults to 5000 and `cleanupTimeoutMs` to 30000, with cleanup greater than one request. Lease cancellation follows the provider lifetime, caller and operation independently of local entries retired after uncertainty acknowledgement. Disposal cancels owners, joins confirmed cleanup within that budget, and retains uncertain occupation. A later exact owner can still report quiescence through the captured private transport. The provider adopts a launcher registration only for the same credential and origin. On timeout it joins the cancelled exchange before registering again. Completed model streams can hand the provider their acknowledgement while the reservation stays accounted for until Gateway confirms it.

A personal model reservation can carry confirmation that the Gateway checked its scope after an immediate grant in the same transaction. The Runtime consumes that exact grant. An unmarked active grant uses the exact status request with `x-dsh-active-model-check: 1`. For a single queued personal model, a coordinator can offer a change cursor so the Runtime sends its next status request immediately. The coordinator waits locally for a pressure sample or completion, then checks the stored reservation and current authority. A missing cursor or multiple pending operations use the periodic status batch. Actual model dispatch still checks current execution authority.

If an unstarted request loses its cancellation acknowledgement, the provider pauses new admission on transport or server failure. It retries the original sequence and operation ID, then reads the committed next sequence if registration was unconfirmed. A disputed owner or an inconsistent sequence stops admission. A model completion retry preserves uncertainty until the owner confirms quiescence. Retries start at `requestTimeoutMs` and double up to `cleanupTimeoutMs`. Disposal stops background retries and uses its remaining budget for final reports, including unacknowledged releases after an earlier report of uncertainty.

<a id="model-experience"></a>
## Model Experience

None, as the request context authenticates Host operations and contributes no model input.

#### KV Cache effect

None; the package never assembles or sends provider requests.

## Known Limitations and Deferred Work

- **Gateway-launched runtimes only** — loading the plugin without a valid private launch credential fails startup.
- **Request context is not execution authority** — a retained `current()` principal identifies its originating dispatch. Background, delegated and restored work must use [Execution Authority](../execution-authority/README.md); an earlier request cannot establish current privilege.
- **Short-lived assertions** — the shipped Gateway defaults `HGW_PRINCIPAL_ASSERTION_TTL_MS` to 30 seconds. A verified principal fixes its project scope mode; active event sockets may receive another short signature only after Gateway requalification. Session Consumers use `ctx.collaboration` for current membership and ACL decisions. The [Gateway](../../../gateway/README.md) owns proxy expiry and access invalidation.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
