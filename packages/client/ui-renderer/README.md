---
description: "Browser UI renderer: React slot bindings, ctx.uiRenderer, and the assembled application root"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-renderer

English | [中文](README.zh.md)

The browser Cordis plugin that owns the React rendering layer. [`dsh-client-web`](../web/README.md) renders a framework-free boot page and loads the complete client plugin roster; after every entry activates, it calls `ctx.uiRenderer.mount(container)`. This package provides that service, installs the slot renderer, hydrates the existing boot DOM, switches to the assembled application before the next paint, and returns the React root's unmount disposer.

The client entry also owns the React implementation of slot outlets, session providers, and observable-to-uSES binding. Business plugins pass bare observable sources through typed slot `hooks`. Each renderer binds sources and registrations to its own Slot host. Root contributions reach mounted slots and Factory occurrences across memoized components. `SessionProvider` follows the current selection when no id is supplied and can bind one explicit listed Session for a multi-pane surface. The plugin activates after `slots`, `sessions`, and `connection`, projects the selected session title, and performs the sole context-level `renderSlot('root')` call. React, React DOM, Cordis, ui-slots, and ui-primitives retain one browser identity through the web shell's static module table; this package arrives as a dynamic client bundle.

An explicit Session binding updates when its retained generation or provider roster changes, even while current selection stays fixed. A late binding replaces the empty branch without requiring focus; retirement withdraws the body. Unchanged bundles keep their identity, so another pane's lifecycle does not replace the current bundle.

An authenticated account change immediately unmounts all owned application roots before the Connection reloads the document. Failed component cleanup still clears private DOM content; it cannot leave another account’s view displayed while teardown continues.

Root slots share media query subscriptions by query string. The renderer releases a browser listener after the last subscriber leaves. List entries and factory instances expose `data-slot-item` and `data-slot-factory` for inspection, with `data-slot-factory-children` marking the selected local children.

The optional `useDocumentPortal` and `useDocumentViewport` hooks share the Web document. Portals retain their nearest plugin marker, even across rerenders. Viewport subscribers receive width and height in CSS pixels.

## Summary

`dsh-client-ui-renderer` mounts the assembled dsh web client GUI: after the complete client plugin roster settles, the boot kernel calls `ctx.uiRenderer.mount(container)`, which hydrates the framework-free boot page and switches to the full React application before the next paint. Business plugins stay plain React components that receive session and workspace data through typed props and never wire subscriptions themselves — the renderer binds the runtime's bare observable sources into selector hooks at the slot outlets. The web shell and the boot kernel are its only direct consumers, so a composition needs it exactly when it wants a React-rendered GUI.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="model-experience"></a>
## Model Experience

None, as the package is a browser-side render assembly that registers nothing model-facing.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **The first application frame waits for every client entry** — the boot kernel hands over the mount point only after the loader roster settles. Per-region readiness remains deferred.
- **Slot rendering has no Suspense integration or per-entry lazy loading** — the complete plugin roster settles before the renderer mounts the root.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
