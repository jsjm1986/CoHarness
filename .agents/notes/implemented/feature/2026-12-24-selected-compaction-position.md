# Agent Note: Selected position for automatic compaction

Status: implemented

English | [中文](2026-12-24-selected-compaction-position.zh.md)

## Problem

The [routed compaction policy](../architecture/2026-07-20-routed-model-context-and-compaction-policy.md) triggers at the smaller of 80% of the window and the window minus the reserved output and headroom. A model with a 262K window and a 128K output cap therefore compacts at about 68K. The system prompt, tools, and retained conversation already occupy most of that, so a session compacts again shortly after each compaction. Only a deployment could change this, through `cordis.yml`; a person using the session could not trade longer replies for later compaction.

## Decision

Two plugins own the feature. [`dsh-compaction-threshold`](../../../../packages/compaction/compaction-threshold/README.md) owns the selection, its limits, its authorization, and the personal default. [`dsh-client-ui-compaction-threshold`](../../../../packages/client/ui-compaction-threshold/README.md) draws the slider through two generic context-panel slots of `ui-conversation`. A composition without them keeps the backend's own trigger.

The policy is a host service because Remote methods resolve one host service, while the compaction backend is mounted per agent preset. The backend answers the scoped `compaction/facts` event for its agents and passes the same facts to `thresholdTokens()`, so the slider and the trigger share one calculation.

A selection is a share of the window, so it survives a model change and is clamped to the new model's range. The smallest share leaves 48,000 tokens of conversation after a compaction; the largest leaves a reply of at least 32,000 tokens. Without a selection the backend rule applies. When that rule falls below the smallest share or has no answer, the position is 70% of the window, which is never earlier than the rule. A window too small for both limits keeps the backend rule and offers no slider.

A later position applies to the next request. An earlier one waits until the open turn ends, so moving the slider never condenses a running task. A position at or below current usage asks for confirmation with the expected size. In a project the session has one shared value, any member who can write may change it, and the conversation names that member. The personal default applies only to sessions started later, including subagent sessions. Share links have no access to the methods.

The token estimator underprices text such as Chinese. The limits and the expected size are scaled by what the provider counted for the latest request. After one summary, a step does not summarize that summary again; the next request's usage decides whether more is needed.

Step compaction pauses after three consecutive failures on one model. A successful compaction, a model change, or a new selection resumes it. The conversation shows a running, failed, or paused attempt.

## Alternatives considered

**Put the selection inside `dsh-compaction-basic`.** Its instances are isolated per preset, so Remote methods and settings would have no single owner, and another backend would need its own copy.

**Change the backend rule for everyone.** Deployments rely on the existing trigger, which also reserves the full output. The new position applies only where the policy plugin is mounted.

**Store an absolute token count.** It reads precisely but loses its meaning when the session switches to a model with another window.

**Make the usage bar itself draggable.** The bar reports usage; dragging it suggests that usage can be changed. A separate slider and a tick on the bar keep the two apart.

**Offer an off switch.** Without automatic compaction the session eventually fails on overflow. The largest position already delays it as far as a useful reply allows.

## Consequences

People can choose between longer replies and later compaction, and sessions on models with a large output cap no longer compact repeatedly. Later compaction sends more input tokens per request and shortens the largest possible reply; the panel shows that size.

`compaction/threshold` is a required session event. A build without it refuses to open a session in which someone selected a position or a personal default was applied; other sessions remain readable. The failure count is kept in memory and starts over with the process.

## Verification

`packages/compaction/compaction-threshold/tests` covers the limits, turn deferral, personal defaults, and project authorization. `packages/compaction/compaction-basic/tests/selected-position.spec.ts` covers the trigger, the single summary, and the failure pause. `apps/web/tests/compaction-position.e2e.ts` drives the assembled application from dragging and confirmation to the compaction. A manual run against a local stand-in for a relay with a 262K window and a 128K output cap covered failure, resumption, changes during a running task, and the phone layout. It exposed the repeated summary and the estimate error that the decision addresses.
