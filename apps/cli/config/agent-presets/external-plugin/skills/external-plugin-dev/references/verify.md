# Verifying an external plugin

Do not claim the link works because installation succeeded or `cloudflared` started. Prove each hop in order: loopback semantics → public URL → real side effect → cleanup.

## 1. Loopback first

Read the plugin status file for `port`, `publicUrl`, `error`, and `at`. A missing `port` or stale timestamp is already a failure.

macOS/Linux/Windows with curl:

```sh
curl -sS -i --max-time 10 "http://127.0.0.1:<port>/api/health"
curl -sS -I --max-time 10 "http://127.0.0.1:<port>/api/health"
curl -sS -i --max-time 10 -X POST -H 'content-type: application/json' --data '{"ping":true}' "http://127.0.0.1:<port>/api/echo"
```

Windows PowerShell:

```powershell
Invoke-WebRequest -Uri "http://127.0.0.1:<port>/api/health" -UseBasicParsing -TimeoutSec 10
Invoke-WebRequest -Uri "http://127.0.0.1:<port>/api/echo" -Method Post -ContentType 'application/json' -Body '{"ping":true}' -UseBasicParsing -TimeoutSec 10
```

Expected happy paths: `GET /api/health` 200 JSON, `HEAD /api/health` 200 with empty body, `GET /` 200, valid JSON `POST /api/echo` 200. A loopback failure is a plugin bug; diagnose the tunnel only after this passes.

## 2. Negative HTTP checks

Use curl (`-w '%{http_code}'`) or catch PowerShell's `WebException`/`HttpResponseMessage` depending on PowerShell version. Verify at least:

- `GET /api/echo` → `405` and `Allow: POST`
- `POST /api/echo` with a non-JSON content type → `415`
- malformed JSON → `400`
- body over 64 KiB → `413`
- unknown path → `404`
- bad/missing credential on an authenticated route → `401`, never `500`

Example oversize check without writing shell-specific binary gymnastics:

```sh
node -e "fetch('http://127.0.0.1:<port>/api/echo',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({x:'a'.repeat(70*1024)})}).then(async r=>console.log(r.status,await r.text()))"
```

## 3. Public URL

```sh
curl -sS -i --max-time 25 "https://<random>.trycloudflare.com/api/health"
```

```powershell
Invoke-WebRequest -Uri "https://<random>.trycloudflare.com/api/health" -UseBasicParsing -TimeoutSec 25
```

This request leaves the machine for the tunnel edge and returns, so it proves both tunnel and origin. Exercise the real action through the public URL too, not merely health.

Streams need a non-buffering client: `curl -N -s https://<url>/api/events`. PowerShell `Invoke-WebRequest` normally waits for the whole body. Stop after a few frames and inspect `event:`/`data:` lines.

## 4. The side effect really happened

Check what the trigger produced: workspace file, session id, session log entry, tool result, persisted job/result. “The URL answered 200” is not the feature.

When the trigger starts an agent session:

- The turn ends with `turn/end` `reason.kind === 'completed'`; the displayed result is parsed model output, not a placeholder.
- `sessionQuery.readSession(id)` shows the expected authority state for the deployment (`gateway/execution` and `gateway/scoped-execution` in a gateway-managed runtime) and no unexpected `tool/call`.
- `request/header.config.provider` / `.model` proves the intended route. A fresh create or cold resume anchors a new header; a turn starting within ~100 ms or no new header after reload suggests unchecked live-instance adoption. See `session-trigger.md`.
- Persistent work passes the lifecycle checks in `async-jobs.md`: queue positions, resume across reload, interrupted job becomes retryable failure, retry keeps the id, and `/result/<id>` survives reload.
- Diagnostic/probe routes are absent from the delivered plugin.

## 5. Cleanup

- Disable or remove the plugin (`plugin_manager set_plugin` / `remove_bundle`) or stop the tunnel.
- The loopback port must refuse connections and the public URL must stop answering.
- Look for orphaned connectors: Windows `Get-Process cloudflared`; macOS/Linux `pgrep -a cloudflared`.
- The status file must be removed on unload; a stale file must not advertise a dead port or URL.
- Restore configuration/state changed for testing. Clean test jobs/results, probe artifacts, and test-created sessions (detach with `workspace.detachSession`, archive with `workspaceRegistry.archiveSession`). Do not edit workspace storage while the Runtime holds it.

## Failure table

| Symptom | Likely cause |
|---|---|
| Plugin row `failed` after install | Syntax error in `index.js`, or a genuinely missing required service. |
| `install_bundle` returns `install-source` | Gateway-managed deployment admits only configured source forms. Report the policy; do not retry other forms. |
| `EADDRINUSE` when applying the plugin | Fixed `config.port` is already bound. Choose another port or stop the owner; the plugin should reject startup cleanly rather than emit an unhandled server error. |
| `cloudflared` prints quick-tunnel `429` | Cloudflare is throttling allocation. The plugin should fail fast, kill the child, and record the reason; back off rather than retrying in a loop. |
| Status file appears with no `publicUrl` | `cloudflared` missing, network edge unreachable, startup timed out, or child died; read the recorded `error`. |
| `publicUrl` was present, then health reports `cloudflared exited unexpectedly` | Post-startup tunnel crash. The crash monitor correctly cleared the stale URL; inspect the child stderr/system network and restart or choose another provider. |
| `*.trycloudflare.com` returns 502/530 | Origin is down or wrong port. During HMR this can be a brief expected window — retry after reload first. |
| Harness page or `/api/*` answers 401/403 through the URL | The entry was mounted on the harness web surface. Move it to the plugin's own loopback port. |
| SSE closes instantly | Missing `connection: keep-alive`/`x-accel-buffering: no`, no keep-alive comment, or early response end. |
| Session created, model never answers | Permission preset waits for approval nobody can answer, or no model route exists. Check session events. |
| `authority.stamp()` throws “A verified interactive caller is required.” | It was called in a plugin HTTP handler. Use the conditional delegated-session pattern in `session-trigger.md`. |
| Gateway refuses execution authorization | Missing verified scope/inheritance (`parentSession`, `authority.inherit`, or `gatewayExecutionScope`) in a gateway-managed runtime. |
| Session assembly fails on `{{model}}` | `agents.create`/`agents.resume` omitted `agentOptions`. |
| Pinned model absent from `request/header` | A stale live instance was adopted. Implement model-key rotation, pin-checked adoption, and durable `model/selection`. |
| `agents.resume` collides after reload | Another fiber's live instance owns writes. Adopt only if it matches the pin; otherwise rotate. |
| Job/result vanishes or corrupt JSON appears after reload/crash | State was memory-only or not written atomically. Persist with temp-file + rename and apply recovery semantics. |
| URL answers locally but not from another network | Cloudflare reachability or organization proxy restrictions. |

## What you cannot check

- Page appearance or browser-only interaction without a browser/user observation. Never claim visual success from HTTP 200.
- A QR code's scan result without scanning it.
- Anything on a device or network you cannot reach.

## Report

State the deployment form (standalone or gateway-managed), plugin directory, install result, public URL and lifetime, authentication choice, interaction form, checks run (loopback, negative, public, side effect, cleanup), and what remains unverified. Never paste a token or one-time code.
