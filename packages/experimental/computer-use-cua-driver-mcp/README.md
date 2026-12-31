---
description: "Configure experimental local computer use with an installed Cua Driver MCP executable and exclusive provider registration."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp

English | [中文](README.zh.md)

## Summary

Let the model operate the local desktop through an already installed Cua Driver. Mount this package with the computer-use service to expose the driver's own tool descriptions, arguments, and results through MCP. Installation and desktop permissions remain with Cua Driver, and no driver activates by default. The provider reserves computer use until its connection and tools finish closing; callers coordinate concurrent Sessions themselves.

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

Choose this provider when Cua Driver is already installed and configured on the same machine as DSH. The [upstream installation and permissions guide](https://github.com/trycua/cua/blob/cua-driver-rs-v0.28.0/libs/cua-driver/README.md) owns platform setup.

### Minimal configuration

Add these rows to a composition that already provides tools and system-prompt services. Screenshots also require an attachment store and a model route declaring image input.

```yaml
- name: '@deepseek-ai/dsh-computer-use'
- name: '@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp'
  config:
    command: cua-driver
    args: [mcp]
```

| Field | Default | Meaning |
|---|---|---|
| `desktopMode` | `auto` | Detect a local desktop before launch; `disabled` starts no driver, `enabled` selects an explicitly prepared desktop or remote command wrapper |
| `command` | `cua-driver` | Installed executable path or PATH command |
| `args` | `[mcp]` | Arguments passed directly without a shell |
| `toolCallTimeoutMs` | MCP client default | Per-call timeout override in milliseconds |
| `reconnect` | MCP client policy | Optional reconnection overrides |
| `preview` | `false` | Offer the operator the window screenshots that the Agent observes; requires a managed desktop policy |
| `previewMaxEdgePx` | `1280` | Maximum width and height of a preview picture in pixels |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-experimental-computer-use-cua-driver-mcp) lists accepted fields. The [MCP client](../../mcp/mcp-client/README.md) owns timeout and reconnection defaults.

With `desktopMode: auto`, no detected graphical session produces an explicit unavailable status and optional system-prompt guidance without launching the executable. File, terminal and separately configured headless-browser tools remain independent. Desktop discovery does not establish OS permission or user authorization. For a command wrapper that connects a prepared remote desktop from a headless host, set `desktopMode: enabled` explicitly; `disabled` keeps the provider unavailable.

### Activation and ownership

The provider registers as `cua-driver-mcp` before connecting. A second computer-use provider fails activation, including another instance of this package. Failed initialization or initial tool discovery rejects this entry and releases its registration after confirmed cleanup. Later disconnects retain the registration while the MCP client reconnects or exhausts its attempt budget. If unload reports incomplete cleanup, confirm that the driver and its descendants have exited before restarting the Host.

On a Gateway-managed Mac, a default socket path of 104 UTF-8 bytes or more selects a shorter `HOME` for the driver child with the default `mcp` arguments. Discovery, serving and reconnection reuse one owner-only directory per Runtime. The Host and other Runtimes retain their own homes.

The model sees tools under the fixed `mcp__cua-driver-mcp__` namespace. Tool names, descriptions, input schemas, canonical results, and image admission follow the existing [MCP bridge](../../mcp/mcp-client/README.md). There is no additional DSH action catalog or provider-selection tool.

The fixed desktop namespace passes through the [computer-use execution policy](../../computer-use/computer-use/README.md) before MCP transport dispatch. Denied calls never reach the child; policy cancellation cancels an admitted request. Other MCP server namespaces retain their own policies.

With `preview` enabled and a managed desktop policy present, the provider validates the window observations that `get_window_state` results already carry and republishes the latest frame of each root conversation through the preview controller. When the Agent writes a capture to a file through `screenshot_out_file` the driver returns no inline image, so the frame is read back within `previewMaxFileBytes` from the driver-reported path of that same snapshot; no new capture ever takes place. A capture file changed or removed after the driver returned it degrades to no frame instead of republishing a picture the Agent never saw. Serving a frame never captures the screen again, never enters the desktop queue, and stops when the conversation releases the desktop. Frames are re-encoded to WebP within `previewMaxEdgePx` before crossing to the browser. Results from full-display captures and unverified operators are not republished; a window without reported names simply carries no application metadata.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

[`src/index.ts`](src/index.ts) groups the computer-use reservation and owned MCP child into one ordered effect. The reservation disposer runs after the MCP client reports confirmed closure with no cleanup error, including during failed activation. The MCP client owns credential scrubbing, subprocess termination, tool synchronization, cancellation, and durable image projection.

### Verify an installed driver

From the repository root, opt into the live compatibility test with the absolute path of a Cua Driver executable. It discovers tools, calls `check_permissions` with `prompt: false`, and verifies teardown. On macOS, `--direct` runs the runtime in the MCP process using the launching host's permissions; omit `DSH_COMPUTER_USE_MCP_ARGS` to use the default `["mcp"]` arguments.

```sh
DSH_COMPUTER_USE_MCP_EXECUTABLE=/absolute/path/to/cua-driver \
DSH_COMPUTER_USE_MCP_ARGS='["mcp","--direct"]' \
pnpm run test:e2e packages/experimental/computer-use-cua-driver-mcp/tests/installed-driver.e2e.ts
```

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Computer-use service](../../computer-use/computer-use/README.md) — exclusive named registration.
- [MCP client](../../mcp/mcp-client/README.md) — protocol discovery, execution, and image behavior.
- [Cua Driver](https://github.com/trycua/cua/blob/cua-driver-rs-v0.28.0/libs/cua-driver/README.md) — upstream executable and platform setup.

-----

<a id="model-experience"></a>
## Model Experience

### Cua Driver tools and screenshots

#### What the model sees

The installed driver's advertised tool descriptions and input schemas appear under `mcp__cua-driver-mcp__<tool>` names. Successful calls retain ordered text and admitted screenshots; unsupported image routes receive the MCP bridge's diagnostic text. Tool calls and projected results enter the Session log through the normal execution pipeline.

#### Token effect

Registered schemas enter model requests, and tool arguments, text results, and admitted images add context until compaction. Canonical inline image bytes stay outside Session events; durable attachment references identify model-visible images.

#### KV Cache effect

Unchanged tool discovery preserves the tool-definition prefix. Catalog changes can invalidate reuse from the first changed schema onward; appended tool results preserve the preceding request prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

This provider relies on the installed driver and the MCP bridge's supported capabilities.

- Desktop access requires upstream installation and platform permissions; plugin activation alone does not prove that every desktop action is permitted.
- Sessions share one desktop. Run one computer-use workflow at a time or coordinate them externally; the registration does not serialize Session actions.
- Driver upgrades can change the discovered catalog. The provider has no runtime driver switching, dedicated desktop permission UI, or DSH action abstraction.
- Startup deadlines and rich-result restrictions follow the [MCP client's limitations](../../mcp/mcp-client/README.md#known-limitations-and-deferred-work).

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
