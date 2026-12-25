---
description: "Browser-use capability packages for selecting and registering one browser backend."
kind: "package-group"
---

# packages/browser-use

English | [中文](README.zh.md)

## Summary

Browser-use providers let models inspect and operate web pages. This group owns exclusive provider registration. Experimental providers supply browser tools and manage each Session's browser resources.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

-----

<a id="packages"></a>
## Packages

Choose one provider and mount the shared registration service.

| Package | Role | ctx key |
|---|---|---|
| [`browser-use`](browser-use/README.md) | Exclusive named provider registration | `ctx.browserUse` |
| [`browser-profile`](browser-profile/README.md) | Managed browser profile capability seam (shared logins, exclusive leases, handoff) | `ctx.browserProfiles` |
| [`browser-profile-gateway`](browser-profile-gateway/README.md) | Gateway loopback provider for `ctx.browserProfiles` | `ctx.browserProfiles` |
| [`tool-browser-profile`](tool-browser-profile/README.md) | Model-facing `browser_profile_*` tools over `ctx.browserProfiles` | — |

<a id="related-documentation"></a>
## Related documentation

- [Browser use](../../docs/subsystems/browser-use.md) — capability ownership and provider choices.
- [Experimental packages](../experimental/README.md) — Playwright MCP, Chrome DevTools MCP, and Stagehand providers.

<a id="dev-note"></a>
## Dev Note

None.
