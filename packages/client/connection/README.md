---
description: "Wire consumer layer: HTTP-up/WebSocket-down client, ConnectionController dual streams with reconnect, and fixture api"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-connection

English | [中文](README.zh.md)

Wire consumer layer: the client plugin's apply mounts `ctx.connection` (shared api client + current-page loopback state + observable generation-scoped `hostDescription` + single-consumer stream-loop starter); the export face carries the wire contract types, the `AbstractApiClient` abstraction, and the loop's sink/config types. Each successful readiness handshake calls `onBeforeConnected` before publishing connected state and the exact `host.describe` value, then calls `onConnected`; buffered frames remain held until that callback returns. Consumers withdraw stale generation state before description subscribers can restore private resources. Stopping or replacing the generation in the first callback prevents publication. Generation loss and explicit stop clear it, so native-capability consumers never retain a disconnected answer. The browser carrier uses HTTP POST for unary and respond operations and opens one downlink-only WebSocket each for `events.mux` and `events.host`; the in-process carrier satisfies the same two-stream abstraction. The Host half owns the single `/api` route and its Fetch bridge; a registered Typert interceptor claims its Remote endpoints before the API Proxy fallback. Loopback hostname classification stays package-internal: the `/api` Host fence and WebSocket upgrades use it directly, while other client plugins consume the derived `ctx.connection.isLoopback` state. The node half's `/api` route pins the privileged method set (`host.pickDirectory`, `host.openPath`, and the whole configuration plane — `settings.describe`/`openDocument`/`update`/`replace`/`mutate` and `credentials.describe`/`set`/`unset`; reads and native actions included, since describing returns the exposed configuration, opening acts on the Host desktop, and probing an arbitrary reference reports where a credential comes from — and the agent-preset authoring plane — `agentPresets/read`, `agentPresets/copy`, `agentPresets/deletePreset`, and the surviving `agentPreset.openDocument` RPC, plus `llm/discoverModels` on the Remote carrier beside its dotted twin — since a composition names the plugins a session runs, so reading one is reconnaissance, and copy/delete/openDocument manage the roster and drive the host desktop (authoring is copy-only, so none of them accepts composition text or a path); `agentPresets/list` and `agentPresets/select` stay out — the roster carries only ids and trust, and choosing a preset grants nothing `session.create`'s own `agentPreset` did not, over a default that already carries bash) to loopback by passing the trust fence with an empty trust list — a declared `trustedHosts` authority reaches every other method, while these stay loopback-local until a real authentication layer exists. The platform carriers and ConnectionController loop are package-internal; apply selects and drives them. The downlink boundary is documented in the [WebSocket downlink carrier Agent Note](../../../.agents/notes/implemented/architecture/2026-08-04-websocket-downlink-carrier.md).

`ConnectionHandle.forTarget(target)` creates a separate browser API and stream owner for an authenticated Gateway runtime target. The target is carried as a server-validated `dshTarget` selector on HTTP, WebSocket, and generic RPC requests; callers must still obtain a target from the account catalog and the Gateway rechecks membership before issuing its principal.

On an independent rescue page, the Web transport adds the document’s `x-dsh-rescue-receipts` marker only to same-origin `session.prompt` and `session.promptStatus` requests. Both calls still require normal browser admission and Session authorization. Each prompt POST carries a fresh `x-dsh-rescue-attempt`. Only an unredirected 403 from the requested URL or its default personal target with the same `x-dsh-rescue-not-dispatched` value identifies a refusal before dispatch.

A target handle retains its identity when its stream closes. A subsequent owner can reopen it; an earlier owner’s disposer or identity callback cannot stop the replacement stream.

The client handle also exposes an observable connection state and an immediate `reconnect()` action. The WebSocket downlink heartbeat permits two missed Pongs before scheduling termination, which tolerates one busy event-loop interval while still recovering a stalled host.

Browser Session addresses carry runtime identity without changing Host IDs. The application registers one address resolver; `api` routes declared Session fields while `wireApi` is reserved for the runtime owner holding original IDs. Remote routing also accepts generated Agent lookup fields and application-declared JSON paths; unrelated payload strings are never rewritten. A managed Host must declare its runtime target before buffered frames become visible. An explicit personal target remains separate when the bootstrap carrier belongs to a project.

One document pins its verified Gateway account. The optional `onPrincipalChange` cleanup is present only when this document fence owns the connection; explicit transports and fixture carriers do not advertise it. Its fetch wrapper covers only same-origin `/api` and `/account/api/` requests, carrying `x-dsh-expected-principal-id`; sockets wait for the initial HTTP identity outcome and carry `dshPrincipal`. Gateway compares these with its authenticated user and returns `x-dsh-principal-id`. An explicit mismatch, revoked authentication or bootstrap access denial aborts old requests, withdraws Runtime-owned Session and slot state, and then reloads the document. Missing identity during a transient connection failure does not become a different account. Legacy clients without the expected-ID field retain server authorization behavior.

The withdrawn document waits for the browser's IndexedDB deletion result before reloading, including while an open connection blocks deletion. A terminal browser storage error is logged and the document reloads. Hydration remains scoped to the newly verified account.

Authenticated Gateway HTML supplies a versioned account ID and Runtime target to pin this document before network initialization. Both event sockets and `host.describe` can open in parallel, but the description and both physical connections must succeed before business frames or connected baselines become visible. A different account or described Runtime withdraws the document. Present malformed input fails plugin load; absent input keeps the describe-first handshake. Fixture and explicit carriers ignore this HTTP input. Requests without an explicit runtime use that fixed target, including project activity pages, so another tab’s scope cookie cannot redirect them. Application-generated private preview and download URLs use `privateResourceUrl` to carry the same account and runtime checks through native navigation; public links remain unchanged. The preferences client requests JSON. A successful response with another media type reports an invalid response and keeps the account scope.

`ConnectionHandle.documentIdentity` exposes the validated account and initial Runtime for namespacing browser state. It is absent for standalone pages, fixtures and explicit transports. Derived target handles share the originating document identity; it grants no target access.

An HTTP/1 document, or a document with an unknown protocol, admits up to three background requests across its Runtime targets until response headers arrive. At most two can be reads, including passive desktop status checks. Session activation and plugin manifest synchronization take precedence over queued navigation reads and catalogs. HTTP/2 and HTTP/3 issue these operations concurrently. Explicit high-priority requests, desktop status refreshes, conversation creation and send, draft operations, workbench search and workbench pagination bypass the queue. Cancellation withdraws pending requests before they contact the Gateway. The [scheduling decision](../../../.agents/notes/implemented/architecture/2026-11-22-browser-advisory-read-scheduling.md) explains the connection measurements.

The fetch wrapper identifies a native request rejection as `ApiTransportError` with status `0` and code `request-unavailable`; it preserves the cause and makes no retry. This identifies failure to receive an HTTP response, not an offline diagnosis or a known server outcome. An aborted request keeps its signal reason; identity failures and response-decoding defects are not classified as network failures. See the [fetch carrier](../../host/apiproxy/README.md) for HTTP and RPC failure semantics.

## Summary

`ctx.connection` provides browser–Host Remote calls, exact Fetch responses, page loopback state, Host details, recovery status and manual reconnect. One source publishes a generation when ready. Completion, failure, withdrawal or stop clears it before `ConnectionController` evaluates retries. Invalid start options can be corrected on the same handle. Each running loop has one consumer.

A managed tab pins its initial `dshRuntime` before connecting. The Host must confirm it. Explicit document locations remain independent. See [browser environments](../../../gateway/docs/node-agent/browser/README.md).

## Table of Contents

- [Host configuration](#host-configuration)
- [/api browser-trust fence](#api-browser-trust-fence)
- [`/api` WebSocket downlinks](#api-websocket-downlinks)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="host-configuration"></a>
## Host configuration

The Host setting `allowProjectLocalTailCache` permits this browser to save recent project conversation bodies in IndexedDB for up to 24 hours. It defaults to `false`. Turning it off removes this project’s saved bodies on its next authenticated visit.

WebSocket downlinks negotiate per-message compression with independent contexts per message. The `websocketCompression` option defaults to a 1,024-byte threshold and zlib level 3. Set it to `false` to disable negotiation, or configure `thresholdBytes` and `level`.

Host `rpcTimeoutMs` configures bounded browser unary RPC calls; its default remains 30000 milliseconds. The served page and its pooled Runtime connections inherit the value. Custom API carriers retain their own deadlines, and user-paced calls and event streams keep their existing lifetime. Browser generation recovery remains separately configurable through `recovery`. The target handle also exposes the configured jittered backoff for receipt recovery.

`historyPageTargetBytes` accepts a positive integer and sets the target size of each complete uncompressed history RPC `server-response` JSON body in UTF-8 bytes. It defaults to 131072 bytes. Because pagination preserves complete append-origin message groups, one indivisible group may exceed the target. Fetch history responses still pack remaining `assistant/chunk` runs and round-trip optional `omittedSpans` from `detail: 'conversation'`; the [two-tier conversation history decision](../../../.agents/notes/implemented/architecture/2026-08-18-conversation-history-tier.md) owns the download gears.

`preparedHistoryMessages` sets an optional positive upper limit on append-origin messages in the first prepared conversation page, including the inline first page from prepared creation. The Host honors a smaller client limit. Ordinary history and pages with a cursor use the requested limit.

The shared unary carrier reads successful JSON responses through a 16 MiB byte budget by default; `AbstractApiClient` and `InProcessApiClient` accept a positive override where a deployment needs a smaller limit. The bounded reader accepts an optional `AbortSignal` and cancels a response body when the caller disconnects. An over-limit response is rejected before envelope parsing.

Generic RPC streams explicitly cancel their response reader when the caller aborts, including a read waiting for the next frame. Termination removes the abort listener and awaits body cancellation before releasing the reader; it preserves the original read or cancellation reason when cleanup also fails. Dedicated buffered RPC channels use the configured request-body limit. Browser Session-addressed calls, including prompt receipts and jobs with a Session ID, use the owning Runtime. Document-relative private URLs retain the serving mount prefix.

The browser connection also exposes optional Gateway transports for account preferences and project-owned model settings. Account preference requests are same-origin, revision-fenced, and value-safe; they cover locale, appearance and six font fields, busy-Enter, transcript display, coding view visibility, and link-opening preferences. Project model requests cover the project Provider descriptor, encrypted-credential state, endpoint discovery, and mutation responses without putting a key value in a response. A host that does not provide these routes leaves the transports absent, so callers show an explicit unavailable state instead of falling back to another account's settings.

<a id="api-browser-trust-fence"></a>
## /api browser-trust fence

The Host application root owns one random direct-browser launch token in memory. Connection reloads keep the original launch URL, including after the cookie signing key is replaced. A new Host root issues a new launch URL. The Host credential provider owns the separate key used to sign browser cookies. Replacing that key revokes outstanding cookies on the next Connection activation.

A profile may return a stable generation through `connection/browser-cookie-scope`. Connection includes it in cookie signing and verification. Changing the generation invalidates previous cookies on HTTP requests and WebSocket handshakes without closing existing connections. Profiles without a listener retain their original cookie signatures.

The node half guards every entry under `/api` before bridging or upgrading (`src/api-request-trust.ts`). Every request — browser-marked or not — must present a `Host` that is a loopback authority, equals the listener's own bind IP literal on any port, or matches a `trustedHosts` entry: exact on `host:port` entries, any port on port-less entries, both sides compared through WHATWG normalization under the listener's own scheme (DNS-rebinding defense) — never a forwarded header or `Origin`. There is deliberately no shortcut for unmarked HTTP requests: over plain HTTP a browser attaches neither `Origin` nor Fetch-Metadata to image and navigation reads, so an unmarked request may still be a rebound browser read with a readable response, and Host is the one header rebinding cannot forge; a browser WebSocket handshake carries `Origin` and passes the same comparison. Non-browser clients pass the same fence via loopback, the listener's bind IP literal, or a declared authority. When markers are present, an attached HTTP(S) `Origin` must name the same authority, with the Host parsed under that Origin's scheme to support HTTPS proxies over HTTP upstreams, and an explicit `sec-fetch-site: cross-site` marker is refused. A `trustedHosts` entry that is not a bare, canonical `host[:port]` authority — one WHATWG parsing reads back exactly as written — fails the plugin load loudly: parsing would otherwise quietly authorize the hostname inside `harness.internal/path`, or broaden a dangling-colon or zero-padded port to an any-port grant. HTTP failures answer plain 403 before any RPC dispatch; upgrade failures reject the handshake before any event stream starts. Non-loopback compositions must trust their serving authorities explicitly: `trustedHosts` in cordis.yml and the CLI's `--trusted-host` flag declare named authorities, while the listener's bind IP is accepted separately from that list. `allowsRemoteAuthorities` reports whether `trustedHosts` permits a non-loopback authority; accepting the bind IP does not change that list. A wildcard `dsh web --host` is rejected at startup for safety. The fence is a reachability policy, not authentication; authentication runs behind it. `connection.requestRejection` then asks a `connection/authenticate` provider listener first — its first defined answer decides: `'allow'` admits without a browser credential, `'deny'` refuses even a minted cookie or live launch token, and `undefined` falls back first to the launch token itself presented as a non-cookie operator credential — `Authorization: Bearer <token>` or `?token=` on the request URL — then to the authority-bound cookie minted by the `?token` exchange on the index route. A presented-but-wrong operator credential 401s before the cookie fallback rather than laundering through it. Operator connections carry an interaction mode — `?interactions=` or `x-dsh-interactions` declares it, `createOperatorTransport` on the client side sets both parameters on every API, socket, and generic-RPC URL, and admission binds the mode into the request scope: a connection that declares nothing defaults to `'none'` and receives no answerable, settlement, or forwarded interaction traffic, while a declared `'answer'` keeps the page's full participation. A cookie minted over a TLS listener carries `Secure` and binds the `https:` scheme into its name and signed audience, so an HTTP cookie cannot authenticate to a TLS listener on the same authority; only the mounted listener's own protocol decides, never a `publicUrl` announcement or a forwarded header. The same order guards `/api`, generic RPC channels, WebSocket upgrades, and — through `connection.authorizeIndex` — the index itself before `frontend-static` serves it. `connection.isTrustedRequest` exposes the same Host/Origin browser-trust fence without running authentication, so custom Host routes can share the Host authority policy without reading private state. A provider admit still passes this fence. Registered `loopback` subtrees and endpoints keep their declared machine fence as the complete admission and never consult the provider. Decision records: [the api browser-trust boundary Agent Note](../../../.agents/notes/implemented/architecture/2026-07-28-api-browser-trust-boundary.md) and [the browser-session authentication Agent Note](../../../.agents/notes/implemented/architecture/2026-10-01-browser-auth-web-transport.md).

<a id="api-websocket-downlinks"></a>
## `/api` WebSocket downlinks

The Host sends a WebSocket Ping control frame to every open downlink at `websocketHeartbeatIntervalMs` (30 seconds by default). Browsers answer with Pong at the protocol layer; these frames never enter the application stream and the timer is stopped during disposal.

Each browser downlink keeps a head-indexed queue capped at 1,024 frames and 8 MiB of encoded data. A stalled consumer closes that socket and lets the connection generation reconnect instead of retaining an unbounded burst.

`/api/events.mux` and `/api/events.host` each accept a WebSocket upgrade and send only the corresponding `ServerRequest` text messages to the browser; the client sends no application data over those two event downlinks. Host plugins that need low-latency bidirectional text messaging under `/api/` register exact upgrade paths on `ctx.connection.ws.handle(path, handler, options)`, which enforces the same Host/Origin fence, authentication, `connection/request` waterfall, optional pre-upgrade `authorize` check, `maxMessageBytes` payload cap (256 KiB default, binary frames closed with `1003`), shared protocol Ping/Pong heartbeat (armed only while sockets are open), and clean disposal that aborts and drains in-flight upgrade authorizations before closing the channel. The registering plugin owns the upgrade route and its sockets, and its child plugin resolves the active Web carrier in that scope. If either event downlink ends, the current connection generation fails and rebuilds both streams; readiness still requires both event sockets to be open and the `host.describe` HTTP call to succeed. Host teardown terminates active sockets, aborts their sources, and waits for cleanup before returning. Ordinary network GETs to the event downlink paths return 426 with no SSE fallback; `toFetchHandler`'s SSE codec serves only the isomorphic in-process carrier.

When the Client ends a connection generation, its WebSocket readers discard queued frames and request socket closure. A replacement can connect while the browser finishes closing the retired sockets.

An authenticated browser reconnect can offer Mux frames for early conversation recovery once the Mux opens and `host.describe` confirms the previous exact Runtime and computer. The consumer accepts only frames it can apply to an existing view. Host metadata and other frames keep their normal delivery order after full connection readiness, and ending the generation aborts its recovery reads.

Aborting a generation ends its reads immediately. The controller asks both iterators to return and discards late frames and errors, so a delayed custom transport cannot postpone the replacement. Custom carriers still own closing their underlying resources.

`onFailure` preserves the original `kind` and `error`, with optional `diagnostic` metadata for the first unexpected termination: source, fixed cause, opening/connected phase, relative durations, and available WebSocket `closeCode`/`wasClean`. An ordinary stream EOF reports a fixed transport error without an HTTP status; normal Client cancellation reports no failure. The retry warning includes only this metadata, excluding URLs, query strings, close reasons, error text, payloads, and Session IDs. `clientGeneration` counts this Controller's connection attempts, not Host process generations; a close code alone does not identify a TLS, proxy, or server fault. The [carrier decision](../../../.agents/notes/implemented/architecture/2026-08-04-websocket-downlink-carrier.md) explains first-failure attribution.

`connection/request` is the Host-side waterfall around every request accepted by the browser-trust fence. It receives the entry-time Node request headers and a `kind` of `http` or `upgrade`, then completes before RPC dispatch or event-stream opening. Authentication and request-context listeners must treat the headers as immutable and call `next()` so independent plugins compose; returning without delegation prevents later listeners and the carrier handler from running. Upgrade dispatch also supplies a socket-owned `signal`, aborted on close or error; listeners that retain stream authority must use this signal rather than the waterfall completion as its lifetime.

Managed Web deployments can set `browserPerformanceSamplePercent` to an integer from 0 to 100. The served index passes the rate to Web boot. Standalone Hosts default to zero. See [Gateway performance diagnostics](../../../gateway/README.md#performance-and-runtime-admission) for the collected stages and retention.

Host profile option `serverTiming: true` adds fixed numeric `Server-Timing` metrics to ApiProxy fallback POST replies; the default is `false`. `dsh_conn` measures the accepted runtime request through the request-context waterfall, body intake and response construction, and `dsh_rpc` measures unary payload validation, invocation and JSON construction. Browser-trust refusals before the waterfall, Gateway processing, network transfer, response-body consumption, GET streams/downloads and registered Remote routes are outside these spans. No request identifiers, paths or contents enter the header. Gateway supplies this option from `HGW_PERFORMANCE_ENABLED`; the [timing decision](../../../.agents/notes/implemented/architecture/2026-10-26-runtime-unary-timing.md) defines interpretation.

<a id="model-experience"></a>
## Model Experience

None, as the wire consumer layer moves already-composed messages between browser and host; nothing here reaches a model request.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **History availability follows the Host** — this carrier only transports the bounded `session.history` response; whether a deployment can read a cold log without resuming an Agent belongs to the Host persistence provider.
- **A plain-HTTP listener exposes the bearer cookie in transit** — such a deployment cannot mark the browser cookie `Secure`, so serving the same authority over a network can leak the session cookie; configuring TLS on the Web carrier ([`dsh-host-webserver`](../../host/webserver/README.md)) marks the cookie `Secure` and confines it to TLS.
- **The `/api` bridge buffers each request body in memory** — `maxRequestBodyBytes` (default 288 MiB, sized for the default 200 MiB aggregate image limit after base64 expansion plus envelope headroom) is therefore also the per-request resident bound; a streaming body path would be needed to lower it without shrinking the image limits.
- The outer bridge and inner Fetch parser use the same `maxRequestBodyBytes` value, so an admitted image envelope is not rejected a second time by a smaller parser default.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
