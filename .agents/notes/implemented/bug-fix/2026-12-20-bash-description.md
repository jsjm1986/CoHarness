# Agent Note: Accept Bash commands without a display description

Status: implemented

English | [中文](2026-12-20-bash-description.zh.md)

## Problem

Some model responses omit the Bash display label. Rejecting the command forces another turn. During replay the same arguments can identify a persistent shell whose output has no single exit status.

## Decision

Keep the model schema and field order intact. [One-shot Bash](../../../../packages/shell/tool-bash/README.md) accepts an omitted label during execution and presentation. A supplied label must be a nonblank string. The [terminal card](../../../../packages/client/ui-tool/README.md) uses an absolute result `cwd` to distinguish a completed one-shot Bash command without a label from a persistent shell.

## Alternatives considered

Making the field optional in the model schema changes the request and its cached prefix. Inferring success from a command alone can turn a shell reset or background acknowledgement into a successful exit.

## Consequences

Approval, sandbox checks and the command requirement remain in force. The original arguments and prior Session generations remain unchanged.

## Verification

Replay the [unlabelled command](../../../../snapshots/session/bash-omitted-description/snapshot.yml) alongside the [labelled command](../../../../snapshots/session/bash-tool-turn/snapshot.yml). Check invalid labels, missing permission justifications, foreground failures, background jobs and persistent output.
