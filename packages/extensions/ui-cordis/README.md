---
description: "Cordis dynamic-plugin definition card: the keyed cordis_define tool row with its run/stop switch"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-cordis

English | [中文](README.zh.md)

The deferred remote entry reads the approval inventory at the first verified connection reset. A plugin mounted after connection reads it immediately.

## Summary

Historical generated-Plugin cards and a frame-wide panel for existing process-local definitions. Users operate definitions supplied by programmatic consumers through the Host runner's authorized endpoints. Creator installs persistent Plugins through Plugin Manager; the model toolset provides only inspection.

## Table of Contents

- [Presentation and ownership](#presentation-and-ownership)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="presentation-and-ownership"></a>
## Presentation and ownership

Historical `cordis_define`, `cordis_run`, `cordis_stop`, and `cordis_undefine` records retain their source and outcomes. Rendering these records does not register tools, restore definitions, or execute code. Definition cards read the frozen call/result data; a recorded successful removal overrides transient running state. Only a card for the current run ID can display its interactive view.

The source tabs follow arrow-key, Home, and End navigation, with only the selected tab in the Tab order. Unavailable Host or Client source remains disabled; switching tabs only changes the displayed historical code.

The panel reads the Host inventory and pending requests. It groups rows by their owning Session and derives actions from the runner, rather than copying run state into component state. Authorization and definition ownership remain Host responsibilities; displaying a row does not grant permission to execute it. Changes during an inventory read invalidate its answer and schedule one follow-up read. Resetting the connection discards both.

Opening the panel captures its Runtime until it closes. Navigating to another conversation or completing an older approval cannot redirect its actions or dismiss a different Runtime’s panel. Failed inventory reads retain existing rows and expose a retry for the same Runtime. Single mode omits the computer label.

Host activation and page-local loading are separate facts. A page may offer loading an existing Client half while the Host is already running it; global stop affects every page. The panel displays this page's render failures independently from Host activation results. A failed component can therefore appear beside a successful activation receipt. When attaching a pending Client during an upgrade, the panel sends `update` until the new version becomes current.

The `/client` entry exports the plugin body and its injected face, run-state, port, and event types. [The Client runner](../cordis-client-runner/README.md) owns browser loading and cleanup; [the Host runner](../cordis-host-runner/README.md) owns definitions and execution.


<a id="model-experience"></a>
## Model Experience

Indirectly, through runner-owned outcome and diagnostic messages. This package adds no tools or prompt sections.

#### KV Cache effect

None directly; runner-originated messages append to Session history.

## Known Limitations and Deferred Work

- A historical card whose call arguments leave the loaded event window loses its labels and source until that history is loaded. A removal result outside the window also cannot determine the card's terminal state.
- Client load and render errors belong to the observing page; another page can remain healthy.
- Process restart discards dynamic definitions. Historical cards remain readable but cannot restore them.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
