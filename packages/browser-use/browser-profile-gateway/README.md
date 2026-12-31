---
description: "Gateway-backed provider for ctx.browserProfiles calling authenticated /internal/runtime/browser-profiles routes."
kind: "package-reference"
---

# @deepseek-ai/dsh-browser-profile-gateway

English | [中文](README.zh.md)

## Summary

This provider implements `ctx.browserProfiles` inside a Gateway-managed Runtime by forwarding discovery, exclusive lease acquisition, page actions, handoff and release calls to the node Gateway loopback API. External shared-session principals are rejected fail-closed both locally and at the Gateway.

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
    waitIntervalMs: 3000
```

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`GatewayBrowserProfiles` injects `gatewayRuntime`, forwards the interactive principal header when present, refuses any request whose principal carries `share` claims, and validates every wire payload from `/internal/runtime/browser-profiles/*` before returning branded types.

A user or scheduled instruction can name a profile, for example “Use browser profile ‘Work’ to open the orders page.” The first browser call matches the full name in this Runtime’s authorized list, ignoring case and extra spaces. A personal or shared qualifier narrows the search. One agent-enabled match binds its ID for the turn. Opening a URL directly acquires that profile or waits in its queue. A missing, ambiguous or manual-only profile or a conflicting tool argument blocks the operation. Sidebar requests retain their selected browser and page scope. A conflicting name stops the action.

When a question offers at least two matching identities, the Host shows authorized names and availability separately. It checks literal names first. A parenthesized or dash-separated availability note can help build the picker but never confirms a choice. An immediate selection pins the profile to the current instruction. A project selection pins it to the adopted answer’s own turn. Both require a fresh check of the name, original ID, scope and agent access. Free text, cancellation, an ambiguous name or a conflicting sidebar selection cannot confirm an identity.

The logged request ID records the sidebar scope, browser and starting tab for one turn. The provider keeps the lease and follows the target returned by the Gateway. Page-only and older tab selections keep their original target. The Gateway checks each action. While a tool waits, `waitIntervalMs` sets the delay between checks of its queue ticket or lease. Each request has its own `timeoutMs`. For a name alone, the provider waits for an agent lease if the conversation has none. A sidebar selection keeps its original lease. A whole-browser task starts on the selected tab and can switch tabs explicitly. A page-only task stays on the selected tab. The Gateway checks control and rejects stale selections before operating the page. Cancellation withdraws only a ticket that the first receipt identifies as new. Check the sidebar when an older Gateway omits this information. Only the user can return control.

After handback, the current turn must read the page with `snapshot` or `switch_tab` on the same lease. Page changes and new handoff requests wait until the agent receiving the page enters its next model step. This blocks clicks planned before the read. Listing tabs with `tabs` alone does not read the page.

For the rest of the turn, each click, Enter or Space needs a separate answer through `userQuestions`. An approval covers just that call on the observed page. A refusal, missing question service or changed target prevents dispatch to the Gateway.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Capability seam](../browser-profile/README.md) — `ctx.browserProfiles` service interface.
- [Model tools](../tool-browser-profile/README.md) — model-facing browser profile tools.

-----

<a id="model-experience"></a>
## Model Experience

### Authorization results

#### What the model sees

The tools show identities available to the caller. Background project tasks require verified execution actors and current memberships. The Gateway denies `browser_profile_use` when authorization is missing. Each `browser_action` rechecks access and control. The provider receives page text, changes or a list of tab handles, window numbers, hostnames and titles. The driver and connection address stay on the Gateway.

#### Token effect

The provider adds no prompt text. Authorization determines how many identities the tools return.

#### KV Cache effect

Access checks leave the request prefix unchanged.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Gateway required** — standalone local CLI runs without `gatewayRuntime` cannot use this provider.

<a id="dev-note"></a>
### Dev Note

None.
