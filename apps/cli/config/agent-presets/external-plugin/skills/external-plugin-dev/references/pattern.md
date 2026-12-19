# Plugin shape and entry

## Files

```
my-external-plugin/
  package.json          name, exports (".", "./locale/*.json", "./icon"), dsh.bundle.patch
  cordis.patch.yml      one insert row naming the package
  index.js              export const name; export function apply(ctx, config) — node:* builtins only
  README.md             end-user tunnel guide (quick tunnel default + named tunnel)
  locale/en.json        meta.title / meta.description
  locale/zh.json        same text, user language
  icon.svg              original icon
```

Import nothing from `@deepseek-ai/*` in a workspace bundle: a linked directory resolves bare specifiers against the workspace, not the profile. Reach capabilities through `ctx.get('<service>')`; use Node builtins through `node:*`. `cordis-plugin-development/references/host-plugin.md` owns the manifest, display metadata, icon limits, and installation checklist.

## Private entry and lifecycle ownership

Bind `127.0.0.1`; use port `0` for a quick tunnel or a fixed configured port for operator-managed ingress. Nothing is off-machine except what the tunnel deliberately publishes.

`apply` may be async, but ownership must be synchronous:

1. Compute `statusFile`, create `disposed`, `startupAbort`, `tunnelChild`, and `server` variables.
2. Register one `ctx.effect(() => async () => …)` **before the first `await`**.
3. That disposer sets `disposed`, aborts startup, then awaits `Promise.allSettled([terminateChild(tunnelChild), closeHttpServer(server)])`; child cleanup waits for exit with guarded SIGKILL/hard-cap timers, server cleanup awaits `close()` after `closeAllConnections?.()`, and the status file is removed best-effort.
4. Pass `startupAbort.signal` into tunnel startup. Aborting startup kills the child and settles immediately rather than waiting 30 seconds.
5. After every `await`, check `disposed`; await teardown of a just-created resource and return without mutating live state or registering late cleanup.

The copyable template implements this shape. Do not weaken it into “spawn first, register cleanup later” — an unload during startup otherwise orphans a public tunnel.

## HTTP semantics worth copying

Use a tiny `HttpError(status, message, headers)` and one outer catch so route code stays declarative.

| Route | Valid methods | Semantics |
|---|---|---|
| `/api/health` | `GET`, `HEAD` | `200` JSON `{ ok: true, port, publicUrl, error }`; other methods `405` with `Allow: GET, HEAD`. |
| `/api/echo` or the real action | `POST` | Require `content-type` starting `application/json` (`415` otherwise), enforce the body limit (`413`), parse JSON (`400` on malformed input), return JSON; other methods `405` with `Allow: POST`. |
| `/` | `GET`, `HEAD` | Human-facing page or plain-text description; other methods `405` with `Allow: GET, HEAD`. |
| Anything else | Any | `404` JSON `{ error: 'not found' }`. |

Additional rules:

- Check `content-length` before streaming and bound chunks too; either path can exceed the 64 KiB default.
- `HEAD` sends the same headers with an empty body.
- Add `cache-control: no-store` and `x-content-type-options: nosniff` to responses.
- The outer catch maps `HttpError` to its status and headers (including `Allow`), logs unexpected errors, and returns a generic `500` rather than internals.

## Status publication

Publish `{ port, publicUrl, error, at }` to the configured status file after binding, after tunnel success/failure, and after a post-startup tunnel crash. Write `${statusFile}.${process.pid}.tmp` then `renameSync` it into place (with the template's safe fallback/cleanup) so concurrent readers never parse half-written JSON. The unload disposer removes the file so stale port/URL state does not survive disable or uninstall.

## Tunnel lifecycle

Start `cloudflared` only after the loopback listener exists. `tunnel.md` owns resolution order, install guidance, argument details, rate-limit handling, and alternatives. Two runtime details belong to the plugin shape:

- During startup, recognize quick-tunnel `429` stderr immediately, kill the child, and record the rate-limit failure instead of waiting for the startup timeout.
- After the URL is resolved, keep an `exit` listener. If the child exits while the plugin is live, clear `publicUrl`, record `cloudflared exited unexpectedly (...)`, log a warning, and republish status.

A named tunnel (`config.publicUrl`) is different: start no child, bind the fixed loopback port, and publish the operator-managed URL.

## Making the runtime execute the plugin

Use the lowest execution level that works:

1. **Call your own implementation** or an existing service (`ctx.get('fs')`, `ctx.get('userDocs')`, `ctx.get('web')`, …).
2. **Run a tool batch** through `ctx.get('tools').execute({ calls, signal, agent })` when tool semantics are required.
3. **Start an agent session** only when the outside request is genuinely a model task.

Level 3 has deployment-specific authority, ownership, resume, and model-pinning rules; read `session-trigger.md` rather than duplicating them here. Key transport facts remain: a user message is `{ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }`; `followup` means admission, not completion; completion is `turn/end` with `reason.kind`.

## Progress and revisitable results

`ctx.on('session/event', (session, event) => …)` observes appended session events. Filter by your session id and forward only the frames the outside consumer needs. SSE/WebSocket framing belongs in `forms.md`.

For submit → wait → revisit interactions, persist jobs/results atomically and expose `/result/<id>` as in `async-jobs.md`. Do not hold the original request open or invent a fallback result.

## Lifetime

- The tunnel URL changes whenever a quick tunnel restarts; never hard-code it.
- Disable/uninstall must make both the loopback port and public URL stop answering.
- A brief 502/530 during HMR reload is expected because the loopback server is down; retry after reload before diagnosing.
- Remove test and diagnostic routes before delivery: every route is public surface.
