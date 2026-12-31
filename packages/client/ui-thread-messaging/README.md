---
description: "Configure account permissions for collaboration between Agents in Web chats."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-thread-messaging

English | [中文](README.zh.md)

## Summary

Choose which conversations your Agent can contact. Messaging is enabled for your own chats in the same workspace by default. Opening a chat makes no messaging requests.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Open **Settings → Cross-chat messaging → User guide** for the [illustrated walkthrough](../../../docs/user/guide/cross-chat.md). The Web client serves it in a separate tab in the selected language.

Ask your Agent to work with a named chat. In **Settings → Cross-chat messaging**, choose independently whether to include your chats in other workspaces within a space, your chats in other spaces on this computer and other members’ shared chats in this project. Both spaces must allow cross-space messaging. To contact another member, you and the chat creator must both opt in. If you only know what the chat handles, describe it. Review the proposed message and choose a chat. Names used for recommendations may be visible to others in your current chat.

Other people’s personal spaces stay private. You must be able to post in both chats. The Read only agent preset allows messaging. Each agent keeps its own permissions. Project viewers can read shared chats but cannot post. Everyone who can view a shared chat can see messages sent to it.

Choose **Account defaults** for defaults or **This space** for your own overrides. Each field can return to its default independently. **Project limits** apply to every member and only project managers can change them. Choose 1–64 automatic rounds. Leave **Ask for approval at the limit** on to allow a human to approve unlimited rounds for this task, or turn it off to stop at the limit. Both ends must permit an extension. The lower round count wins.

Both main chats show **Read-only** for a consultation and **Collaborating** for an execution task. The header gives this status precedence over the computer and preset. The temporary branch has no separate sidebar row. The single-line header badge shows the current state and, for multiple exchanges, the count. Hover over the badge, click it or focus it with the keyboard to see each partner’s full title and round. Hovering over the sidebar row shows the same details. When folded, the collaboration badge reports activity, pending approval or a request for input to the header. On phones the details appear only above the composer. The indicator clears when the exchange ends. It does not change link sharing or messaging permissions.

<a id="understand-the-implementation"></a>
## Understand the implementation

The Web bundle registers a `settings.section`. It reads preferences when the section opens and sends only the changed field and its new value through `threadMessages.request`. The [Host plugin](../../session/thread-messaging/README.md) handles discovery and delivery for the calling Agent.

<a id="model-experience"></a>
## Model Experience

None, as the Host messaging plugin owns the input delivered to the receiving agent.

#### KV Cache effect

The browser contributes no request tokens and makes no changes to reusable prefixes.

## Known Limitations and Deferred Work

- **Unconfirmed saves** — Reload the current values before making another change. Disabling collaboration leaves already accepted messages in the inbox.

- **Visibility** — For a partner outside the current list, the browser requests the title by its Runtime and Session IDs at each exchange step. If access or the title is unavailable, the details show a generic description of the exchange. This lookup never opens the chat or starts its Runtime.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The browser Remote reads and saves settings and resolves a single authorized peer title. Only the Agent can search or send.

</details>
