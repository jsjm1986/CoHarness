# Agent Note: Cancel pending ACP admission and retain failed Claude prompts

Status: implemented

English | [中文](2026-12-12-subagent-admission-and-results.zh.md)

## Problem

A one-shot ACP request could lose cancellation while waiting for a process. A Claude member could record a failed result as consumed when the SDK reported a success subtype together with an error flag.

## Decision

Forward cancellation during allocation and release the forwarding listener once allocation settles. The provider reaps late handles before any handshake. Claude members require a success subtype with no error flag before acknowledging the prompt.

## Alternatives considered

Leaving the allocation signal connected throughout the run would allow process termination to preempt cooperative cancellation. Accepting a subtype alone would discard the SDK failure indication.

## Consequences

Live ACP requests keep their existing cancellation and teardown procedure. The Claude binding retains the pending prompt and the prior consumed message after a flagged result.
