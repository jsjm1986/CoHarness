---
description: "Managed browser profile capability seam (ctx.browserProfiles) for persistent authenticated identities, exclusive FIFO leases, and human-agent handoff."
kind: "package-reference"
---

# @deepseek-ai/dsh-browser-profile

English | [中文](README.zh.md)

## Summary

This package defines the `ctx.browserProfiles` capability seam, branded identifiers (`BrowserProfileId`, `BrowserLeaseId`), error vocabulary, and exclusive lease types. Providers own browser process management, persistent fingerprint storage, and CDP filtering; consumers expose model tools or UI workflows against this interface.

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

Import `BrowserProfiles`, `BrowserProfileError`, and branded IDs from `@deepseek-ai/dsh-browser-profile`. Mount a provider such as `@deepseek-ai/dsh-browser-profile-gateway` to populate `ctx.browserProfiles`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`BrowserProfiles` is an abstract Cordis `Service` registered under key `browserProfiles`. It exposes five operations (`list`, `acquire`, `handoff`, `release`, `cancelQueue`) scoped to a root `SessionId` so human users, main agents, and subagents in the same conversation share one exclusive lease while separate sessions queue strictly.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Gateway provider](../browser-profile-gateway/README.md) — loopback Gateway-backed implementation.
- [Model tools](../tool-browser-profile/README.md) — `browser_profile_list`, `browser_profile_use`, and `browser_profile_handoff`.

-----

<a id="model-experience"></a>
## Model Experience

None; this package only defines types and the abstract service interface.

#### KV Cache effect

This package adds no prompt text or tools.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- **Same-node scope** — Phase 1 profiles bind to one compute node; cross-node forwarding is deferred.

<a id="dev-note"></a>
## Dev Note

None.
