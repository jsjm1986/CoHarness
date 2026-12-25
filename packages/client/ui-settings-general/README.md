---
description: "Settings ownerless-copy and product onboarding plugin: the General section, shell trigger/header chrome content, settings dictionaries, and the versioned welcome notice"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-settings-general

English | [中文](README.zh.md)

Settings shell, ownerless copy, and durable product-onboarding namespace. It occupies `sidebar.settings` with the trigger chrome and modal settings panel, projects the `settings.section` ledger into the navigation (rendering any matching `settings.section.icon` entry before falling back to built-in icons) and the `settings.onboarding` ledger into one mounted step at a time, and registers everything on the Settings pages that belongs to no single feature — the trigger/header/close chrome content, the local configuration-file action, the General section and its `settings.general.item` slot, and the `settings` dictionaries. Its sidebar trigger follows the shared footer row rhythm and sits in the separated account-settings group, while compact and coarse-pointer layouts retain the 44px touch target. The settings header grows with its actions and keeps them clear of the section body. Short landscape screens use the full available viewport, with independently scrolling navigation and section content. The overlay portals to `document.body` and holds `#root` inert while open; below 768px it is a full-viewport page whose section column scrolls, so a compact sidebar drawer `transform` cannot clip it. The slot types it renders into belong to ui-settings, the settings domain base; only the shell's own contract types live here, because they reference ui-sidebar's slot type and the base layer must depend on no `ui-*` package. Feature-owned rows (Permission, Language, Appearance), sections (Models), and conditional onboarding steps stay with their feature packages.

The shell ships no onboarding copy of its own — all text arrives from registrants. Nav labels may be locale-following thunks, so the nav projection resolves them through `resolveSlotLabel` and re-renders on the section ledger bump or the locale revision (an optional `ctx.get('locale')` read; no hard locale dependency). The onboarding ledger projects in ascending order and mounts exactly one step at a time. Visible steps own their dialog chrome and app-root `inert` lifecycle; a mounted step still resolving private facts renders null, so nothing paints or blocks while it decides. The active registrant receives its id, `complete()`, and an `openSection(id)` callback; completing or skipping transfers ownership to the next entry. Registrants own durable completion, capability readiness, copy, mutations, and their visible wrapper, so independently registered flows cannot stack and the shell does not become a second configuration fact source. The wide trigger row also exposes the connection recovery indicator: a failed generation offers immediate reconnect, and a successful reconnect shows a short status confirmation; closing the dialog restores focus to its trigger, including pointer activation in browsers that do not focus buttons on click.

General Settings shows the installed version when the client build supplies a nonblank version string.

*Show coding view* displays the accepted preference. Its switch stays disabled while the preference is loading or read-only.

A loopback browser loads the provider's `hasDocument` capability through `settings.describe` and renders **Open configuration file** only when the Host confirms that a provider-owned local document can be prepared. The action sends the pathless, loopback-only `settings.openDocument` request; the Host resolves the provider path again, materializes an absent document, and hands it to a native text editor (`open -t` on macOS, bypassing a browser file association; the desktop file association on Linux and Windows; Windows association after `wslpath -w` translation on WSL). Open failures keep the action available and render a localized error. Reopening the dialog or reconnecting refreshes availability after a transient read failure or Host topology change. Public pages never register the native action or issue `settings.openDocument`; an authenticated Gateway may still use the shared mirror's `settings.describe` read for settings rows.

The Host half registers `ui-onboarding` in the user-settings seam so stored documents that still carry `welcomeNoticeVersion` remain valid. No GUI step reads or writes that field; the shell itself remains policy-free.

The `shell.overlay` entry `host-release-change` asks whether to reload when the connected Host serves another release than the page booted from. It binds `ctx.modules.entries.releaseChange` in its hooks compartment and receives two callbacks: one calls `ctx.modules.entries.dismissRelease()`, the other reloads the page. The dialog draws the Host's completed transition and the page's pending one — versions when they differ, commits otherwise — while the page applies no plugin update from that release; [Client Modules](../modules/README.md#host-release-changes) owns which release counts as current.

## Summary

Use this package to give the dsh web client a Settings panel, connection-recovery control, feature-contributed navigation, and sequential first-run onboarding. Users can open it from the sidebar, retry a failed connection immediately, and access a local configuration file when the Host makes one available on a loopback browser. Feature packages supply their own settings rows, sections, and onboarding steps; this package supplies their shared presentation and does not add onboarding copy or built-in General rows.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="model-experience"></a>
## Model Experience

None, as the package is a browser-side UI plugin layer that registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- This plugin shows the installed version in General when the client build provides a nonblank version string. Feature-specific rows appear only while their plugins are mounted.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
