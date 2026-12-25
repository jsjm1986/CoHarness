# Agent Note: Accept PowerShell commands without a display description and keep promoted output statusless

Status: implemented

English | [中文](2026-12-24-pwsh-description-and-promoted-status.zh.md)

## Problem

Some model responses omit the pwsh display label; rejecting the command forces another turn, the same failure [Bash already tolerated](2026-12-20-bash-description.md). Separately, a foreground command that outlives its timeout continues as a background job, but its result text carries no exit status — rendering it as a finished terminal process invents a successful or failed exit that never happened.

## Decision

Keep the model schema and field order intact. [One-shot pwsh](../../../../packages/shell/tool-pwsh/README.md) accepts an omitted label during execution and presentation, mirroring Bash; a supplied label must be a nonblank string. The [terminal card](../../../../packages/client/ui-tool/README.md) uses an absolute result `cwd` to distinguish a completed one-shot Bash or PowerShell command without a label from a persistent shell. Output ending in the moved-to-background marker — bare, or followed by the job hand-off guidance the Host renderers append — stays on the generic path because the command was still running when the call returned; output that merely quotes the marker and continues keeps ordinary exit-status inference.

## Alternatives considered

Making the field optional in the model schema changes the request and its cached prefix. Matching only the upstream bare-marker shape would never fire here, because the local renderers append the guidance sentence after the marker; matching the marker anywhere in the text would strip exit inference from ordinary output that happens to quote it.

## Consequences

Approval, sandbox checks and the command requirement remain in force. The upstream generation-4 replay of the omitted-description session does not load under the local v3 admission rules, which require plugin-sourced system messages; the scenario waits for an owner to record it in the current format, and the omission path is meanwhile covered by unit and integration tests.

## Verification

The pwsh suites cover omitted, blank, null and numeric labels, background presentation without a description block, and the rejection matrix; the terminal-card suite covers both markers, the guidance-bearing tail, incidental quotes, and one-shot identification for Bash and PowerShell alike.
