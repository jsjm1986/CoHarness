---
description: "OpenSSH connection configuration and remote helper lifecycle for deployments composing POSIX file, process and sandbox providers."
kind: "package-reference"
---

# @deepseek-ai/dsh-ssh

English | [中文](README.zh.md)

## Summary

`dsh-ssh` connects a Linux, macOS, or Windows Harness host to an installed helper on a POSIX SSH host. A deployment-owned OpenSSH alias supplies authentication and host identity. The connection verifies installed artifact digests before readiness, and the helper owns remote cleanup when the connection closes or its lease expires.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Compose this service with [`fs-ssh`](../fs-ssh/README.md), [`subprocess-ssh`](../subprocess-ssh/README.md) and [`sandbox-ssh`](../sandbox-ssh/README.md) in a custom `dsh` profile. The host runs the Harness, model transport and Session storage; the remote machine supplies the files and processes. Headless profiles support this arrangement.

### Deployment prerequisites

Deploy a helper that supports `fs.writeBytes` before enabling binary consumers. It validates base64, applies remote policy and guards, and rejects writes larger than 8 MiB after decoding.

The execution target runs Linux or macOS. A Linux or macOS Harness host needs OpenSSH multiplexing and server-side Unix-socket forwarding. A Windows host discovers OpenSSH in the Git for Windows installation on `PATH`. Set `sshExecutable` to use a compatible OpenSSH executable with binary stdin/stdout. Windows uses key authentication and needs local TCP forwarding on the server for destinations on `127.0.0.1`. A TCP-only `PermitOpen` list also blocks Unix-socket forwarding for Linux and macOS clients using the same SSH account.

Configure the alias, authentication and pinned host key before startup. The service requires strict host-key checking and disables agent forwarding. Interactive authentication is unavailable. Consumers forwarding a Host service to remote loopback on Linux or macOS also need server-side TCP remote forwarding with the requested loopback bind (`GatewayPorts no` or `clientspecified`).

Install an [SSH helper executable archive](../ssh-helper-runtime/README.md), or the built helper script with its matching Node dependencies. Keep the runtime outside the workspace and writable temporary roots. They must also remain outside a backend’s replaced temporary tree, such as bwrap’s private `/tmp`; the workspace may still be under `/tmp`. Digest verification detects an unexpected installed artifact after helper startup; it does not make writable deployment files safe to execute or authenticate a malicious SSH host.

Windows readiness requires a helper that negotiates loopback TCP streams. Deploy the matching helper and configure its digest when enabling Windows clients.

| Field | Default | Meaning |
|---|---|---|
| `host` | required | Existing OpenSSH host alias |
| `sshConfigFile` | OpenSSH's default files | Absolute local configuration path passed to OpenSSH via `-F` |
| `sshExecutable` | `ssh` on POSIX, Git for Windows OpenSSH on Windows | Absolute local OpenSSH executable |
| `launch` | required | `{ kind: "executable" }`, or `{ kind: "node-script", node: "/absolute/node" }` |
| `helper`, `workspace` | required | Absolute remote helper entry and default workspace |
| `passwordRef` | omitted | Linux and macOS only. Credential reference read through `SSH_ASKPASS`. Its value stays out of argv, environment, session data, and logs |
| `helperHash` | required | Lowercase SHA-256 of the installed helper entry |
| `launch.bootstrapPath`, `launch.bootstrapHash` | omitted | Paired remote PTC script and digest; only for `node-script` |
| `requestTimeoutMs` | `30000` | Connection and administrative-request deadline, from 1 through 2,147,483,647 ms |
| `maxFrameBytes` | `67108864` | Per-message JSON payload ceiling, at most 64 MiB |
| `maxPending` | `128` | Ordinary outstanding requests; heartbeat and bounded cleanup requests have reserved capacity |
| `leaseMs` | `30000` | Helper heartbeat lease, from 3000 to 600000 ms |

Pass the verified `ctx.ssh.ptcLaunch` as the `launch` configuration of [`NodePtcRuntime`](../../ptc-runtime/ptc-runtime-node/README.md). Executable deployments include their worker. Script deployments require both bootstrap fields for PTC. Filesystem and Bash use may omit them. The getter refuses an unconfigured script bootstrap. The client rejects mismatched protocol versions, runtime kinds and helper digests before readiness. Follow the [SSH protocol 4 migration](../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/ssh-path-metadata-protocol/guide.md) for a pinned helper.

### Dedicated verification hosts

`ctx.verificationAuthorization.resolveForTool()` checks a separate administrator grant for this project, caller, tool call, target and task list. Its revocable result carries the registered machine UUID and fixed command arguments. The ordinary `ctx.sshAuthorization` service cannot grant verification access, and verification never redirects the Session's SSH target.

A dedicated verification host requires Linux with bubblewrap or fully enforcing Landlock, an updated helper, the registered repository at its canonical path, Git on `PATH` and full [local sandbox](../../sandbox/sandbox-local/README.md) enforcement. Install its registered UUID as the only line of `/etc/coharness/verification-id`. Both file and directory must be root-owned, readable or traversable by the helper, free of symlinks and unwritable by group and others. The file must have one link. Use a separate unprivileged SSH account with read access to that repository and write access to its private temporary tree. Keep credentials and unrelated data off the host and restrict network access at deployment. The filesystem sandbox alone cannot isolate network access or all reads.

An unmarked host keeps the ordinary SSH protocol and existing client configuration. A marked helper refuses an ordinary handshake through any alias. Dedicated connections require the matching UUID back from the helper before sending data. Older helpers cannot accept verification. Replace any legacy helper entry points before dedicating a host.

The helper checks sandbox availability and describes the prepared Git commit before the transfer prompt and rechecks it before copying objects. It uses Git plumbing with hooks and fetching disabled, omits the index, dirty files and untracked files, and applies the selected text changes inside a fresh private directory. The dedicated RPC permits one fully confined command there, with no arbitrary filesystem, shell or terminal access. Closing the workspace removes the copy. A disconnected transport or expired lease also stops managed processes and removes the private tree. A host crash or failed cleanup may require an administrator to remove an abandoned directory. Tree entries must name supported Git blobs with a decimal byte count and a safe relative path. The helper rejects malformed batch replies and preserves the executable bit of a replaced file.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Administrative SSH and data transports use a privately isolated local subprocess provider. They request infrastructure admission before allocation and retain it until the native Host process range exits. The subprocess provider scrubs credentials from the environment.

The connection retains each subprocess provider through `retainConsumer()`. Its returned disposer joins cleanup already in progress and removes the consumer only after success. Shutdown rejects ordinary new requests while admitted process termination and wait remain available; it drains these consumers before closing the helper and local transport. Host carrier provider disposal still runs after failed remote cleanup.

`forwardLoopback()` on Linux and macOS allocates a remote `127.0.0.1` TCP listener for one local loopback service. Its retained disposer drains the local consumer, cancels the original forwarding request and confirms remote cancellation through a later helper round trip. Caller cancellation waits for an allocation already sent to OpenSSH before rolling it back. Malformed results or unconfirmed cleanup invalidate the connection and join its local process. Concurrent owners cannot share the same local service port.

Administrative RPC has a dedicated SSH exec channel. Linux and macOS multiplex Unix-socket forwards. Windows uses one managed OpenSSH stdio forward per stream to an ephemeral loopback port on the helper. Program output and administrative replies have independent SSH channel windows.

Each stream reservation has a random 256-bit TLS pre-shared key carried only by administrative RPC. TLS authenticates both endpoints and protects every stream byte; the key is never sent as a stream preface. Socket directories are private (`0700`) and sockets use `0600`. Replacing a writable socket path cannot impersonate an endpoint or reveal the stream key; an attacker can still interrupt service or relay opaque TLS records.

Connection disposal joins forwarding and cancellation subprocesses and partially established streams before removing local resources. Transport loss rejects pending operations and invalidates the connection. The helper starts managed cleanup on SSH EOF, termination signals or heartbeat expiry. A disconnected client cannot confirm the remote outcome; operations are never reconnected or replayed automatically.

Failed startup and process results release their reservations after native quiescence; the bounded completion cache preserves the original rejection for later result reads. Helper shutdown shares one cleanup attempt across callers and retains failed endpoint or directory cleanup for retry. Ordinary operations remain refused after shutdown begins; a later close request can retry cleanup without replaying program effects. The helper joins admitted text-stream allocation, reads and iterator cleanup before releasing the local filesystem provider. Each open iterator shares one close task until release finishes. The helper disposes local providers and removes its private root only after process cleanup succeeds. The remote process owner releases default spill storage after collection settles. Completed spill paths remain readable until external cleanup.

For terminals opting into shell activity observation, root exit retains the reservation and its remaining work. Activity RPC continues to reach the provider; explicit termination awaits quiescence before releasing endpoints and recording the completed result. Helper connection disposal and lease expiry retain their existing termination authority.

The connection disables the helper’s SIGUSR1 debugger activation: the script invocation uses `--disable-sigusr1`, and the executable invocation supplies that flag through `NODE_OPTIONS`.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [SSH subsystem](../../../docs/subsystems/ssh.md) — execution coordinates, transport semantics and lifecycle ownership.
- [POSIX SSH decision](../../../.agents/notes/implemented/architecture/2026-09-11-posix-ssh-runtime.md) — rationale, alternatives and required verification.

-----

<a id="model-experience"></a>
## Model Experience

None, as host aliases, authentication and stream capabilities are private deployment details and consumers own every model-visible operation.

#### KV Cache effect

This provider contributes no request-prefix content. Its consumers own model-visible tools and results.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The helper supports Linux and macOS execution targets. Deployment provisioning, reconnect, and replay are caller responsibilities.
- Windows clients support key authentication and program streams. Reverse loopback forwarding is available on Linux and macOS.
- Web workspace UI paths still assume host filesystem access; use headless or a custom composition whose consumers honor provider paths.
- TLS stream keys do not protect against remote OS process-memory inspection or debugging. File-effect policy retains the selected sandbox backend’s limits.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

</details>
