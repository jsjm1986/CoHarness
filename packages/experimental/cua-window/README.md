---
description: "Operate one selected application window with an optional, operator-only Web preview."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-cua-window

English | [中文](README.zh.md)

## Summary

Only an explicitly configured provider registers `cua_window`. Each call resolves a pinned application and a visible window. The optional preview delivers one PNG at a time to the authorized operator.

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

Mount this package with the computer-use registry, subprocess service, tools and system prompt. Set `enabled`, the absolute `helperPath`, the executable’s `helperSha256` and an `applications` list. Give each application an `alias`, a native `selector` and the installed helper’s 64-character authorization `identity`. A changed executable or application requires new administrator approval.

Set `preview` separately for a managed Web session. Confirm the desktop and open preview in the active session after addressing a window. Withdrawing confirmation, changing scope or expiring the selection stops delivery.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

Every call holds the desktop lease while the helper verifies application identity and window visibility. Input cleanup completes before closing the channel. The preview controller retains the last window selection in memory and checks the actor and execution scope before and after each capture. It stores no images.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

[Computer use](../../../docs/subsystems/computer-use.md) covers provider selection.

-----

<a id="model-experience"></a>
## Model Experience

### Window operations

#### What the model sees

The prompt lists approved aliases. `cua_window` lists windows and accepts `getState`, `click`, `scroll`, `typeText` and `pressKey`. Results contain window metadata, a bounded accessibility tree or an acknowledgement. Private frames never enter tool results.

#### Token effect

The tool schema and application aliases add a fixed cost per request. Tree size depends on the selected window and configured traversal bounds.

#### KV Cache effect

Changing the alias list invalidates its prompt prefix. Preview requests leave model input unchanged.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Use a trusted, preinstalled macOS or Windows helper compatible with the rc.3 protocol. Keep the executable outside writable workspaces. Operating system permissions remain necessary. Desktop streaming, program launch and foreground input fallback are unavailable.

-----

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintainer details — click to expand</summary>

None.

</details>
