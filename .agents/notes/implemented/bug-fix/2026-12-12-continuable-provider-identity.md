# Agent Note: Bind continuable admission to one provider registration

Status: implemented

English | [中文](2026-12-12-continuable-provider-identity.zh.md)

## Problem

Capabilities and route defaults could come from one registration while the child preparation callback came from a later registration under the same name.

## Decision

Capture the registration with the capability check. Verify it before and after the asynchronous provider call and again under the child lock before materialization.

## Alternatives considered

Provider object equality alone misses removal followed by registration of the same object. Resolving by name again would require repeating the entire request preparation.

## Consequences

A changed registration produces `PROVIDER_CHANGED` and releases the child name and ownership hold. The caller can retry. Existing durable children still resume without their creation provider.
