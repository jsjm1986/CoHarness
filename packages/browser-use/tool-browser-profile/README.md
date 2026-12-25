---
description: "Model-facing tools (browser_profile_list, browser_profile_use, browser_profile_handoff) for managed authenticated browser sessions."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-browser-profile

English | [中文](README.zh.md)

## Summary

This plugin registers `browser_profile_list`, `browser_profile_use`, and `browser_profile_handoff` on `ctx.tools` over `ctx.browserProfiles`. Agents discover authorized personal or organization browser identities, acquire an exclusive Filtered CDP endpoint shared with the right-sidebar browser, and hand off to the user for login, 2FA, or CAPTCHA completion.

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

Each tool resolves the owning agent's root `SessionId` so main agents and subagents share one exclusive lease with the human user's right-sidebar browser. Outputs omit cookies, passwords, and proxy credentials.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Capability seam](../browser-profile/README.md) — `ctx.browserProfiles` service definition.
- [Gateway provider](../browser-profile-gateway/README.md) — Gateway loopback provider.

-----

<a id="model-experience"></a>
## Model Experience

Adds three tools (`browser_profile_list`, `browser_profile_use`, `browser_profile_handoff`) with concise parameter schemas and bounded plain-text renderings.

#### KV Cache effect

Adds three static tool declarations at session start; injects no dynamic system-prompt sections.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- **Session required** — calls outside an owning agent session are rejected.

<a id="dev-note"></a>
## Dev Note

None.
