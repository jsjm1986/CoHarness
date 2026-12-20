# Temporary tunnel

## Choosing a tunnel mode

| Mode | Best for | Address and credential ownership |
|---|---|---|
| Quick tunnel (default) | Users without a domain or operator tunnel | Random `*.trycloudflare.com`; no account, domain, or token; rotates on restart |
| Named tunnel | Fixed team/domain deployment | Operator owns DNS, ingress, and credentials; plugin only binds a fixed loopback port |
| Alternative provider | User explicitly chooses SSH forwarding or another tunnel service | That provider owns availability, credentials, expiry, and policy consequences |

## Policy: detect, never download

A plugin resolves an already-installed `cloudflared`; it must not download a binary or bundle its own tunnel implementation. When no executable exists, fail loudly, report the matching platform install option below, and let the user decide.

## Resolution order

Use the first candidate that exists **and is a file** (`statSync(path).isFile()`, not merely `existsSync`):

1. `config.cloudflaredPath` from the plugin row.
2. `DSH_CLOUDFLARED`, then `HGW_CLOUDFLARED`.
3. `$HGW_TUNNEL_STATE_DIR/bin/cloudflared(.exe)`, then legacy `$HGW_TUNNEL_STATE_DIR/cloudflared(.exe)`.
4. `~/.harness-gateway/tunnel/bin/cloudflared(.exe)`, then legacy `~/.harness-gateway/tunnel/cloudflared(.exe)`.
5. `cloudflared(.exe)` in each `PATH` entry.
6. Well-known locations: `/opt/homebrew/bin/cloudflared` then `/usr/local/bin/cloudflared` on macOS; `/usr/local/bin/cloudflared` then `/usr/bin/cloudflared` on Linux.

The two `HGW_*` and `.harness-gateway` candidates are simply absent on standalone DSH; no gateway is required.

## Missing-binary install guide

Use the pinned `2026.9.3` release when downloading manually. These are the verified SHA-256 values also used by the gateway tunnel supervisor; never invent another version or hash.

| Platform | File | SHA-256 | Package-manager alternative |
|---|---|---|---|
| Windows x64 | `cloudflared-windows-amd64.exe` | `f096265ec2fcbe9bb6e2d64268db167ced3fcbb83d894bdb9e2fcdb26f2ea7e2` | `winget install Cloudflare.cloudflared` |
| macOS arm64 | `cloudflared-darwin-arm64.tgz` | `587c2cfb1c230fe36c7fa7727da78be459dae028cabe8c001291999350f07095` | `brew install cloudflared` |
| macOS x64 | `cloudflared-darwin-amd64.tgz` | `d1155d0837487f261183b15c1eab6c4ebcad9dc49b94675f1524c3564cea3977` | `brew install cloudflared` |
| Linux x64 | `cloudflared-linux-amd64` | `77e26d8d900e0b8469f416239d14b5f296525fdf79fee6f511ef55609e3fbac2` | install the downloaded binary in `PATH` |
| Linux arm64 | `cloudflared-linux-arm64` | `aaeb2d7d0da3614634c7e03ab13487a1522c2e79165ed2929cfe23d5e95b326d` | install the downloaded binary in `PATH` |

Report the row matching the user's platform plus the escape hatch: set the plugin row's `config.cloudflaredPath` to an absolute executable path. Verify a manual download's SHA-256 before using it.

## Start a quick tunnel

```js
spawn(cloudflared, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`],
  { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
```

- `--no-autoupdate` keeps the child from replacing its own binary.
- A quick tunnel needs no account, config file, or token. Its URL is `https://<random>.trycloudflare.com` and changes on every start.
- The URL appears on **stderr**. Match `https://[a-z0-9-]+\.trycloudflare\.com` once while retaining only a bounded stderr tail.
- Budget 30 seconds. If no URL arrives, kill the child and report the stderr tail.
- Do not log a named tunnel connector token. Quick tunnels carry no credential.

## Abort-safe startup and lifecycle

Startup is a race-prone interval, not a fire-and-forget spawn:

- Register the plugin's owning `ctx.effect` synchronously before the first `await` in `apply`, with an **async** disposer.
- The disposer should await both sides of quiescent teardown — `Promise.allSettled([terminateChild(tunnelChild), closeHttpServer(server)])` — before removing the status file. `terminateChild` resolves only after child `exit`/`close` or a hard cap, and cancels its SIGKILL/hard-cap timers when the child exits.
- Pass an `AbortController.signal` into tunnel startup. If unload aborts startup, immediately kill the child and settle startup instead of waiting for the 30-second timeout.
- After every `await`, check whether the plugin was disposed. Await teardown of any just-created server or child without mutating live state or registering late cleanup.
- Server close uses `closeAllConnections?.()` before `close()` and awaits the close callback, so an immediate fixed-port remount does not hit `EADDRINUSE`.

This prevents both an orphaned public tunnel and a stale status file after disable, uninstall, or HMR reload.

## Rate limits and post-startup crashes

Cloudflare can refuse quick-tunnel allocation with `quick tunnel provisioning failed ... 429` or `status 429`. Detect that stderr during startup and fail immediately rather than waiting 30 seconds. Kill the child, record the rate-limit reason, tell the user to back off, and offer an operator-managed or user-selected alternative. Do not retry in a loop.

A tunnel can also die after publishing its URL. Keep an `exit` listener after startup: while the plugin is not disposed, clear the published URL, record `cloudflared exited unexpectedly (...)`, log a warning, and rewrite the status file. Without this, health and status can silently claim a dead public URL is live.

## Alternative providers

When quick tunnels are unavailable, another temporary provider fits only when the user chooses it: a child process forwards the loopback port and prints a public URL.

| Provider | Shape | Caveats |
|---|---|---|
| SSH remote forward (for example pinggy or the user's server) | `ssh -p 443 -R0:127.0.0.1:<port> <host>` with strict host-key checking and an explicit known-hosts file | Free tiers often expire; read the real banner and report when none appears. |
| Another tunnel CLI named by the user | Parse that tool's real output | Discuss account, credential, and organization-policy consequences first. |

A gateway's existing named tunnel normally points at the gateway web surface, not at the plugin's port. Do not claim that address publishes the plugin.

## Named tunnel entry (operator-managed)

For a stable address without plugin-owned credentials:

1. The plugin binds a **fixed** loopback port (`config.port`) and starts no tunnel child.
2. The operator adds ingress (`hostname` or an approved path prefix → `http://127.0.0.1:<port>`), creates any needed DNS record, and reloads the tunnel.
3. The plugin row carries `publicUrl: https://<name>`; the plugin publishes that address.

Ingress must precede any catch-all rule. The plugin never reads or writes tunnel credentials or tunnel configuration.

## Reachability and cleanup proof

A `*.trycloudflare.com` URL is useful only if this machine can reach Cloudflare and the visitor can reach the edge. Verify loopback first, public URL second, then real side effects. On unload both the loopback port and public URL must stop answering; use the cross-platform process checks in `verify.md` to look for orphaned `cloudflared` processes.
