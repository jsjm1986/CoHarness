---
description: "Settings domain base plugin: the settings-namespace scope service and the canonical settings slot-type contract"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings

English | [中文](README.zh.md)

The settings domain's base layer, with no presentation of its own. It provides `ctx.settingsScope`, the service that binds preferences to account or Host storage; `ctx.settingsSchema`, the synchronous schema-rehydration, validation, and immutable path-editing service used by settings plugins; and the settings slot types registrants fill: `settings.trigger` / `settings.header` / `settings.close` (chrome content), `settings.action` (ordered content-header actions), `settings.section` (one page per feature), `settings.section.icon` (optional navigation icons matched by section id), and `settings.onboarding` (ordered feature-owned pages). It depends on no `ui-*` presentation package, so any feature that owns a preference can reach it; the settings SHELL — the `sidebar.settings` occupant, its navigation, and the chrome — lives in ui-settings-general, because a shell dependency on ui-sidebar would close a reference graph cycle through ui-layout and ui-theme. The shell's own contract types live beside the shell for the same reason.

The plugin injects `connection` and `remote` and owns the one `settings.describe` reader in the browser: a shared mirror holding the whole answer, refreshed on every forwarded `settings/document-updated` event and on `connection/reset`. An authenticated Gateway document starts its first read after the initial stream subscription. Standalone and legacy carriers read eagerly and refresh once at the first connection to cover commits before subscription. Schema operations are synchronous and live on the `settingsSchema` service. `ctx.settingsScope.bind(spec)` returns a per-namespace scope DERIVED from the mirror on the CALLER's context — the scope's disposer belongs to the calling fiber, binding adds no wire read, a row's activation never blocks on the settings transport, and every derived surface shows the same document revision at any moment. Cross-namespace surfaces (schema introspection, the served-namespace directory, `hasDocument`) read the same mirror through `ctx.settingsScope.describe()`, a read/fold face (`getSnapshot`/`subscribe`/`ensure`, plus `acceptView` folding a write answer in). The binder also owns `developerTools`, the shared `ui-settings`-namespace preference every developer-facing gate (trajectory view, changed-files diff) reads off one accepted value. The scope snapshot carries the resolved section, composition `base`, raw `user`, revision, writability, and host/memory mode; a field is overridden when it is present in `user`, even when its value equals `base`, and `unset` clears that override. Writes stay per-scope: `set` and `unset` address one field, while Host scopes also expose `mutate(ops, expectedRevision)` for atomic multi-field changes fenced by the draft revision; a committed write folds its answer back into the mirror with no re-read, a rejected or failed latest write triggers one mirror recovery read, and a superseded one leaves recovery to its successor. Without a `decode` in the spec, a section that is not a plain object, fails its rehydrated schema, or carries a schema envelope this client cannot rehydrate publishes no value at all, so a row renders its own absent state instead of a half-decoded one. The cold-boot read count is pinned by `apps/web/tests/startup-rpc-budget.e2e.ts`; a new direct `settings.describe` caller in client code is a regression against it.

On a public independent rescue page, the Host marks the page with `__DSH_RESCUE_MODELS__`. The binder exposes `rescueModels` and uses a memory-backed mirror so startup and reconnect skip the loopback-only settings read. The [Models plugin](../ui-settings-models/README.md) uses its regular provider editors over the rescue transport. Loopback pages and ordinary Gateway deployments retain the Host mirror.

## Summary

Use this package to expose editable Web preferences stored on the account or in the Host settings document. Features get namespace-scoped reads and writes, atomic multi-field updates, schema validation, and revision checks against concurrent changes. Features contribute settings pages, header actions, plugin tabs, and onboarding through slots rendered by the settings shell.

The registered schema service and the standalone Gateway Admin editor use the same [synchronous settings operations](src/client/schema-operations.ts). The operations depend on the schema representation alone, so the Admin editor can load them outside the Cordis plugin graph.

## Table of Contents

- [Write authority](#write-authority)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="write-authority"></a>
## Write authority

*Show coding view* controls the trajectory tab and code diffs independently of Agent mode selection. The Gateway stores `ui-settings.enabled` on your account. You can change it from a personal space or a read-only project without affecting other members. The switch waits for the account response. Standalone Hosts and older Gateways that omit this namespace in a valid response use the Host setting and its write permissions. Returning to the tab retries an unanswered Host read.

If the storage source changes during a save, the switch shows the new source’s value and reports the interrupted save. It never forwards the pending change to the other source.

Remote descriptions supply field metadata, references and draft input constraints. Transform callbacks run on the Host. A namespace value returned by the Host has already passed its transforms.

Project-scoped mirrors expose the effective project value and carry per-namespace ownership metadata. A namespace marked `projectWrite: manager` is writable for the project owner or organization administrator; all other project namespaces set `writable: false` with an owner-specific `writableReason`. Provider read-only mode uses `provider`. Account-owned locale, theme, busy-Enter, transcript width, and transcript font-size scopes use the account preference transport even while a project is active, with a Host fallback only when the account route is explicitly unsupported. A scope refuses mutations while its first view is loading or when the authority is read-only, so these states produce zero mutation RPCs. Controls resolve field availability through the [runtime settings types](../runtime/README.md), so writable account preferences do not enable Host-owned fields in a read-only project. Each accepted write publishes `saving`, folds a successful response into the shared mirror, and records `error` after recovery on a rejected or failed latest write; feature rows render those states and do not persist a blocked choice.

Account reads coalesce behind the current request. The first connection reset shares a pending account read or reuses its ready result; later resets, resets without an initial marker, window focus, and a document becoming visible force a fresh read. Forced refresh or an accepted equal-or-newer mutation answer retires the current request; the accepted answer makes `ensure()` complete from the ready view without waiting for a retired GET. Neither mutation answers nor current GETs can reduce the held revision. Disposal stops transport admission and publication; every disposal call waits for all retained GETs to settle, including aborted or superseded requests that ignore cancellation. Closing an account preference scope waits for the active write and skips all writes that have yet to start.

The account-or-host field routing includes all six `ui-theme` font fields. Each field reads and writes the same account layer while a shared project Host remains read-only; standalone Hosts retain the404/501 fallback. See the [font ownership decision](../../../.agents/notes/implemented/bug-fix/2026-11-01-account-font-preferences.md). A temporary HTML response keeps account fields on the account service until a retry succeeds.

<a id="model-experience"></a>
## Model Experience

None, as the package is a browser-side UI plugin layer that registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **Settings reads can retry.** The Host mirror reports the first `settings.describe` failure as `idle` with an error so `ensure()` can retry. Later failures keep the last successful view. The memory mirror stays `unavailable`. Unloading discards pending reads and queued refreshes. The Host privileged-method fence still requires a loopback `Host` header; a gateway that rewrites `Host`/`Origin` to the instance loopback is what makes a public page succeed. `settings.openDocument` remains a loopback-page action because it opens a file on the host desktop.
- **Atomic writes are Host-only** — account preference scopes retain their scalar transport. Host `mutate` shares the namespace queue and rejects the entire mutation on validation or revision failure; independent namespaces are separate transactions.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
