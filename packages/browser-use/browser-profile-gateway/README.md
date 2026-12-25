---
description: "Gateway-backed provider for ctx.browserProfiles calling authenticated /internal/runtime/browser-profiles routes."
kind: "package-reference"
---

# @deepseek-ai/dsh-browser-profile-gateway

English | [中文](README.zh.md)

## Summary

This provider implements `ctx.browserProfiles` inside a Gateway-managed Runtime by forwarding discovery, exclusive lease acquisition, handoff, and release calls to the node Gateway loopback API. External shared-session principals are rejected fail-closed both locally and at the Gateway.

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

Mount alongside `gatewayRuntime` in a managed Runtime composition:

```yaml
- name: '@deepseek-ai/dsh-browser-profile-gateway'
  config:
    timeoutMs: 30000
```

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`GatewayBrowserProfiles` injects `gatewayRuntime`, forwards the interactive principal header when present, refuses any request whose principal carries `share` claims, and validates every wire payload from `/internal/runtime/browser-profiles/*` before returning branded types.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Capability seam](../browser-profile/README.md) — `ctx.browserProfiles` service interface.
- [Model tools](../tool-browser-profile/README.md) — model-facing browser profile tools.

-----

<a id="model-experience"></a>
## Model Experience

None directly; model tools live in `@deepseek-ai/dsh-tool-browser-profile`.

#### KV Cache effect

This provider adds no prompt text or tools.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- **Gateway required** — standalone local CLI runs without `gatewayRuntime` cannot use this provider.

<a id="dev-note"></a>
## Dev Note

None.
