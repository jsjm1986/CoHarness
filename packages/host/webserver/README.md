---
description: "Web route-registration plugin: HTTP(S) and upgrade routes, an optional TLS listener, structured index injections, and static dist fallback; knows no harness concepts"
kind: "package-reference"
---

# @deepseek-ai/dsh-host-webserver

English | [中文](README.zh.md)

Web HTTP and upgrade-route registration plugin (default-exported `WebServer`, config `{host, port, tls?, compression?, compressionLevel?, compressionBrotliQuality?, compressionThresholdBytes?}`): a `node:http` server — `node:https` once `tls` names a certificate and key — that listens on activation and provides `ctx.webServer`. `register(route)` adds a named `exact`/`prefix` HTTP route; `registerUpgrade(route)` adds an upgrade route for an exact pathname. A duplicate path within either table throws because route patterns are a composition-level contract and a collision is a misconfiguration; both methods return a disposer that removes the registration. `registerFallback(handler)` registers the one handler for requests that match no named route. A second registration throws; the SPA dist server [`dsh-host-frontend-static`](../frontend-static/README.md) is the shipped owner, and the server returns 404 while none is registered. `tapIndex(transform)` adds an index.html transform, and `applyIndexTaps(html)` runs a body through the registered transforms in order; the fallback handler calls it on every index response. `renderIndexInjections()` appends a small `__DSH_BOOT_READY__` tail after structured rows; the served page resolves it immediately, while a preview bootstrap may settle the same deferred after its handshake. `AppWebEntry` awaits this optional signal before reading injected boot state. `port` reads the listening port (the OS-assigned value when `port` is 0, `undefined` before `listen` binds), `host` reads the configured bind host, `protocol` reads `'http:'` or `'https:'` for the bound listener, and `getOrigin()` reads the root URL local clients reach (composition-time facts other plugins adapt to, e.g. a session cookie's `Secure` flag or the directory-picker chooser). HTTP match order is fixed: exact over the whole table, then longest prefix, then the fallback handler. Upgrades match exactly and unmatched connections are closed; registration order carries no request-facing semantics.

`compression: 'auto'` negotiates Brotli, gzip, or identity for socket-backed HTTP responses using the client's `Accept-Encoding` preferences; equal preferences select Brotli before gzip. `compression: 'gzip'` offers only gzip and identity, and the default `'none'` leaves responses uncompressed. Eligible media types with known lengths below `compressionThresholdBytes` stay identity; eligible unknown-length responses may compress. `compressionLevel` controls gzip DEFLATE effort (0–9, default 1), `compressionBrotliQuality` controls Brotli quality (0–11, default 4), and `compressionBrotliWindowBits` controls the sliding-window size (10–24 bits, default 22). Existing content encodings, `Cache-Control: no-transform`, range responses, SSE, NDJSON progress streams, ZIP, and the packaged `.gz` Worker image stay unmodified. The shipped Web bundle uses auto with Brotli quality 5, a 19-bit window, gzip level 6, and a 1024-byte threshold. The socketless Web Worker tunnel transfers identity bytes. Route handlers retain the original request headers.

Immutable response bodies opt into a second path through the exported `precompressBody(identity, onError)`: the first read schedules Brotli (quality 9, the largest quality whose cost stays in the gzip ballpark) and gzip (level 1) variants on the libuv pool, so compression never runs per request or blocks the first response, and `selectVariant(body, acceptEncoding)` picks the best *settled* coding for one `Accept-Encoding` header — Brotli preferred, a still-compressing coding falling through to a ready one or identity. The owner sets `content-encoding` and `vary: accept-encoding` itself; a body already carrying `content-encoding` passes through the gzip middleware untouched, so the two compression paths cannot stack. A failed variant reports through `onError` and leaves the remaining codings plus identity served. The shipped owners are immutable frontend assets ([`dsh-host-frontend-static`](../frontend-static/README.md)) and plugin bundle responses ([`dsh-client-modules`](../../client/modules/README.md)).

The package knows no harness concepts and serves no files: the `/api` HTTP bridge and downlink WebSockets are routes owned by the connection plugin, plugin bundles and the HMR event stream are routes owned by the modules/hmr plugins, and dist serving belongs to the fallback owner. The upgrade handler owns the protocol handshake and connection contents; the webserver only delivers the raw socket and request. `host` takes one concrete IPv4 or IPv6 literal of a local interface — for example a container's own Pod address from `hostname -i`. A loopback literal (any address in 127/8, `::1`, or a mapped form of either) keeps the server on this machine; any other literal serves the network that address belongs to, over plain HTTP unless `tls` is set. An unspecified address — including the IPv4-mapped forms Linux reads as IPv4 any — is rejected at load instead of opening the port on every interface at once. `port` 0 requests an OS-assigned port; `ctx.webServer.port` reads the listening port afterwards, and the exported `isLoopbackHost(host)` and `isWildcardHost(host)` classify an address by its parsed value, so a mapped or zoned spelling classifies as the address it names. A dotted-quad IPv6 tail names the address's own low 32 bits, exactly as `listen` reads it, so `::0.0.0.1` is loopback `::1` while `::127.0.0.1` is the non-loopback `::7f00:1`; `normalizeBindAddress(host)` returns that address text — `127.0.0.1` for a genuinely mapped `::ffff:127.0.0.1`, `::1` for `::0.0.0.1` and for `::1%lo` — ready to be a URL host. `bindUrlHost(host)` writes that text as a URL host, bracketing IPv6, and returns `undefined` for a non-loopback zoned address that no URL can carry; `ctx.webServer.getOrigin()` combines it with the protocol and listening port into the root URL local clients reach, and throws before the port is bound or when no URL form exists. This server serves browsers only; Electron loads dist over `file://` and carries fetch over an IPC bridge. This package never prints; the URL line belongs to the shell.

`tls` serves the same routes over TLS on that one address: the carrier opens no second HTTP listener and never redirects. Both files are read once during activation, before the socket binds, so an unreadable, empty, or malformed file, a key that does not match the certificate, or a bind failure rejects initialization — a misconfigured certificate never falls back to HTTP. Paths resolve against the process working directory, the key must be unencrypted PEM, and `certFile` may hold a chain whose leaf certificate comes first. An explicit `tls: null` normalizes to an unset listener. Replacing either file takes a reload, and this carrier neither provisions nor renews certificates; clients still verify the certificate you supplied, with no shipped trust store, no HTTP-to-HTTPS redirect, and no HSTS header.

A listen failure (EADDRINUSE…) throws out of activation and rejects Loader composition with the bind diagnostic, and unusable TLS material rejects it too, naming the config field and the resolved path but never the file's contents; the failed candidate fiber is disposed. An HTTP request whose handling throws (a fallback owner's `decodeURIComponent` on a malformed %-escape, a client dropping mid-body) is answered 400 — or the socket destroyed when headers are already out — and logged as a warning; it never exits the process. An upgrade-handler exception or upgraded-socket transport error is logged as a warning and destroys its socket. Disposal starts `close()` and `closeAllConnections()`, destroys every tracked upgraded socket and every raw TLS connection — Node's `closeAllConnections()` reaches a TLS socket only after its handshake — and returns only after the HTTP server and those sockets have closed.

A `script-preload` row adds an advisory classic-script preload to the head. Its URL is HTML-attribute escaped, and the row does not execute the script or settle boot readiness; ordered `script-src` rows and the readiness tail retain those responsibilities.

`renderIndex(html, request?)` and `collectIndexInjections(request?)` forward the exact index request to `webserver/index-inject` listeners. Without a request, listeners collect only request-independent rows, as used by static workers. The caller authenticates an index before rendering; collecting rows neither admits a request nor installs a Connection request context. The module loader marks its index queue script with the optional `module-bootstrap` role, and theme bootstrapping marks its head style and body script with the optional `theme-bootstrap` role (`data-dsh-theme-boot`), so a client can verify installed rows and avoid duplicate theme injection before reusing the document.

`registerRequestGuard(guard)` installs a synchronous HTTP check before named routes and fallback dispatch. Guards run in registration order; returning false transfers response ownership to that guard and skips later guards and handlers. The returned disposer removes the check. Upgrade admission remains with upgrade-route owners. The carrier supplies no authentication or origin policy of its own.

## Summary

Browsers reach the web GUI over HTTP through `dsh-host-webserver`: a `node:http` server — `node:https` once `tls` names a certificate and key — where other plugins register named routes, upgrade routes, index startup inputs, and one fallback handler. It knows no harness concepts and serves no files — the `/api` bridge, plugin bundles, the HMR event stream, and the SPA dist belong to the plugins that register them. Route matching is fixed: exact over the whole table, then longest prefix, then the fallback handler. It serves browsers only; Electron loads dist over `file://` and carries fetch over an IPC bridge.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="model-experience"></a>
## Model Experience

None, as the HTTP carrier bridges browser and API handler and registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **No certificate lifecycle** — `tls` serves the PEM files present at activation: the carrier never provisions, renews, or watches them, and it applies Node's default TLS policy. Replacing a certificate takes a reload.
- **No server-wide auth or origin policy** — route owners such as `dsh-client-connection` enforce their own request policy. Binding a non-loopback address still exposes unprotected routes and static assets to that network.
- **Socket options are fixed** — config selects the bind host and port, while backlog and other socket settings remain internal until a deployment needs them.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- TLS test material is generated asynchronously at test time (`tests/tls-fixture.ts`), never committed: GitHub push protection rejects PEM private keys even in tests, and the certificate is disposable anyway. The helper shares one pending `selfsigned` generation per process, issues a 30-day self-signed certificate covering 127.0.0.1, `::1`, and `localhost`, and writes the key owner-only.

</details>
