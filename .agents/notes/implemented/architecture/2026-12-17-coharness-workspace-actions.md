# Agent Note: CoHarness checks workspace actions against their current owner

Status: implemented

English | [中文](2026-12-17-coharness-workspace-actions.zh.md)

## Problem

The active Session can change while a file request is pending. A project may share a Host with other accounts. A terminal can keep running after its panel closes. A signed-in GitLab account can change between a review and its submission. Reusing the visible selection or a previous approval would direct an action to the wrong owner.

## Decision

The Workbench carries the Session, runtime and working directory of its pane. Adding a file to a draft checks the current file version through the authorized Host, then checks the binding and draft revision again. File mentions fall back to their original text while metadata is unavailable. Reading progress and unsent drafts stay scoped to the client user and workspace. The Host checks directory links against the authorized root again on access.

Agent terminals keep their own control state while the panel is closed. Returning control is explicit. GitLab is an optional Forge provider. It accepts only configured hosts and requires a fresh decision from the initiating connection for each write, including each step of a review. A change to the account or authorization invalidates the pending operation.

Web plugins share the shell’s React modules. The loader tracks style ownership by plugin and path so a failed load or reload can remove its own styles. Root slots expose theme and media query subscriptions. Existing bundles can keep their tagged styles and the existing picker configuration still selects the directory provider.

The standard document tools use the new names. Explicit Office configurations and recorded tool calls remain readable. Scheduler submissions use the existing Session inbox. Optional to-do reminders reuse the logged message format so a restart can reconstruct their interval without rewriting released generations.

## Alternatives considered

Automatically trusting every account known to the GitLab CLI would give an unrelated login access to project actions. Capturing the active pane only after a file read would let a late response modify a new draft. Registering both document tool sets by default would present two ways to perform each operation to the model.

## Consequences

An owner may need to repeat a selection after switching accounts or editing a draft. An approved multi-step review can stop between requests. The scheduler store and the inbox commit independently. A process failure between message consumption and receipt persistence can leave delivery uncertain.
