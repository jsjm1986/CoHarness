# Agent Note: Observe command input and Agent creation from admission

Status: implemented

English | [中文](2026-12-12-command-and-agent-ownership.zh.md)

## Problem

An Agent can become idle with parked input. It can also lose an input before any turn claims it. In both cases a successful native command alone cannot establish that the input ran. A caller can also unload while its new Agent is waiting for a writer.

## Decision

The SDK tracks each command’s user message ids until the receiving Agent claims them. At idle, parked input reports `blocked` and withdrawn input reports `aborted`. A claimed turn supplies its own response and finish reason. The bare creation method delegates to `createAgent` with the accessing context, so the calling fiber can cancel the initial storage request.

## Alternatives considered

Waiting for a future claim can keep a parked command open indefinitely. Waiting for a storage provider to respond before observing caller disposal also holds the Session id for an unbounded interval.

## Consequences

Both SDKs receive one terminal result for the original command. Releasing a parked message later cannot issue another completion. An unloaded caller releases its reserved id before a delayed writer arrives. The factory closes that writer without publishing the abandoned Agent.
