# Agent Note: Creating a plugin draft from a conversation

Status: implemented

English | [中文](2026-12-28-plugin-draft-from-chat.zh.md)

## Problem

A working process may emerge after several corrections. A blank prompt loses that context, while reusing another draft can overwrite work. Daily maintenance depends on Gateway. Operators still need access when managed services are offline.

## Decision

The [preset UI](../../../../packages/client/ui-agent-preset/README.md) contributes **Create plugin from chat** to ordinary conversations. Creation uses the source Runtime and its existing workspace flow with Creator selected. Independent chats use that Runtime’s default workspace. Project creation checks write access before requesting a private conversation. The source keeps its session, preset and unsent draft.

The click prepares input only. On send, [session references](../../../../packages/context/session-reference/README.md) resolve the original ID to a bounded, read-only snapshot of saved messages. Long histories can omit details. Conversation privacy leaves file permissions unchanged. Installation and publishing retain their separate authorization checks.

[Steward tools](../../../../plugins/dsh-steward-tools/README.md) query existing inventories on demand. Only the current process report supplies a restart notice. The standalone [rescue service](../../../../docs/user/guide/steward-rescue.md) keeps its own entry, terminal, model and history without the managed plugin manager or Steward queries.

## Alternatives considered

Forking would inherit unrelated history. Automatic installation would change shared configuration. A rescue entry accessible only through the main site would disappear during an outage.

## Consequences

The user can review or revise the request before drafting. Operators need the direct rescue address and independent credentials outside the main site. Machine, network and rescue service failures can still interrupt access.
