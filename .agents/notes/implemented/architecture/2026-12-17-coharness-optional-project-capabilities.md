# Agent Note: CoHarness separates verification from the Session host

Status: implemented

English | [中文](2026-12-17-coharness-optional-project-capabilities.zh.md)

## Problem

A developer needs to test selected edits on a second machine without moving the conversation or changing where later commands run. Projects share histories and may have several active operators. A saved host name, readable Session or prior approval does not establish who may transfer the current files, control a desktop or send audio.

## Decision

The Gateway can install the [verification tool](../../../../packages/experimental/tool-verify-host/README.md) in ordinary team projects. It checks one verified actor against a separate administrator-maintained inventory, active project access, node assignment and account grants. A root-owned host identity distinguishes dedicated helpers from ordinary SSH endpoints even when aliases differ. Governance recovery excludes these node-specific registrations. Session headers and ordinary SSH policy remain unchanged.

The operator confirms the destination and repository for a specific Session and registration revision. Each operation separately displays the verified commit, selected files and deletions, digests, temporary directory, command arguments and deadline. Evidence for the final file bytes is stored separately from committed reviews. A missing witness or stale selection cannot be transferred. The helper materializes a temporary checkout and requires full write confinement. It cleans up the process and checkout on exit, cancellation or loss of the connection.

A single-window provider owns the exclusive desktop registration only when configured. Managed preview requires the active operator, a selected application and a fresh desktop lease. Frames are transient. Dictation and speech synthesis use separate deployment switches and short-lived participant grants. Local transcription remains available.

Side conversations inherit project checks through the existing fork operation. Timeline reports require a separate choice. Optional startup recovery consumes a local witness before resuming a turn interrupted before its first model request. Uncertain history cannot trigger automatic execution.

## Alternatives considered

Letting a single tool switch the Session host would make other operations depend on a prior routing decision. Reusing the ordinary SSH inventory would give verification access a wider scope than the administrator selected. Persisting a preview as a chat attachment would disclose it to readers of that history.

## Consequences

The administrator maintains an isolated Linux verification account, trusted helper and clean Git baseline. The file sandbox does not prevent all reads or network traffic. Operators must review transfers and keep secrets out of the selected files. Disabling a pilot withdraws its operations without rewriting existing Session generations. Pending external actions cannot be undone by withdrawing permission.
