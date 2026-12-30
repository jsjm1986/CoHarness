---
description: "Optional Web profile layer for raw Session logs and Chat node inspection."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-inspector-profile

English | [中文](README.zh.md)

## Summary

**Developer Tools** adds Session inspection to the Sidebar. Independent local Runtimes also get NodeJS Inspector in the bottom panel. The bundle is off by default.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Enable **Developer Tools** in Plugin Manager's official group. This selects `@deepseek-ai/dsh-experimental-inspector-profile` for the current Web profile.

Open **Session Log** from the Sidebar's new-tab menu or guide. [Session Inspector](../session-inspector/README.md) provides one view with selectable Raw Log and Chat Group presentations; Raw Log is selected initially.

On an independent local Runtime, **Ctrl/Cmd+Shift+.** toggles **NodeJS Inspector**. Enabling the bundle immediately starts unredacted Host fetch capture, even with the panel closed. Gateway-managed Runtimes retain Session inspection with debugging and fetch capture disabled.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

[`cordis.patch.yml`](cordis.patch.yml) selects Session Inspector on both launch paths. An inherited Gateway credential channel disables the debugging entry before startup. It configures both browser packages as one [application transport group](../../client/modules/README.md#use-this-package), keeping their startup responses separate from shared application code. Each plugin retains its graph position, behavior and lifetime. See the Inspector [README](../inspector/README.md) for debugging and capture behavior.

</details>

-----

<a id="model-experience"></a>
## Model Experience

None, as this bundle mounts developer inspection plugins without contributing model context.

#### KV Cache effect

None; the bundle adds no request content.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Web only** — the inspection views require the Web application's Session services.
- **Internal diagnostics** — Local debugging permits code execution. The Inspector also checks execution authority at startup and while running. See the [security restrictions](../inspector/README.md#security).

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
