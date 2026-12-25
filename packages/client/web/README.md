---
description: "Web boot kernel: static module table, Cordis loader, framework-free boot page, and UI-renderer handoff"
kind: "package-library"
---

# @deepseek-ai/dsh-client-web

English | [中文](README.zh.md)

The Web boot kernel waits for any Host bootstrap readiness signal and mounts the client through `new AppWebEntry(el, seams?).run()`. The Host's `window.__ModuleLoader__.create()` accepts `window.__DSH_BOOT__`, the shell's static modules, and any test transport override. It adopts parser-preloaded registrations and returns the module system and parsed manifest. The kernel prefetches required `immediately` entries, installs the module system as the Cordis Loader's `internal`, and lets `ClientEntries` activate the required roster. It hands the marked boot DOM to `ctx.uiRenderer.mount(el)` after all required fibers activate. The renderer hydrates that DOM before rendering the application. A later browser task releases optional entries through the same controller. The Host owns the graph, parser preloads, and facade.

The Web entry cancels its early bootstrap request and offers a reload if the application chunk fails to load or the shell fails before it can report an error. A later push registration error leaves the mounted application available.

The boot page uses plain DOM and local CSS, so client-bundle and plugin-activation failures remain visible. Its fallback fonts and colors match the theme tokens that arrive during loading. Fiber updates retain one spinner node and grow its CSS arc as entries first become active; hydration preserves that node and its animation phase until the application commit. React mounting, slot rendering, application assembly, and browser-title projection live in [`ui-renderer`](../ui-renderer/README.md). The modules bundle caches its own materialized exports and publishes its Loader’s module system when its ordinary graph entry activates; Cordis service waiting makes graph-row creation order independent from that activation.

`PLATFORM_MODULES` (src/platform.ts) is the single source of truth for shell-seeded shared modules. Together with `PRELOADED_CLIENT_EXTERNALS`, it defines the implicit external baseline for every dynamic bundle; `dsh.client.external` adds only exact non-baseline requests.

The optional override parameter `seams` forwards the module system's `loadBundle` and `resolveAsset` transport overrides (`BootSeams`) for environments where external `<script>` execution or document-relative asset requests cannot reach the page context; pre-injected `globalThis.__DSH_TRANSPORT__` hooks serve as defaults ahead of ordinary browser requests, while explicit `seams` win.

Sampled browser timings are reported to a Gateway endpoint relative to the document base, so both deferred requests and fallback requests follow the deployment's URL prefix. Resource entries count only when a readable `responseStatus` verifies a 2xx response; entries without one cannot be distinguished from aborted or failed requests and are excluded. Each batch holds up to 64 samples and starts a one-minute delivery window with its first sample. Full batches use a low-priority keepalive request and free space for subsequent samples. If deferred requests are unavailable, a keepalive request also sends partial batches when the window ends or the document is hidden or disposed.

Before prefetching or activating dynamic entries, the boot kernel installs compatibility implementations for missing `AbortSignal.any`, `AbortSignal.timeout`, and `AbortSignal.abort` factories. This keeps the browser client usable in Android WebViews that provide `AbortController` but not the newer static factories, while preserving native implementations when they exist.

The shell base styles apply automatic CJK/Latin spacing to ordinary content in supporting browsers. Code, terminal, diff, read, and search output retain literal source spacing and column alignment; engines without `text-autospace` support ignore the declarations. Boot failure reports wrap long paths and scroll within the viewport. The loading indicator retains a slow rotation under reduced motion and uses system colors in forced-colors mode, independently of theme loading.

`ClientEntries` owns both initial Loader entry creation and subsequent page-local graph reconciliation, retries, and rebuilt-code replacement. The Host emits bootstrap and application batches; `applyIndexInjections` executes the same structured table for an explicit page-owned carrier. CoHarness retains its runtime preload, static platform modules, authentication, and AbortSignal compatibility. Disposing the entry withdraws outstanding bundle requests and waits for initial boot and the active Runtime switch to settle.

The primary Gateway can render the release shell for an authenticated remote Runtime before contacting that computer. The frontend's `@deepseek-ai/dsh-client-web/boot` entry shows tab-local, unsent input while it loads the renderer's shared modules and reads the Runtime's authenticated index rows. During startup and after a required plugin fails, the draft stays editable and the full-workspace link opens the selected account, computer, scope and Runtime in a new tab. The browser transfers the text only when the exact saved Session and Gateway account qualify for a draft writer. When a saved Session cannot qualify, the original document keeps the text available to copy.

When the draft writer is still preparing, the browser combines incoming changes into one recheck after preparation settles. It revalidates the account, computer and Session before transferring the latest unsent text.

The deferred entry sends `x-dsh-bootstrap-preload: 1` to request application preload rows. With the registration queue installed, the page runs bootstrap scripts at high priority in order and retries a failed revision-pinned bootstrap download once at the same URL. It can execute one same-origin, revision-pinned application combo at low priority in parallel. The [module system](../modules/README.md) receives the actual script outcome, not an assumption that a download hint was reused. The complete renderer waits for required plugin activation.

A full-index response is an ordinary continuation, not a plugin failure. With an empty draft, the browser replaces the current page with the full index for the exact selected target. With a nonempty draft, the editor retains focus and stays editable in the original page, and its full-workspace link opens that same target separately. A same-principal Runtime switch can reuse the shell when both indexes declare only recognized globals and bootstrap effects and the release and module loader match. Custom scripts, markup, raw transforms, and unverified source documents require full navigation. A newer navigation cancels the earlier probe. A draft entered during the probe keeps its document, including on browser Back. If the application chunk fails to load, the thin entry cancels its early request and displays a reload message.

A shell may pass `BootSeams.reactRuntime` for a single boot. It supplies React, its JSX runtime and both React DOM entry points together. The standard Web shell uses its bundled React 19 modules.

The Web build uses the selected profile’s mark for the browser favicon, the 180 px Apple touch icon, the 192 px and 512 px install icons and a separate 512 px maskable icon. Content hashes in the PNG paths keep cached icons specific to their artwork.

## Summary

`dsh-client-web` boots the web GUI from the Host-provided graph. A framework-free page reports required entry activation. Optional plugins load after the renderer mounts, and their errors appear in the sidebar Plugins page. Settlement of their startup, including per-entry failures, sets the document's `data-dsh-optional-settled` attribute. Dynamic bundles resolve shared dependencies against `PLATFORM_MODULES`. The model never sees this package.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="model-experience"></a>
## Model Experience

None, as the boot kernel is a browser-side UI plugin layer that registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- A failed required entry keeps the framework-free boot page visible with a per-entry report.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
