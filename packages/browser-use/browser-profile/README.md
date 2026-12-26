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

### Root session leases

#### What the model sees

Tools use `ctx.browserProfiles` to report available identities, control ownership and queue position. Other root sessions wait for a lease.

#### Token effect

The service adds no prompt text. The number of visible identities affects the length of tool results.

#### KV Cache effect

Lease changes affect subsequent tool results only.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Same-node scope** — Each profile stays on its owning compute node. The entry Gateway routes the stream to that node.

<a id="dev-note"></a>
### Dev Note

None.
