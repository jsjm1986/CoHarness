---
description: "VNC/RFB provider for ctx.remoteDesktop — JSONL grant store, consent-covered resolve → confirm → attach → serveStream flow, append-only audit log, and an RFB pump that drops input frames on view-only attachments"
kind: "package-reference"
---

# @deepseek-ai/dsh-remote-desktop-vnc

English | [中文](README.zh.md)

**`VncRemoteDesktop`** implements `ctx.remoteDesktop` over the RFB protocol: it stores administrator grants in a JSONL file, enforces `resolve → attach → serveStream`, and pumps each upgraded socket to a configured VNC endpoint. A `view` attachment routes client→server bytes through `RfbClientFilter`, so key, pointer, and clipboard frames are dropped inside the provider.

## Summary

Install this provider when the harness serves human remote-desktop access to machines running a VNC server (macOS Screen Sharing, UltraVNC, KasmVNC, x11vnc). Administrators manage grants through the service's `grant`/`revoke`/`setLevel`; users `confirm` once per grant set, then `attach` and open the returned stream path with a one-time token.

## Table of Contents

- [Configuration](#configuration)
- [Attachment flow](#attachment-flow)
- [Managed credentials](#managed-credentials)
- [View-only enforcement](#view-only-enforcement)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="configuration"></a>
## Configuration

Initialization runs in Cordis’s service lifecycle. The provider becomes available only after its grant store, audit log and configured endpoint file load successfully; permission and parsing failures remain startup errors. Disable the plugin entry explicitly when no VNC service is required. Local graphical-session discovery does not disable configured external endpoints.

| Field | Semantics |
|---|---|
| `endpoints` | `{ nodeId, desktop?, host, port, username?, passwordRef? }` rows; duplicate target keys fail at load. `passwordRef` binds a credential-store reference (see [Managed credentials](#managed-credentials)); `username` is the login name password-authenticated servers need. |
| `endpointsFile` | `{endpoints: [...]}` JSON maintained by the deployment's administration surface; replaces the inline list and reloads on change. A malformed write keeps failing loudly on each call until a valid file lands. |
| `grantsFile` | JSONL grant-store path, rewritten atomically per mutation and reloaded when an external writer replaces it; `':memory:'` selects a volatile store. A malformed line fails loudly while the last good rows stay in effect. |
| `recordingDir` | Directory receiving `<sessionId>.rfb` raw stream captures for grants flagged `recording`; empty disables it and a flagged `serveStream` fails. |
| `streamPath` | Pathname the stream mount serves; clients append `?token=`; default `/api/remote-desktop/stream`. |
| `attachTokenTtlMs` | Attach-token validity window; default `60000`. |
| `auditFile` | Append-only JSONL audit path; `':memory:'` selects a volatile window. |
| `auditCapacity` | Audit events retained for `audit()` queries and reloaded from the file tail; default `1024`. |
| `probeTimeoutMs` | `status` endpoint-probe timeout; default `3000`. |
| `gatewayStore` | Use the node Gateway for endpoint and grant state and for audit. The Systemd launch profile sets it and injects `gatewayRuntime`; it defaults to `false`. |
| `gatewayStoreTimeoutMs` | Deadline per Gateway state request in milliseconds; default `10000`. |

Provider disposal rejects new operations, cancels pending attachments, in-flight connections and handshakes, and awaits owned streams, recordings and queued audit appends. A transport returned after cancellation is closed before any RFB pump can start. Grant writes admitted before disposal finish under the existing commit and audit rules. The RFB transport owns connection errors through recorder setup and handshake. A required recorder opens before forwarding and its write completion bounds delivery to the browser.

Systemd profiles with `gatewayStore` read endpoint and grant state through the authenticated node Gateway. The Gateway owns the private audit file and binds it to the configured organization. New events belong to the current account ID. Administrators in that organization can also inspect earlier rows without account IDs. A detach records the prior attachment under the same Runtime generation, including during teardown. Required recordings use `$DSH_HOME/remote-desktop/recordings` under that Runtime.

<a id="attachment-flow"></a>
## Attachment flow

The provider detaches open streams when their grants expire or lose the required level. `grantRefreshIntervalMs` bounds checks for external grant-file edits while attachments are active and defaults to 1,000 ms. New audit and recording files are private to the service account on POSIX.

`confirm` resolves the caller's grants, records consent covering the resolved grant set at the requested level (a `consent` audit event), and returns the spec so the caller learns its recording flag. `attach` then resolves again, requires a covering consent (`REMOTE_DESKTOP_CONSENT_REQUIRED` otherwise — a new grant in the set, a level raise, or a restart all demand a fresh `confirm`), mints a one-time branded token, and returns `{ path, token }`. The transport mount upgrades the client socket at `path` and calls `serveStream(token, socket)`; the provider consumes the token exactly once, dials the configured endpoint, and pumps until either side closes. `detach` and pump teardown share one commit path that records the `detach` audit event and emits `remote-desktop/attached`. A consumed token's session also detaches on any pre-pump failure — a missing endpoint, an unreachable dial, a recorder that cannot open — and an unconsumed token expires into the same detach path after `attachTokenTtlMs`. `revoke` and `setLevel` re-evaluate every live session against the remaining grants: a session whose resolved level is no longer authorized is detached and audited.

Grant mutations publish to the in-memory authorization set only after the complete candidate file is atomically replaced. Failed writes leave the last committed grants in effect and are not included in later writes. Mutations and reloads serialize within one store instance. Durable mutations also acquire the shared local writer lock, reread current rows and preserve independent writers' revocations and grants. Cached file revisions include device, inode, size and nanosecond modification/change timestamps, so replacement remains visible when mtime is preserved. Cooperating Gateway writers use the same `grants.jsonl` lock; different hosts or PID namespaces sharing the path are unsupported.

<a id="managed-credentials"></a>
## Managed credentials

An endpoint that carries `passwordRef` switches the stream into credential-managed mode: at `serveStream` the provider resolves the reference through `ctx.credentials` — per stream, so a rotated value lands on the next attachment — then authenticates to the VNC server host-side while the browser socket negotiates security type `None`. The desktop password never leaves the host and the client never renders a credentials form. `username` supplies the login name Apple Remote Desktop authentication (security type 30) requires; a `username` without `passwordRef` is a load-time configuration error, while `passwordRef` alone also serves `None`-capable endpoints. When the endpoint declares a reference but no credentials provider is mounted — or the reference resolves to nothing — the stream fails loud rather than degrading into a prompt the browser cannot answer. Upstream security negotiation supports `None` (1) and Apple Remote Desktop (30); a server offering neither is refused with `REMOTE_DESKTOP_TRANSPORT`, and a rejected credential surfaces as `REMOTE_DESKTOP_FORBIDDEN`.

<a id="view-only-enforcement"></a>
## View-only enforcement

The provider follows the version and security offer from both peers before filtering client frames. View attachments accept RFB 3.3, 3.7, and 3.8 handshakes with supported security methods. The filter forwards display requests after ServerInit and discards input incrementally under fixed protocol bounds. The view path omits Fence, Continuous Updates and Extended Clipboard offers from SetEncodings so the server does not negotiate extensions requiring client replies outside the display policy.

The stream closes on unsupported security methods, malformed frame boundaries, or over-limit fields.

Message numbers follow [RFC 6143 §7.5](https://www.rfc-editor.org/rfc/rfc6143.html#section-7.5): `SetPixelFormat` (0), `SetEncodings` (2), and `FramebufferUpdateRequest` (3) pass; `KeyEvent` (4), `PointerEvent` (5), and `ClientCutText` (6) are dropped. Frames retain their classification across arbitrary socket chunk boundaries.

**Runtime invariant:** No companion is published. Grant, session, and audit truth live in the capability's stores and log; the provider keeps only per-connection transport state, exercised directly in `tests/`.

<a id="model-experience"></a>
## Model Experience

None, as the provider transports a human's screen and input frames; nothing here enters prompts, tool schemas, or model results.

#### KV Cache effect

None; the provider contributes no model request prefix.

## Known Limitations and Deferred Work

- The view-only filter frames security types `None` and `VNC authentication`; other types (Tight, VeNCrypt, Apple DH) pass under `control` attachments but refuse `view` ones.
- Managed authentication speaks `None` and Apple Remote Desktop (30); a server limited to password-only VNC authentication (2) cannot use `passwordRef` — the runtime crypto carries no DES — and stays on the interactive prompt by remaining unmanaged.
- Consents are in-memory: a restart requires one fresh `confirm` per grant set; `auditFile` makes the audit trail itself durable.
- Recordings capture the raw RFB stream; playback/transcoding is out of scope.
- Endpoint reachability goes through the protected `dial` seam; routing it over the remote-session reverse tunnel is the integration follow-up.
- Use `gatewayStore` in managed Systemd profiles. Other production profiles keep durable grants in `grantsFile`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The pump has no backpressure semantics beyond Node stream pause/resume; server→client traffic dominates and flows unfiltered by design.

</details>
