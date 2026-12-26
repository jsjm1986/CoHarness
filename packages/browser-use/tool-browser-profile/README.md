---
description: "Model-facing tools (browser_profile_list, browser_profile_use, browser_profile_handoff) for managed authenticated browser sessions."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-browser-profile

English | [中文](README.zh.md)

## Summary

This plugin registers `browser_profile_list`, `browser_profile_use`, and `browser_profile_handoff` on `ctx.tools` over `ctx.browserProfiles`. Agents discover authorized personal or organization browser identities, share a signed-in browser with authorized participants in the same root session, and hand off to the user for login, 2FA, or CAPTCHA completion.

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

Mount alongside `tools` and a `browserProfiles` provider:

```yaml
- name: '@deepseek-ai/dsh-tool-browser-profile'
```

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Each tool resolves the owning agent's root `SessionId` so main agents and subagents share one exclusive lease with the human user's right-sidebar browser. Tool results omit cookies, passwords, proxy credentials and authenticated connection URLs.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Capability seam](../browser-profile/README.md) — `ctx.browserProfiles` service definition.
- [Gateway provider](../browser-profile-gateway/README.md) — Gateway loopback provider.

-----

<a id="model-experience"></a>
## Model Experience

### Tool schema

#### What the model sees

The [tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-browser-profile) lists the parameters of `browser_profile_list`, `browser_profile_use` and `browser_profile_handoff`.

#### Token effect

Each request includes fixed declarations while the tools are visible.

#### KV Cache effect

Grant changes leave these static declarations unchanged.

### Tool-call history and result

#### What the model sees

`browser_profile_use` reports the selected identity, control owner or queue position. Connection tokens stay in the trusted browser service.

#### Token effect

List size scales with the visible identities. Handoff and release report one action each.

#### KV Cache effect

Calls and results append to the existing session history.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Session required** — calls outside an owning agent session are rejected.

<a id="dev-note"></a>
### Dev Note

None.
