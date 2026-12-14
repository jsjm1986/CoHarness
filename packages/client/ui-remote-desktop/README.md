---
description: "View and control a remote machine's desktop from a right-sidebar tab."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-remote-desktop

English | [中文](README.zh.md)

## Summary

Open a `remoteDesktop` tab in the right sidebar for a granted remote node. The tab probes the endpoint, asks for an explicit consent gesture when the covering grant set changed, then opens the RFB screen over a one-time WebSocket token. View-level grants mount the screen read-only; control-level grants forward pointer and keyboard input.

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

Compose this plugin in the Web profile; it registers the `remoteDesktop` sidebar tab kind. A caller opens a tab with `openTabIn(sessionId, 'remoteDesktop', { params: { nodeId, desktop? } })`. Each tab displays its node and optional desktop name so simultaneous connections remain distinguishable.

An unavailable endpoint stops before consent, attachment or RFB startup. The notice explains graphical-desktop and VNC prerequisites and supports an explicit status retry. A configured external VNC target remains usable when the serving node itself is headless.

The target menu displays loading, empty and failed discovery as wrapping explanatory text. A failed discovery exposes a separate **Retry** action and announces the failure to assistive technology. The main card and arrow share one menu. Pressing either again closes it.

The tab loads the endpoint status through `ctx.remoteDesktops`. When the caller's grant set is not yet consented, a card states the exact level — **View only** or **Control** — plus the recording flag when an administrator marks the grant for recording; **Confirm and connect** records the consent and attaches. When consent already covers the grants, the tab attaches directly. Denials surface the stable capability code as a localized notice with **Retry**. A live attachment keeps its body mounted across tab switches — the kind declares `keepMounted`, so a tab hop neither re-attaches nor re-challenges — and asks the panel for fullscreen once the stream is live; an operator's exit from fullscreen is not undone until the body remounts. The live toolbar carries the effective level and the recording flag, a **Fit**/**1:1** zoom switch (native pixels pan beyond the viewport), an image-quality preset menu, **Ctrl+Alt+Del** under control grants, the panel fullscreen toggle, and **Disconnect**. A closed stream offers **Reconnect**, which runs the status → attach flow again under the recorded consent. Consent, credentials and reconnection prompts scroll within their available panel height. On touch or compact viewports, VNC credential fields have a minimum height of 44 CSS pixels and use 16 CSS pixel text. An already fullscreen panel satisfies the initial request.

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

All authorization lives in the capability: the tab only performs `status → confirm → attach` over `ctx.remoteDesktops` (the remote-desktop controller's client half) and mounts the returned `ws(s)://` stream URL with the bundled `@novnc/novnc` `RFB` class. `viewOnly` mirrors the attached spec's level, but the VNC provider additionally filters client input messages inside the stream, so a forged control request still cannot inject input under a view grant. The guide entry lists only grants the caller may attach under in the current Session (`listGrants` with `attachable`), so session-scoped grants bound to other sessions never appear as targets. Grant, level, revoke, and audit administration live in the sibling `ui-remote-desktop-admin` settings section.

The toolbar retunes the live stream rather than reconnecting: zoom maps to `scaleViewport` versus `clipViewport`/`dragViewport`, the presets to Tight `qualityLevel`/`compressionLevel`, and `resizeSession` asks ExtendedDesktopSize-capable servers to follow the container while servers without it ignore the request. The fullscreen request goes through `tab.actions.setPanelMode`, the panel's own display-mode action.

The `openScreen` callback is part of the injected face so tests mount the body without an RFB engine.

</details>

<a id="further-exploration"></a>
## Further Exploration

- [Remote-desktop capability](../../remote-desktop/remote-desktop/README.md)
- [VNC provider](../../remote-desktop/remote-desktop-vnc/README.md)
- [Remote-desktop administration](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/client/ui-remote-desktop-admin) (README.zh.md in-repo)
- [Right sidebar](../../client/ui-sidebar-right/README.md)

**Runtime invariant:** No companion is published. Attach state and target lists come from `ctx.remoteDesktops` each render cycle; the plugin keeps no shadow of the capability's records.

<a id="model-experience"></a>
## Model Experience

None, as the desktop viewer and attach flow are human-operated surfaces — Agent computer use remains a separate seam — that register no model-visible content.

#### KV Cache effect

None; the plugin contributes no model request prefix.

## Known Limitations and Deferred Work

- The guide menu covers only grant-based target discovery; endpoints that exist but carry no grant for the caller never appear.
- The stream URL resolves against the page origin; deployments serving the RFB mount on another origin must extend `ClientRemoteDesktops.attach` instead of proxying at this layer.
- RFB recordings produced by the provider have no in-product playback surface.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
