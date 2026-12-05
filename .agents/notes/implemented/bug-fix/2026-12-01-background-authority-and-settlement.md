# Agent Note: Bind background authority and settlement to their owner

Status: implemented

English | [中文](2026-12-01-background-authority-and-settlement.zh.md)

## Problem

Driving an Agent turn from an HTTP callback can carry the caller’s request context into queued work after that request exits. A Webhook route can also outlive the dependencies needed to roll back an incomplete dispatch. A model iterator can stop waiting before its transport confirms cancellation, leaving an unsettled permit.

## Decision

The Agent driver clears request-scoped state through `agent/background`. Managed Session references resolve the author from the exact admitted message, then check current access to the target and referenced Sessions. The Webhook provider holds a verified dispatch identity only during admission and drains accepted dispatches and rollback before releasing its route and dependencies.

A model adapter can supply transport completion evidence after the caller stops waiting. Callers obey their cleanup deadlines and leave an unconfirmed permit uncertain. Only terminal evidence for that physical request releases it, including a late cancellation acknowledgement.

## Alternatives considered

Expiring the HTTP assertion at the end of its callback covers interactive calls but does not identify the author of a different queued message. Releasing a permit at iterator timeout would count capacity as free while the provider can still be sending.

## Consequences

PostgreSQL tests verify an admitted author’s read access changes with source Session visibility. Cordis tests cover dispatch and rollback ownership. Native fetch, DeepSeek and Pi/OpenAI tests distinguish cancellation requests from transport acknowledgement. The service rules are documented in [Gateway Execution](../../../../packages/context/gateway-execution/README.md) and [LLM streaming](../../../../docs/subsystems/llm-streaming.md).
