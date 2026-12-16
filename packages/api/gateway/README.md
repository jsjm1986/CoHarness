---
description: "Typert Remote Host dispatcher and Client API endpoint"
kind: "package-reference"
---

# @deepseek-ai/dsh-api-gateway

English | [中文](README.zh.md)

Two-sided Typert RPC endpoint for Host and Client Cordis environments. The Host entry provides `ctx.typertGateway`, while `@deepseek-ai/dsh-api-gateway/client` provides `ctx.remote`; both consume the same generated `InvocationDescriptor` contract and leave business selection to API Remotes and transport, request correlation, trust, and response envelopes to Connection.

Trailing business parameters marked `acceptsUndefined` by the generated descriptor may be omitted. Required parameters retain their positions, including scoped identity projection. A cancellation signal remains in its declared final position; callers pass explicit `undefined` placeholders when supplying a signal after omitted options. Both supplied values and omitted values still pass Host codec validation.

Client invocations select their carrier from a declared Session address or the calling Agent Context. The application alone declares Session fields inside JSON arguments. Address decoding preserves unrelated strings and refuses requests whose declared Session keys name different runtimes; unscoped root calls keep the bootstrap carrier.

## Summary

Two-sided Typert RPC endpoint for Host and Client Cordis environments. The Host entry provides `ctx.typertGateway`, while `@deepseek-ai/dsh-api-gateway/client` provides `ctx.remote`; both consume the same generated `InvocationDescriptor` contract and leave business selection to API Remotes. Connection carries unary request correlation, trust, and response envelopes, while Gateway owns multiplexed Remote streams.

## Table of Contents

- [Host service: `TypertGatewayService` (ctx key: `typertGateway`)](#host-service-typertgatewayservice-ctx-key-typertgateway)
- [Media references](#media-references)
- [Client service: `ClientRemote` (ctx key: `remote`)](#client-service-clientremote-ctx-key-remote)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="host-service-typertgatewayservice-ctx-key-typertgateway"></a>
## Host service: `TypertGatewayService` (ctx key: `typertGateway`)

`ctx.typertGateway.invoke()` resolves the current descriptor and Cordis Service for each call, validates exact named arguments, resolves registered object or Context identities, invokes the public business method, and validates its result. Business Services extend `TypertRemoteService` and mark methods with `@Remote` or `@RemoteScope` from [`dsh-typert-protocol`](../../typert/protocol/README.md); `bindTypertRemote()` remains available when another base class owns inheritance.

Strict mode reads generated invocation descriptors from `ctx.typert.local`. Lookup parameters use the currently active resolver in `ctx.typert.lookups`: the business package registers the stable declaration and default policy, while Host composition can override resolution behavior with effect-scoped `configure()`; `@RemoteScope` resolves its receiver through a registered Host Context provider. SRC mode is a development fallback for endpoints that have never had a strict definition; it parses simple parameter names and accepts only JSON-safe values for non-lookup parameters. Withdrawing an observed strict definition fails instead of weakening validation.

The Host entry registers a trusted-host interceptor on Connection's shared `/api` FetchHandler. Connection passes this composite handler through its HTTP bridge; the handler dispatches claimed endpoints to Gateway and unclaimed endpoints to API Proxy. Direct `invoke()` calls preserve business errors; `TypertGatewayError` distinguishes failures owned by dispatch, binding, providers, lookup, Context, arguments, and codecs. A resolver may use `TypertLookupFailure` to carry an existing RPC error, preserving its original error code for policy rejections such as cold-resume failures or ownership fences.

A cancellation-aware Remote method declares `signal: AbortSignal` as its final Host parameter. The signal is descriptor metadata rather than a wire argument: Connection supplies it to the Gateway, and the Gateway injects it after decoded business parameters. SRC recognizes the reserved final name, while strict generation additionally requires the global `AbortSignal` type.

Managed runtimes require the Host request policy before resolving a Remote receiver or lookup. Replacing the provider invalidates work admitted by the previous policy. Streams check the policy again before publishing items.

<a id="media-references"></a>
## Media references

Connection mounts `GET|HEAD /api/file?path=<absolute path>` when the Host has filesystem and attachment services. Managed previews include the exact owning `sessionId` and use the Session's workspace reader. The reader preserves the filesystem provider's native path spelling. The reader applies Session access, workspace containment, and directory policy before returning a regular file. An authenticated independent Host accepts ordinary files its filesystem provider can read, including temporary paths. GET returns the complete bounded file and HEAD returns only metadata. Both use the attachment image limit and return 413 for an oversized file. Responses ignore Range and use MIME lookup, `private, no-store`, `nosniff`, and a sandboxed Content Security Policy. Socket closure cancels the request.

<a id="client-service-clientremote-ctx-key-remote"></a>
## Client service: `ClientRemote` (ctx key: `remote`)

`ctx.remote.$mount()` validates and registers a generated Host-for-Client contribution, then installs concrete direct and scoped methods for the calling Cordis fiber. Each namespace is a traced `remote.<namespace>` child Service and unloads after its last method is withdrawn. A newly created namespace remains unavailable to injecting fibers until every method in that mounted contribution is installed; a failed batch rolls back without activating dependents. Duplicate endpoints, namespace collisions, and descriptors without strict generated codecs fail before methods become callable.

`ctx.remote.$forTarget(target)` captures a Runtime for address-free calls, streams and forwarded events; omission retains the current captured connection, or the bootstrap connection for an unbound service. Capture makes no request and starts no Runtime. Session-addressed calls must agree with that transport. Each facade retains its creator’s lookup context and fiber lifetime. Unbound subscriptions retain their global event delivery.

The Client checks positional arguments against the mounted method signature and constructs named `args` for `ctx.connection.rpc.call('/api', endpoint, ...)`. The Host validates wire arguments and results. A cancellation-aware Client method accepts a final optional `AbortSignal` and combines it with its mount lifetime before calling Connection. Withdrawing a contribution removes descriptors and methods, aborts in-flight calls, and makes retained methods reject.

`ctx.remote.$on()` subscribes to one forwarded Host event. Its legal keys are exactly the Host assembly's forwarding selection, and the listener type is the owning package's own Cordis `Events` declaration, so no second signature can drift from it. Each subscription belongs to the calling fiber and disappears with it. Delivery is one-way and follows registration order; a listener that throws is logged and isolated from the remaining listeners, which never affects the frame pump. For the dynamic Cordis events, official `cordis/*` names and their `@deepseek-ai/cordis/*` counterparts form one delivery family: `$dispatch()` merges both names in global registration order, invokes the same listener once when it is registered under both aliases, and preserves repeated registrations under one exact name. `ctx.remote.$dispatch()` belongs to the carrier: the Client half owning the Host frame sink hands each decoded frame over, and an event family nobody subscribes to is dropped. A consumer subscribes and never calls it.

Generated declaration merges provide the TypeScript API through the shared `TypertClientRemote` contract. The Client entry contains no Host Service or Host Cordis interface merge, and method lookup and invocation use ordinary objects and functions rather than a JavaScript Proxy.

The invocation waterfall surrounds only the resolved business method. Authorization and Agent lookups finish first, so a request identity wrapper cannot lend the caller’s authority to cold lookup work.

Account project directories include only computers permitted by the browser entry and the current user’s computer grants and project membership. An empty project retains its fixed computer and owner metadata. Reading the directory starts no Runtime; local project execution checks remain local to the addressed computer.

A carrier failure aborts the old stream generation before reconnection starts. Pending page requests and late acknowledgements cannot keep the failed generation alive. Restart and disposal also interrupt a wait for a ready Host.

<a id="model-experience"></a>
## Model Experience

None, as the package dispatches application calls and registers no prompt, tool, or session event.

#### KV Cache effect

No direct effect; invoked business Services own any model-visible result.


## Known Limitations and Deferred Work

- The Connection adapter maps ordinary dispatch failures and business exceptions to the RPC `internal` code with empty details; lookup-policy errors carried by `TypertLookupFailure` are returned unchanged. Structured `TypertGatewayError` categories remain available only to same-process callers.
- SRC mode supports unique identifier parameters without destructuring, defaults, or rest parameters. It validates JSON safety rather than generated business types and never infers optional fields.
- Only strict generated contributions can mount on the Client face. SRC markers have no Client codec or type projection.
- The gateway dispatches unary methods and typed streams. The Web terminal controller exposes `retain` and `follow` as streams. Incremental Session data uses a separate named-stream protocol on the same Connection.
- Lookup resolvers are configured per key; an individual Remote parameter or endpoint cannot currently select a live-only policy under the same `agent`/`session` key.
- Forwarded events reach `$on` exactly as the Host emitted them: no payload projection or redaction, no Scope-bound subscription, and no replay after a reconnect.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
