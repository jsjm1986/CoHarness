---
description: "Gateway-backed execution authorization for shared and delegated Sessions. Read this to configure revocation handling or trace verified participants through managed work."
kind: "package-reference"
---

# @deepseek-ai/dsh-gateway-execution

English | [中文](README.zh.md)

## Summary

Authorize each managed request and its inherited execution chain using the current permissions of its verified initiators. A new root request does not inherit unrelated historical participants. Edits, child work, queued deliveries, and delayed callbacks retain their own contributors. Gateway PostgreSQL records own identity and permissions; Session events preserve the references required after restoration.

## Table of Contents

- [Use this package](#use-this-package)
- [Execution authorization](#execution-authorization)
- [Revocation and cancellation](#revocation-and-cancellation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

Compose the provider with [Gateway Runtime](../gateway-runtime/README.md), Agent and Session services, Session Query, permission presets, and sandbox policy in a Gateway-owned runtime. Independent local profiles do not load it. Gateway Runtime marks the application as requiring execution authority; disposing this provider does not remove that requirement.

The managed webhook route uses the same Session-creation service dependencies as the webhook runtime. Its registration waits for those services; unloading one removes the route and cancels pending admission before a prompt can be submitted.

Project delivery requires the collaboration provider and creates the root under the configured project or private visibility. The Gateway rechecks current write membership and binds persistence to the execution account; other restricted-purpose assertions cannot create roots.

Human message and continued-question admission also replace project participant metadata with the authenticated caller snapshot. The immutable input reference controls execution authority; the participant snapshot supplies durable display and model attribution. Personal inputs receive no new project attribution. For a shared project conversation, the verified grant identifies the sender. Execution still uses the sharer’s authorized scope.

The Gateway database requires execution identity migrations 030, 031, and [immutable scopes migration 047](../../../gateway/deploy/postgres/migrations/047_execution_scopes.sql). Startup migration handling belongs to the [Gateway](../../../gateway/README.md).

| Field | Default | Meaning |
|---|---|---|
| `verificationHosts` | `false` | On standard projects, negotiate verification grants on the existing watch. Disabling a dedicated machine revokes verification without disconnecting ordinary SSH or terminals. Losing the watch cancels both. |
| `reconnectDelayMs` | `1000` | Delay before reconnecting a lost authorization update stream; a positive integer no greater than `2147483647`. |
| `jobStopTimeoutMs` | `30000` | Maximum wait for revoked jobs and detached tool calls to release resources; a positive integer no greater than `2147483647`. |
| `desktop` | absent | Node-local desktop identifier; absence denies managed driver effects. Requires migrations 032 and 033. |
| `desktopPollMs` | `1000` | Queue polling and maximum lease renewal interval in milliseconds; positive integer at most `2147483647`. |
| `desktopCleanupMs` | `30000` | Desktop cleanup request timeout in milliseconds; positive integer at most `2147483647`. |
| `desktopIdleMs` | `1800000` | Time without a desktop operation before an active conversation's lease is released in milliseconds; positive integer at most `2147483647`. |
| `desktopApplicationWaitMs` | `300000` | Maximum time one desktop operation waits for a participant to apply in milliseconds; positive integer at most `2147483647`. |

The Gateway launch composition supplies `desktop` when the node declares `HGW_DESKTOP_ID` ([managed desktop](../../../gateway/deploy/README.md)). A configured desktop mounts `computerUseAuthorization`. The Gateway checks current qualification and every participant’s explicit application in one request for verified execution. Only the live root Agent tree shares the application. The confirmation gesture records that application without acquiring the desktop; the first driver operation acquires the lease, competing conversations queue in arrival order, and an operation that arrives before any application waits up to `desktopApplicationWaitMs` for one. Root, descendants and owned jobs retain one lease across calls. Driver effects are serialized and verify the current lease before execution and output delivery. Lost permission, application or renewal cancels work. Normal quiescence releases the lease; a still-busy conversation’s lease is released after `desktopIdleMs` without an operation, and the coordinator expires the grant and its applications after its own idle TTL. Uncertain cancellation marks it stopping and requires independent drainage confirmation or an explicit administrator recovery action. This provider cannot prove native operating-system drainage from an MCP cancellation response. The policy reports each root’s application, queue position or hold as `DesktopActivity` and announces changes through `computer-use/activity`; preview operations ride the held lease without requesting or extending it, and viewing is audited once per workflow per viewer with a frame count.

The separate `@deepseek-ai/dsh-gateway-execution/desktop-availability` plugin observes desktop-session evidence without enabling a driver or policy. Managed launch readiness includes this plugin even when `HGW_DESKTOP_ID` is unset. Its environment facts follow the [computer-use availability rules](../../computer-use/computer-use/README.md); a registered external or virtual desktop provider remains authoritative.

A project decision continuation verifies its exact adopted Session event and opens the original execution scope with the recorded answerer. Several answers entering one turn combine their participant restrictions. The authenticated execution watch relays a change hint to the running project, which rereads its pending decisions.

<a id="execution-authorization"></a>
## Execution authorization

At background entry the provider clears the waking tool’s execution context. Each Session derives participants from admitted input or durable execution references. Tasks sharing a timer cannot inherit the last caller’s identity.

Only a live, unrestricted HTTP principal can attest a human message or question answer. Attestation binds the exact input to the Gateway's immutable record. Entering that input checks its original content digest even when trusted context plugins subsequently render references. Queue edits preserve earlier editors; a claimed question answer adds its responder. Display participants and ordinary approval responses do not create authority.

An authenticated prepared creation can show a fresh empty personal draft before its execution root exists. The first prepared prompt registers that root together with its immutable input receipt. Other operations that need the root register it through the ordinary path. Signed draft assertions admit only their assigned preparation or input endpoint. Draft text and Session materialization retain their own storage and recovery rules.

The provider records immutable execution scopes in `gateway/execution` events. A new root turn starts from its admitted input; edits retain all editors, and owned child input retains its actual inherited chain. Goal rounds, background-job results, Team messages, and PTC callbacks carry the scope captured at their origin. Late results cannot replace a newer request’s identity. Historical witnesses remain available for audit and delayed billing. The [Service Definition](../execution-authority/README.md) owns consumer obligations.

Before a model request or allowed tool call, the provider checks every participant in that exact execution scope. Ordinary execution requires current write access; Full and profile management require administrator authority, while Auto requires separate eligibility. Unknown input within the current chain prevents privileged execution. A fresh verified root request can proceed after unknown historical input. Preset selection checks the live selector; actual execution checks its complete chain again. [Permission presets](../../interaction/permission-presets/README.md) own selection and defaults.

With [managed model timings](../gateway-runtime/README.md#resource-admission) enabled, `model-input-timing` follows the last stamped input entering an initial assistant stream. It measures inbox wait, preparation, inheritance and authorization. `preStepPlugins` reports each listener's plugin name and elapsed time outside its awaited continuation. Replayed inputs can lack live inbox timings. Samples carry plugin labels, durations and timestamps.

This provider owns `pluginManagementAuthorization` and `permissionPresetAuthorization`. Interactive profile operations require a current Gateway administrator or an explicit plugin-management grant. The profile manager protects active deployment components for sandboxing, approvals, document authority, and steward tools. Agent-initiated operations use the Agent's full participant set. Missing authorization does not fall back to an earlier HTTP request or browser role. [Profile management authorization](../../../.agents/notes/implemented/architecture/2026-09-22-gateway-profile-management-authority.md) defines the protected operations and cancellation behavior.

The launch credential carries the Gateway’s `HGW_PLUGIN_INSTALL_SOURCES` policy to personal and project Runtimes. The provider checks the package spec and the registry selected for inspection or installation.

`observeSelection` uses only the Runtime credential to send the operation ID and managed selection to `POST /internal/runtime/plugin-state`. The final report also includes the activation outcome. Gateway checks the assignment and generation on both calls. The provider requires HTTP 200 with `recorded: true`. This receipt grants no administrator permission.

<a id="revocation-and-cancellation"></a>
## Revocation and cancellation

After an established update stream disconnects, new inputs wait for reconnection within the caller’s authorization lifetime. Cancellation and shutdown release the wait. The Gateway verifies each input again before admission.

Authorization requires a ready Gateway update stream. A participant invalidation rechecks each affected execution scope and stops its current turn, jobs, and tool calls without cancelling an independent request by another qualified user. A lost stream stops every active scope. Each pending permission check also retains matching user or project invalidations until it settles, including checks owned by idle Agents. Responses from an obsolete stream generation, invalidated participant, changed scope, disposed Agent, or cancelled operation cannot authorize execution. Accepted queue entries survive an individual actor’s cancellation and remain parked until a new waking send; reconnection does not replay effects.

An idle Agent's owned running or stopping jobs retain their required qualifications until they settle. When its last owned job settles, the provider clears cached qualifications for that idle Agent. Revocation stops those jobs through the existing Jobs service and waits within `jobStopTimeoutMs`; a job that remains active produces a cleanup failure, not a successful-stop result.

Provider disposal aborts its transport lifetime and drains owned checks. Webhook admission uses its verified dispatch identity only for the dispatch operation. Route withdrawal cancels and drains accepted dispatch and rollback. Operation signals bound individual authorization and relay requests, including waits for Session registration and inheritance restoration. Cancelling one caller's wait preserves the shared registration needed by another caller. Message entry also cancels its own inheritance restoration. The owning executor remains responsible for terminating and draining its work after cancellation.

Denied Gateway replies and invalid update streams request response cancellation without waiting for its acknowledgement. Response cleanup cannot postpone revocation or replace the permission failure. Terminal revocation still waits for its process owner to confirm cleanup. See the [response and revocation decision](../../../.agents/notes/implemented/bug-fix/2026-11-01-gateway-revocation-response.md).


<a id="further-exploration"></a>
## Further Exploration

- [Verified execution participants](../../../.agents/notes/implemented/architecture/2026-09-22-verified-execution-participants.md) — trust and delegation decisions.
- [Auto review authority and attribution](../../../.agents/notes/implemented/bug-fix/2026-09-22-auto-review-execution-attribution.md) — reviewer admission and billing ownership.
- [Current-account permission UI](../../client/ui-permission-presets/README.md) — presentation of account eligibility.

<a id="model-experience"></a>
## Model Experience

### Desktop environment guidance

#### What the model sees

Without a registered desktop driver, `desktop-availability` adds a logged system instruction that explains the missing graphical session or disabled driver and forbids local desktop actions. It keeps file, terminal and separately configured headless-browser tools independent. The execution provider adds no identity metadata or tool schema to model content; a registered desktop provider owns its own guidance.

#### Token effect

The fixed environment instruction adds system-prompt tokens while no desktop driver is registered. It creates no desktop tools.

#### KV Cache effect

Authorization references remain outside model request content. Environment guidance stays stable while the detected environment and provider registration remain unchanged.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Authorization depends on the Gateway, PostgreSQL, and a ready update stream. An outage stops managed work rather than preserving stale permission.
- Unknown historical input cannot be promoted into verified privileged work merely by restoring a Session or changing its selected preset.
- Provider and PostgreSQL tests establish identity and permission checks; complete assembled acceptance of every restored, delegated, and deployed Web path remains separate.
- A verified participant set authorizes operations but does not confine trusted Host plugins or undo effects completed before cancellation.
- Work outside the Jobs registry and unmanaged external processes require their own cancellation and isolation review.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
