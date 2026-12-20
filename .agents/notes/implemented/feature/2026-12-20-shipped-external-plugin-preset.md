# Agent Note: The shipped external-plugin agent preset

Status: implemented

English | [中文](2026-12-20-shipped-external-plugin-preset.zh.md)

## Problem

A Harness plugin can already listen on `127.0.0.1` and let outside visitors or systems trigger runtime capability through a temporary or operator-managed tunnel. Building one correctly is disproportionately hard: a quick tunnel is a child process whose startup can be aborted and whose stderr must be drained, a fixed port must not race HMR remounts into `EADDRINUSE`, visitor authentication never authorises model or tool execution, gateway-managed Runtimes reject unstamped root sessions, live Agent instances are sticky to their first `request/header`, slow jobs must survive reloads without inventing substitute answers, and the idle-release controller can reclaim the Runtime under an always-on entry. Each of these failure modes is invisible in a happy-path demo.

## Decision

`apps/cli/config/agent-presets/external-plugin/` ships the external-plugin preset (`对外服务开发模式`, `order: 5`) beside `standard`, `ptc`, `minimal`, and `cordis`. It reuses the creator preset's composition and splits plugin authoring from external-plugin operation: `editing-cordis-compositions` and `cordis-plugin-development` keep their existing ownership, while the new `external-plugin-dev` skill is a progressive router into seven on-demand references (`pattern`, `tunnel`, `auth`, `forms`, `session-trigger`, `async-jobs`, `verify`) plus a zero-dependency `templates/external-plugin/` skeleton. Every rendered skill body stays below the 8192-code-point pruner threshold even on deep install paths, and `apps/cli/tests/creator-skills.spec.ts` renders all five skills against real and deep roots, validates every referenced path, the template manifest, patch, locales, icon, and `readPluginMeta` metadata.

The preset documents the decisions that cannot be inferred from one working example:

- **Deployment form is detected, not assumed.** `ctx.get('executionAuthority')` decides between a standalone root session and the gateway delegated-child path (`meta.parentSession`, `authority.inherit` in `setup`, per-send `capture` + `gatewayExecutionScope`), so the same generated plugin works on standalone DSH and CoHarness.
- **Tunnel mode is a user choice with a safe default.** Users without a domain or operator ingress use the `cloudflared` quick tunnel; the plugin detects an installed binary across `DSH_CLOUDFLARED`, `HGW_CLOUDFLARED`, the gateway state directory, `PATH`, and platform locations, never downloads one, fast-fails on Cloudflare `429`, and clears a stale `publicUrl` when the child dies after startup.
- **Lifecycle ownership is synchronous.** The template registers one `ctx.effect` before the first `await`, aborts startup on unload, awaits quiescent teardown of the HTTP server and tunnel child, removes the status file, and binds fixed ports with an `error` listener so remounts reject cleanly instead of crashing.
- **Model turns use the lowest sufficient execution level** and the three-layer pin (session-id/modelKey rotation, pin-checked live-instance adoption, durable `model/selection`) because a live instance derives later route seed config from its first logged `request/header`.
- **Slow work is a persistent FIFO job** with atomic state, submit/poll/retry URLs, interrupted-work recovery, and no locally invented fallback conclusion; `runtime/idle-release-check` vetoes idle release only while an always-on entry genuinely needs it.

The gateway peer-backup recovery profile trusts the preset composition through `presetFiles` in `gateway/src/peer-backup-execution.ts`, and the preset's Windows PowerShell row joins the platform shell gating matrix in `apps/cli/tests/windows-shell.spec.ts`.

A shipped preset is not complete with its composition alone, because Web display copy for built-in ids is product-owned rather than read from `preset.yml`. `packages/preset/agent-preset-registry/src/display.ts` maps `external-plugin` to `presetExternalPluginName`/`presetExternalPluginDescription` in `BUILT_IN_KEYS`; `packages/client/ui-agent-preset/src/client/locales.ts` carries the English and Chinese picker copy and the picker-preference enumeration; `guide-locales.ts` and `PresetGuideDialog.tsx` carry its curated bilingual mode guide, the same surface every other shipped preset has. The keyless goldens in `apps/web/tests/snapshots/agent-preset-selection/` and `agent-preset-authoring/` are refreshed through `DSH_SNAPSHOT=refresh`, since the picker menu and the management section enumerate the roster.

## Alternatives considered

**Extend the `cordis` preset.** The external-plugin surface is narrower than preset/plugin authoring: asking one mode to cover both would bury the tunnel, authority, and job rules inside a skill whose reader often does not need them, and would push every creator session over the pruner threshold.

**Ship only a template plugin.** A copyable `index.js` cannot explain when standalone authority applies, why `authority.stamp` throws in a plugin HTTP handler, or how a live instance survives the plugin fiber that created it; the prose references are what keep the template from being silently weakened.

**Install the preset per user.** A user root under `$DSH_HOME/.agent-presets` reaches only the account that installed it and duplicates the shipped copy; making it a shipped preset makes the roster, peer-backup recovery, and every new account consistent.

## Consequences

New sessions on any account can select `对外服务开发模式` without installing anything. The roster dynamically re-reads the shipped root, so existing Runtimes pick it up on their next preset list refresh; sessions already running keep their original composition. Editing the preset means editing the shipped copy in the repository rather than a user directory, and the peer-backup recovery audit treats its composition as trusted deployment input. The copied template README is intentionally Chinese end-user payload and is recorded as a narrow translation-pairing exception rather than gaining a bilingual counterpart.
