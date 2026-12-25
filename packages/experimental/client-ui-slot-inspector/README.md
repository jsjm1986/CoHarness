---
description: "Inspect live slot registrations and locate their mounted elements in the local developer panel."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-client-ui-slot-inspector

English | [中文](README.zh.md)

## Summary

Enable [Developer Tools](../inspector-profile/README.md) on an independent, trusted local Web Host. Add [the optional patch](cordis.patch.yml), open the panel with Ctrl/Cmd+Shift+Period and select **Slots**. Remove the patch to unregister the tab.

The overlay label uses the theme’s primary foreground color on the slot marker.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
  - [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The tab shows runtime registrations, factories and mounted occurrences. Choose a row to inspect its owner and highlight the matching element. The view reads the current page locally and never writes a Session event.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The inspector reads a bounded set of properties without invoking property getters. The view can contain private application data. Close it before sharing your screen.

-----

<a id="model-experience"></a>
## Model Experience

None, as this browser inspection tab registers no tools, prompt content, or Session events.

#### KV Cache effect

The plugin leaves model requests unchanged.

## Known Limitations and Deferred Work

- **Rendered elements** — React occurrence details depend on the mounted renderer. An unmounted registration can still appear in the tree but has no element to highlight. Changes within one microtask are coalesced. Closing the inspector cancels pending tree notifications.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
