---
description: "Configure account permissions for collaboration between Agents in Web chats."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-thread-messaging

English | [中文](README.zh.md)

## Summary

Choose which conversations your Agent can contact. Messaging is enabled for your own chats in the same project by default. Opening a chat makes no messaging requests.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Ask the Agent in your current chat to work with a named chat. Use **Settings → Cross-chat messaging** to disable collaboration or change its scope. **Allow other projects** includes your own chats in other projects. **Allow collaborators** includes writable chats in the same shared project when both accounts opt in. Each switch is independent.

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

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Keep the browser Remote limited to reading and saving account settings.

</details>
