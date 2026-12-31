---
description: "Model-facing tools (browser_profile_list, browser_profile_use, browser_action, browser_profile_handoff) for managed authenticated browser sessions."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-browser-profile

English | [中文](README.zh.md)

## Summary

Say “Use browser profile ‘Work’ to open the orders page” to select an authorized personal or organization profile, even on a public site. Without a selection, public pages open in a temporary browser by default. The user can take over for login or verification.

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

Mount alongside `tools`, `systemPrompt` and a `browserProfiles` provider.

```yaml
- name: '@deepseek-ai/dsh-tool-browser-profile'
```

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Each tool resolves the owning agent's root `SessionId` so main agents and subagents share one exclusive lease with the human user's right-sidebar browser. Use the sidebar for secrets. Page text, including visible form values, can enter the conversation log.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Capability seam](../browser-profile/README.md) — `ctx.browserProfiles` service definition.
- [Gateway provider](../browser-profile-gateway/README.md) — Gateway loopback provider.

-----

<a id="model-experience"></a>
## Model Experience

### System prompt

#### What the model sees

The system prompt gives this guidance when the agent can call `browser_action`. It omits the three sentences about profile selection when `browser_profile_list` is unavailable.

##### Browser and desktop guidance

```markdown
Use Browser Use (内置浏览器) for websites and browser tabs. Respect the user’s browser choice even for public URLs. Start with browser_action open or snapshot the selected tab. For a named profile, omit profileId to use it directly. If unclear, check browser_profile_list and ask. Never substitute a temporary browser. Use the page text returned by browser_action. Keep browser checks in that browser. Do not fetch the same page with shell or HTTP tools. Reserve Computer Use (桌面控制) for native apps, OS controls or a specific desktop window the user asks to operate. Never inspect the desktop to find a browser profile or bypass a browser error, queue or human takeover.
```

#### Token effect

Each request with page actions includes a short section.

#### KV Cache effect

The section stays stable across tab changes while tool visibility stays the same.

### Tool schema

#### What the model sees

The [tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-browser-profile) lists the parameters of `browser_profile_list`, `browser_profile_use`, `browser_action` and `browser_profile_handoff`.

#### Token effect

Each request includes fixed declarations while the tools are visible.

#### KV Cache effect

Grant changes leave these static declarations unchanged.

### Tool-call history and result

#### What the model sees

For a selected sidebar tab, omit `profileId` and start with a snapshot. With browser access, use `new_tab` or `new_window` to preserve an open form. Find popups with `tabs`, then use `switch_tab` with the returned `tabId`. Use the new snapshot for element references. Only `close_tab` an identified tab the task no longer needs. With page-only access, stay on the selected tab and stop if it closes. When the user names a browser profile, `browser_action` can omit `profileId`. Stop and ask the user to check a missing, ambiguous or manual-only selection. If a login is needed without a named selection, list authorized profiles and acquire the chosen UUID. Wait for the original call to finish. A manual queue receipt names the selected profile. Leave it to the user. Profiles with a VNC engine require human control even when the tool may request access. Only the user can return control. The return receipt includes the current user or scheduled instruction when available. Read a fresh snapshot and continue only unfinished work. Each subsequent click, Enter or Space in this turn needs confirmation. Declining ends the turn. Release closes the tabs. Keep the lease if the user wants to inspect the page.

#### Token effect

Navigation and explicit snapshots return compact accessibility text. Interactions return changes when available.

#### KV Cache effect

Calls and results append to the existing session history.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Session required** — calls outside an owning agent session are rejected.

<a id="dev-note"></a>
### Dev Note

None.
