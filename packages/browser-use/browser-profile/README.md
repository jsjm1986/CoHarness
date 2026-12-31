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

`BrowserProfiles` is an abstract Cordis `Service` registered under key `browserProfiles`. It exposes six operations (`list`, `acquire`, `act`, `handoff`, `release`, `cancelQueue`) scoped to a Runtime and root `SessionId` so human users, main agents, and subagents in the same conversation share one exclusive lease while separate sessions queue strictly.

The Runtime and root session identify the temporary browser. `temporary` selects it explicitly. An omitted `default` target follows the sidebar selection for the current turn. Without a selection it fails if this session holds or queues for a saved identity. A single lease covers every window and tab of that browser. Tab handles identify pages within that browser run. They expire on close or release.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Gateway provider](../browser-profile-gateway/README.md) — loopback Gateway-backed implementation.
- [Model tools](../tool-browser-profile/README.md) — `browser_profile_list`, `browser_profile_use`, `browser_action`, and `browser_profile_handoff`.

-----

<a id="model-experience"></a>
## Model Experience

### Root session leases

#### What the model sees

Agent requests to `ctx.browserProfiles.acquire` wait in FIFO order until promotion. A manual wait returns the selected profile ID and position. Its first request sets the control mode. A later request reuses the same position. When the user returns the same lease, an `act` call paused by takeover returns `{ kind: "returned" }`. The action did not run. A `{ kind: "stopped" }` result ends the turn without sending the unapproved input. Page content always arrives as a string. A release or expired grant ends the wait.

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
