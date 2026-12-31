# Agent Note: Reserve shared resources across scheduled conversations

Status: implemented

English | [中文](2026-12-27-scheduled-shared-resources.zh.md)

## Problem

A phone inspection can outlast the half hour before another conversation needs the same screen. Both inbox deliveries can succeed while the first task is still tapping. A camera on another port should stay available throughout.

## Decision

[Schedule](../../../../packages/schedule/schedule/README.md#understand-the-implementation) mounts a Cordis plugin that arbitrates named resources at the first step of a scheduled turn. The inbox records the names when the Host accepts the delivery. Later edits apply to future deliveries. A periodic batch uses the union. One FIFO per execution target and name lets a task start only when first on every requested queue. Waiting leaves the schedule writer and unrelated conversations free.

The last tool to arm the Host timer can belong to a different Session. The [execution provider](../../../../packages/context/gateway-execution/README.md#execution-authorization) clears that tool’s identity at background entry. Each task saves references from its creating or editing request and copies them into the inbox with the resource names. Separate batches for different scopes prevent one task from running with another’s permissions. A legacy row has no evidence of its creator and requires explicit recreation.

The Gateway uses resource keys returned by PostgreSQL to notify overlapping observers. When an enqueue or an observation removes expired tickets, notification follows the commit, even if the observed ticket is missing. A batch visits each affected key once and signals each observer once, even when several keys overlap. A local notification only prompts another database read. Timeout, cancellation and notification all release the local registration. The holder can receive one anonymous notice. A waiting conversation learns about handoff through its logged grant. Neither message conveys another task's instructions or authorizes replies. The grant covers the whole turn and any tracked jobs it registered. Cancelling a waiter removes it immediately. Cancelling a holder leaves time for tools to settle before release.

## Alternatives considered

**Ask the two models to negotiate.** Both could see an idle device before either claims it. Unattended reminders also lack a human prompt authorizing cross-chat messaging.

**Lock individual device commands.** Switching conversations between a screenshot and a tap can invalidate the target. A single global queue would also block unrelated devices.

## Consequences

The [task editor](../../../../docs/user/guide/schedule.md) accepts stable names for phones, peripherals or accounts. Users must agree on each name. Managed Hosts in the same organization use a PostgreSQL ticket per computer and resource set. One transaction orders conflicting sets without partial ownership. A receipt expires only before acknowledgment. A lost connection proves nothing about physical work. Confirmed tickets survive until explicit release or confirmed process stop. Standalone Hosts coordinate locally. Manual operations, detached processes and mismatched resource names bypass these queues. A stalled holder blocks successors until it finishes or is stopped. A later single-device request waits behind an earlier request for a set that includes it.

A local Node 25.8.1 probe dispatched 30,000 first steps without resource names per process after 5,000 warmups. Across three alternating runs per case, median dispatch time rose from 56.6 to 71.7 ms, peak RSS from 92.2 to 93.6 MiB and post-GC heap from 11.71 to 11.83 MiB. The added listener costs about 0.5 µs per dispatch. The [Web replay](../../../../apps/web/tests/schedule-after.e2e.ts) checks that the waiting model receives no call until handoff.
