# Agent Note: Drain accepted Agent work on release

Status: implemented

English | [中文](2026-12-01-runtime-work-retirement.zh.md)

## Problem

An Agent can still own queued dispatch, storage publication, or provider work when a plugin or its dependency leaves. A queue that fails before settling its head can prevent shutdown. A write or request that outlives its owner can report completion before the underlying work settles.

## Decision

The PTC executor cancels and drains every accepted program. A scheduler failure closes admission and remains the failure reported by the program. Agent startup can stop waiting for persistence, and declarative resume owns its writer under the persistence dependency. A confirmed Session append retains its publication barrier through notification and deferred detach. Agent disposal signals cancellation before waiting for confirmations because the writer can require that signal to settle. Default-model settings close admission when owner withdrawal begins and drain accepted writes before releasing the Settings registration.

Compaction owns its cancellation and incremental tool-pairing cache. A successful summary and its replacement publish in one Session batch. A failed replacement records already completed model work in its closing event for replay. An unpriced historical edit can leave an estimated token total below the minimum known price. A later priced replacement restores that minimum without rewriting the historical log.

The adapter owns installed Provider instances. Managed routes use governance-issued credential references and withdraw with governance. Origin marking survives the runtime’s own cancellation envelope. Normal early stream close awaits cleanup, and a watchdog can end the caller’s wait on an abandoned read.

## Alternatives considered

Copying a provider-local promise or clearing the ordered queue alone would leave accepted work outside its teardown owner. Flooring each estimate at zero would discard the known replacement price. Using the live measurement’s per-node index in the persistent projection would make its state grow with every surface node.

## Consequences

Tests fence teardown against pending tool execution, persistence startup, confirmed writes, and settings writes. The keyless headless transcript covers an inline tag split across model chunks. [Agent lifecycle](../../../../packages/core/agent-loop/README.md) and [model-request recovery](../architecture/2026-06-21-bounded-llm-request-recovery.md) retain the surrounding composition rules.

The source-level guard benchmark sent 80,000 ordinary text deltas through the complete stream. Three fresh Node processes per revision each ran seven timed samples after warm-up. On the same Mac, the median process result moved from 79.61 ms to 46.88 ms, peak RSS from 99.14 MiB to 90.03 MiB, and post-GC RSS from 95.95 MiB to 86.81 MiB.
