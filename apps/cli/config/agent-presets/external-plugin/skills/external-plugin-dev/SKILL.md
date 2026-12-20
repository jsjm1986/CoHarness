---
name: external-plugin-dev
description: Use when building a plugin that runs in this harness runtime and exposes an interactive surface through a temporary or operator-managed tunnel, including tunnel selection, visitor authentication, interaction form, runtime execution, persistent jobs, and end-to-end verification.
---

# External-facing plugins

An **external plugin** is an ordinary Harness plugin serving HTTP on `127.0.0.1`. A tunnel publishes only that server; outside callers use its public URL to trigger capability inside this runtime.

## Execution-level and reference router

Choose the lowest sufficient execution level:

| Need | Execution level | Read |
|---|---|---|
| Direct plugin code or an existing host service | 1 | `references/pattern.md`, `references/tunnel.md`, `references/auth.md`, `references/forms.md`, `references/verify.md` |
| A batch of model-facing tools through `tools.execute` | 2 | The same files, plus the execution-level note at the top of `references/session-trigger.md` |
| A model/agent turn | 3 | **Must read** `references/session-trigger.md` |
| Slow work or a result visitors revisit | Any | **Must read** `references/async-jobs.md` |

Read only applicable rows. `references/pattern.md` is the copyable lifecycle; other references add detail.

## Ask once before writing code

Use `ask_user_question` once for the user-owned choices:

- **Visitor and interaction form** — browser page, JSON API/webhook, SSE/stream, MCP endpoint, or requested alternative (`references/forms.md`).
- **Authentication** — anonymous link, one-time code, bearer token, or user-approved alternative (`references/auth.md`).
- **Tunnel** — quick tunnel, operator-managed named tunnel, or user-named provider. If the user lacks a domain/operator tunnel, recommend the temporary `cloudflared` quick tunnel by default: no account, domain, or token (`references/tunnel.md`).
- **Lifetime** — current Runtime process, until disabled, or always-on; always-on has the idle-release tradeoff in `references/async-jobs.md`.

Do not ask what inspection can answer.

## Standalone DSH and gateway-managed deployments

The same plugin shape works on standalone DSH Web and gateway-managed deployments such as CoHarness:

- **Never expose the harness web surface.** It is principal-gated in gateway deployments and exposes the operator workbench in standalone DSH. Bind the plugin's private `127.0.0.1` port; target the tunnel only there.
- **Execution authority is conditional.** Standalone DSH normally lacks `executionAuthority`; gateway runtimes have it. `references/session-trigger.md` detects `ctx.get('executionAuthority')` instead of hard-coding either deployment.
- **Install-source policy is gateway-only.** `HGW_PLUGIN_INSTALL_SOURCES` exists only there. If `plugin_manager install_bundle` fails with `install-source`, report that the gateway admits only configured source forms; do not retry other forms or hand-edit profile files. Changing it is launch-time policy, can restart Runtimes, and is irrelevant on standalone DSH.
- **Tunnel discovery is shared.** Standalone uses `DSH_CLOUDFLARED`, `PATH`, well-known locations, or `config.cloudflaredPath`; gateways may add `HGW_CLOUDFLARED` or the gateway state copy. Order: `references/tunnel.md`.

## Non-negotiables

- **Detect the tunnel binary; never download one in a plugin.** Report the platform-specific install option when it is missing.
- **Cleanup is part of the feature.** Unload closes the HTTP server, terminates the tunnel child, and removes the status file. Startup must be abort-safe so unload cannot orphan a child.
- **Visitor authentication is not execution authority.** Valid outside callers may trigger the plugin, but model/agent turns still need the deployment path in `references/session-trigger.md`.
- **Outside input is untrusted.** Validate and bound every field; label external text in prompts; never let it choose tools, presets, paths, or sessions.
- **Every route is public surface.** Remove diagnostic and probe routes before delivery.

## Copy and install

Use file-read for `templates/external-plugin/` and file-write every file into the workspace, then file-read the copies. This works in source checkouts and Desktop `app.asar` deployments, which shell copy commands cannot reliably read. Before installing, rename the package, row id, localized text, icon, and copied `README.md`; the delivered README documents the selected tunnel setup, temporary-URL lifetime, and named-tunnel switch.

Install with `plugin_manager install_bundle` and the absolute package directory. Never write the profile's `package.json` or `cordis.patch.yml` directly. Before installation succeeds, verification proves only standalone tunnel/server mechanics, not runtime operation.

## Hot reload summary

`cordis-plugin-development/SKILL.md` owns HMR; do not restart the Runtime for normal edits. External-plugin specifics:

1. Toggle the row with `plugin_manager set_plugin` off→on to reload an edited linked bundle.
2. `plugin_manager` actions and edits to watched profile patch/manifest files trigger recomposition; the bundle's own `cordis.patch.yml` is not watched.
3. Expect a brief 502/530 window on the public URL while the loopback server is down during reload; retry after reload before diagnosing failure.
4. If reload fails, fix the file or dependency and recompose; restart only for launch-policy changes or loader-reported irreplaceable host modules.

## Build order

1. Ask the four design questions once.
2. Copy and adapt the template, using the router to select only needed references.
3. Verify loopback semantics first, then the public URL and the real side effect as in `references/verify.md`.
4. Install with `plugin_manager install_bundle`, exercise the deployed plugin, report active URL, tunnel mode, and lifetime (quick-tunnel URLs rotate on restart), then clean up test state.

## Reference index

| Task | File |
|---|---|
| Plugin shape, HTTP semantics, lifecycle, status file | `references/pattern.md` |
| Execution authority, delegated sessions, resume, model pinning, waiting for turns | `references/session-trigger.md` |
| Persistent jobs, polling result pages, retry, recovery, always-on entries | `references/async-jobs.md` |
| Finding `cloudflared`, install matrix, rate limits, startup/crash cleanup | `references/tunnel.md` |
| Outside authentication and rate limiting | `references/auth.md` |
| JSON APIs, pages/files, SSE/WebSocket, MCP, QR delivery | `references/forms.md` |
| Loopback/public checks, negative checks, diagnosis, cleanup | `references/verify.md` |
| Copyable zero-dependency bundle skeleton | `templates/external-plugin/` |
