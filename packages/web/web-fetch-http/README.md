---
description: "Anonymous public HTTP(S) fetch provider for the DeepSeek Harness web capability seam (ctx.web)"
kind: "package-reference"
---

# @deepseek-ai/dsh-web-fetch-http

English | [中文](README.zh.md)

An anonymous public HTTP(S) `WebFetchProvider` for the harness [web capability seam](../web/README.md) (`ctx.web`). It retrieves a concrete URL and returns a status code plus bounded decoded content.

This is an **implementation** package: it registers a provider into `ctx.web`, it does not own the key and it does not register a model-facing tool. It is a function/namespace plugin (`inject: ['web']`).

## Summary

Fetch public HTTP(S) pages through `ctx.web` without credentials. The provider validates URLs and pins connections to public addresses, allows same-origin redirects, caps response bytes and characters, and sends an explicit `User-Agent`. Non-2xx statuses arrive as results. Non-public destinations, binary data and unsupported content types fail. The `web_fetch` tool in `dsh-tool-web` renders the body.

When DNS64 discovery fails, a direct request can use its validated IPv4 candidates. IPv6-only and proxy-routed requests require successful verification when their local answer contains IPv6.

## Table of Contents

- [Responsibility split](#responsibility-split)
- [Transport hygiene](#transport-hygiene)
- [Config](#config)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="responsibility-split"></a>
## Responsibility split

The provider owns **safe resource retrieval**: URL validation, HTTP transport, redirect policy, a resource-backstop timeout, abort propagation, byte caps, charset decoding, content-type classification, and binary rejection. `@deepseek-ai/dsh-tool-web` owns **presentation** (HTML→markdown, truncation formatting). A non-2xx HTTP response is a *result* (status code + decoded body), not an error; `WebError` is reserved for failures to safely retrieve or represent the resource.

The provider's `timeoutMs` is a resource backstop for direct `ctx.web.fetch()` callers and misconfigured deployments, not the model-facing tool-call budget. [`dsh-tool-call-timeout-policy`](../../guard/timeout-policy/README.md) owns the `web_fetch` tool-call budget by arming `exec.signal`.

A shipping web-tool deployment sets the provider backstop above the tool budget, so model calls normally return `TOOL_TIMEOUT`. If the outer deadline reaches the provider first, the provider reports `WEB_ABORTED` and the outer policy replaces it with `TOOL_TIMEOUT`. `WEB_FETCH_TIMEOUT` therefore identifies a direct service caller whose provider budget elapsed.

<a id="transport-hygiene"></a>
## Transport hygiene

Transport errors distinguish DNS, TLS, refusal, interruption, timeout and unreachable networks. Cancellation and the caller’s deadline take precedence. An HTTP response retains its status, including a non-success status.

- Accepts only `http:` and `https:` URLs; rejects credentials in URLs (`WEB_BLOCKED_URL`) and over-long/malformed URLs (`WEB_INVALID_URL`).
- Enforces a max URL length, response byte cap (`WEB_FETCH_TOO_LARGE`), decoded body character cap, timeout (`WEB_FETCH_TIMEOUT`), and redirect hop cap. Byte and text limits leave out an incomplete trailing character.
- Propagates the caller's abort signal (`WEB_ABORTED`) into the network request and the streaming read.
- Follows only **same-origin** redirects; a cross-origin redirect fails with `WEB_REDIRECT_BLOCKED`, requiring a fresh tool call (the model of Claude Code's WebFetch).
- Cancels the response body before releasing the connection when a redirect location cannot be parsed. The caller receives `WEB_PROVIDER_ERROR`.
- Sends an explicit product `User-Agent`, never a browser disguise.
- Rejects unsupported (e.g. binary) content types with `WEB_UNSUPPORTED_CONTENT_TYPE`.
- Resolves every hostname before connecting and rejects loopback, private, link-local, multicast, and other non-public addresses (`WEB_BLOCKED_URL`). The validated address set is pinned for the request so a DNS rebinding response cannot switch the connection to a private destination.
- Honors the centralized outbound proxy policy ([`dsh-http-proxy`](../../util/http-proxy/README.md)). Managed projects send a CONNECT tunnel to a validated IP while retaining the original HTTP Host and TLS identity. Operators may approve an exact proxy origin to enforce its own origin resolution policy. Personal and standalone profiles keep the configured proxy's destination resolution.

<a id="config"></a>
## Config

| Key | Default | Meaning |
|---|---|---|
| `maxUrlLength` | `2048` | Maximum accepted request URL length. |
| `maxResponseBytes` | `5_000_000` | Maximum response body size in bytes. |
| `maxBodyChars` | `100_000` | Maximum decoded body length in characters. |
| `timeoutMs` | `30_000` | Fetch timeout within Node's timer range — a resource backstop for direct `ctx.web.fetch()` callers, not the model-facing tool-call budget (that is `dsh-tool-call-timeout-policy`). |
| `dns64DiscoveryTimeoutMs` | `1500` | Additional deadline for DNS64 prefix discovery within the request timeout. |
| `maxRedirects` | `5` | Maximum same-origin redirect hops (`0` follows none). |
| `userAgent` | `deepseek-harness/…` | `User-Agent` header. |

The numeric limits are validated at plugin construction: every cap except `maxRedirects` must be a positive finite number, and `maxRedirects` must be a non-negative integer. An invalid value throws rather than silently constructing a provider with nonsensical limits.

<a id="model-experience"></a>
## Model Experience

Indirectly, through `dsh-tool-web`, which renders this provider's `maxBodyChars`-bounded decoded text or markdown-shaped HTML under its fetch-result wrapper while redirects, headers, and transport limits remain hidden.

#### KV Cache effect

No direct invalidation; the named consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

- **Public-network policy is deliberately strict** — destinations that resolve to any non-public address are rejected, and all same-origin redirect hops are resolved and checked again. Deployments that need private services must provide a separate, explicitly reviewed provider rather than weakening this policy.
- **Managed proxy support** — a proxy outside the operator's approved list must support CONNECT to the validated address and port. Every route requires local DNS validation before proxying. A failed tunnel can try the next validated address before any origin request is sent.
- **Only textual content decodes** — html/xhtml and `text/*`-plus-JSON/XML families; a missing `Content-Type` or any binary type throws `WEB_UNSUPPORTED_CONTENT_TYPE`, and text-extractable PDF decoding is named deferred work.
- **Charset comes only from the `Content-Type` header** (UTF-8 default) — an HTML `<meta charset>` declaration is ignored, and a declared-but-unrecognized charset label throws rather than falling back.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
