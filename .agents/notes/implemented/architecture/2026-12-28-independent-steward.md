# Agent Note: A single independent maintenance Runtime per computer

Status: implemented

English | [中文](2026-12-28-independent-steward.zh.md)

## Problem

A surviving Host process cannot provide a conversation when its entry page, login, routing or model access depends on a failed Gateway. A separate emergency conversation loses the context of earlier maintenance work.

## Decision

The computer’s service manager runs the [independent Web profile](../../../../apps/cli/config/examples/steward-rescue/cordis.patch.yml) continuously. Its HTTPS entry, credentials, history, model connection and terminal work independently. [Gateway registration](../../../../gateway/src/index.ts) preserves the reserved project for online discovery and authorization. Ordinary Runtime selection, startup and adoption exclude it.

The [collaboration plugin](../../../../packages/client/ui-collaboration/src/index.ts) declares its Web server and Connection dependencies and awaits local sign-in setup during activation. The [Web launcher](../../../../packages/bundle/web-app/src/index.ts) waits for Loader entries to settle. A separate child plugin could still be reading the key when the launcher announces the URL, leaving the first login request to the static file handler.

The [local login](../../../../packages/client/ui-collaboration/src/rescue-login.ts) exchanges a per-computer key for an existing Connection cookie without sending the native launch URL to the browser. The [static directory](../../../../gateway/src/steward-rescue-portal.ts) exposes primary addresses and checks reachability without credentials. A saved offline copy includes alternate routes to the same computer. A separate main-site proxy can offer a recovery link without taking over open conversations.

An operator can request an [online report](../../../../gateway/src/steward-diagnostics.ts) through a separate authenticated browser window. The Gateway checks the computer grant before and after the read and audits it. Both windows check the origin and sender. The reply appends a short summary to the originating conversation draft. Only submitted text enters the conversation.

A computer can trust its Gateway’s public key for [online approvals](../../../../gateway/src/steward-credentials.ts). The browser relays the signed decision to the [local service](../../../../packages/client/ui-collaboration/src/rescue-admin.ts). A per-service challenge allows one operation before replacement, so a restart or concurrent use invalidates pending requests. The Gateway audits its decision and the service reports the result locally. No central key database or inbound Gateway connection is required. Withdrawing online access blocks further approvals. Regenerate a disclosed key separately.

## Alternatives considered

Launching a replacement after a failed health check would require a surviving launcher and a history handoff. Copying an administrator credential into the independent service would let a local login bypass online revocation.

## Consequences

Operators need the [direct address and rescue credential](../../../../docs/user/guide/steward-rescue.md) available outside the main site. Revoke local credentials and online access separately. Older managed histories remain in their original store. Gateway approvals never transfer to a local tool. A computer or independent provider outage still needs separate recovery.
