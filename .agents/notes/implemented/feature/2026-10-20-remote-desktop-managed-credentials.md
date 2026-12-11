# Agent Note: Remote-desktop endpoints terminate authentication host-side through stored credentials

Status: implemented

English | [中文](2026-10-20-remote-desktop-managed-credentials.zh.md)

## Problem

Every remote-desktop attachment required the operator to type the target machine's login into a browser form: the RFB handshake ran end to end on the client socket, so the desktop password passed through every browser that opened a stream. Apple Remote Desktop authentication (security type 30) offers no anonymous mode, so a frequently used machine — the deployment's own Mac mini endpoint — made the prompt the single dominant interaction cost, and any operator-facing credential storage would have handed the raw password to the web client.

## Decision

An endpoint may declare `username` and `passwordRef`; declaring `username` alone is a load-time and admin-time configuration error, because a login name with nothing to authenticate it is meaningless. `passwordRef` is a credential-store reference — the existing `ctx.credentials` seam — never a value, so the endpoint file and the admin API carry identifiers only.

In a standalone profile, `serveStream` dials the endpoint and resolves the reference per stream through `ctx.credentials`. A Gateway endpoint belongs to the node, while personal and project Runtime credential stores are scoped to their own workloads. The node Gateway holds the credential and dials the administrator-configured endpoint. A one-use loopback ticket binds the current account, Runtime generation, endpoint and granted level. Grant and Runtime checks run again when the ticket is consumed. The Runtime retains consent, revocation, audit and recording ownership.

Both paths offer security type `None` to the browser. Upstream negotiation supports `None` (1) and Apple Remote Desktop (30). ARD derives the AES-128-ECB key as `MD5(sharedSecret)` and submits the 128-byte credential block. The Gateway terminates the exchange against the configured peer, so the Runtime receives neither the password nor material computed for a Runtime-supplied challenge.

`pumpRfb` gained `clientPreamble`/`upstreamPreamble` options so the managed path can inject the browser-facing `None` preamble while splicing residual bytes read past each handshake boundary. `RfbClientFilter` operates in phases: a view attachment presented `None` starts in the framed-message phase — the client never sends a security selection the upstream already consumed — while the interactive path still parses the preamble before framing begins.

The admin surface carries the same contract: `endpoints.json` rows and the gateway admin service accept the two fields, reject `username` without `passwordRef` (`remote-desktop-username-without-passwordref`) and reject non-POSIX `passwordRef` values (`remote-desktop-passwordref-invalid`), and the endpoint editor labels the mode without ever requesting or displaying a password.

## Alternatives considered

**Browser-side credential persistence.** Rejected: it stores the machine password in web-client state and still sends it through every attaching browser — the opposite trust direction from keeping the secret inside the host's credential store.

**A dedicated remote-desktop secret store.** Rejected: `credentials-local` already owns `$DSH_HOME/.credentials.yaml` with POSIX-reference validation, layered resolution, and update notification; a second store would split rotation, backup, and permission policy per credential kind.

**Always-on host-side negotiation for unmanaged endpoints.** Rejected: without a stored reference there is nothing to authenticate with, and intercepting the handshake on interactive endpoints would break the browser's `credentialsrequired` flow. The managed mode engages exactly where a reference exists; every other endpoint keeps the end-to-end handshake it had.

## Consequences

Administrators set the login and reference once in the endpoint configuration (or Admin → Remote Desktop); operators attach without a prompt. The interactive path is untouched — endpoints without `passwordRef` behave exactly as before — and grant, consent, audit, view-only filtering, and recording semantics apply identically under both modes. The upstream-negotiation surface is deliberately narrow: `None` and ARD cover macOS Screen Sharing and the common Linux VNC servers; a server limited to password-only VNC authentication (type 2, DES) cannot be managed and must stay interactive until a DES path exists.

`tests/managed-handshake.spec.ts` drives the exchange against an in-memory ARD server that decrypts the real AES-ECB credential block and recovers the submitted login, and asserts the browser-facing preamble plus post-auth view filtering. `tests/service.spec.ts` covers a reference that resolves to nothing, a view-only managed attachment, and a `username`-without-`passwordRef` load error; the gateway service spec rejects the same invalid combinations at the admin boundary.

## Verification

`pnpm vitest run packages/remote-desktop/remote-desktop-vnc` covers the crypto exchange, residual-byte splicing, filtering, and failure modes; `pnpm vitest run gateway` covers the admin schema.
