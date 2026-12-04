# Agent Note: Drain in-flight pwsh output before accepting a partial capture

Status: implemented

English | [中文](2026-12-04-pwsh-in-flight-drain-before-partial.zh.md)

## Problem

A persistent pwsh send can settle with `stdin_read` while the shell's output bytes are still in flight: under CI load the reader trails the writer, the quiet window closes early, and large-output commands keep producing after a transient input-wait observation. [The pwsh tool](../../../../packages/shell/tool-pwsh-persistent/src/index.ts) accepted that truncated capture immediately, returning empty or partial command output and leaving the unread flood to corrupt the next command's capture window — the `preserves cwd and environment across calls` suite failed on exactly this cascade.

## Decision

The pwsh tool and its deliberate twin `dsh-tool-bash-persistent` drain before falling back. A `stdin_read` settle without the end marker now re-reads the scrollback: while the capture keeps growing, output is still arriving and the wait continues for the end marker the completion actually prints; only a capture quiet across the bounded drain reads is the interrupt, replaced-shell, or interactive-child case whose marker never comes, and only that case returns partial output. The command deadline bounds the drain, so an unbounded producer still ends in the timeout path.

## Alternatives considered

**Settle later in the terminal-bash backend.** The backend cannot know the wrapper's end-marker nonce; completion is a tool-level protocol fact, so enforcement belongs in the tool that owns the markers.

**Wait a fixed grace without growth detection.** A clock bound either truncates slow floods or needlessly delays the interactive-child fallback; growth is the actual distinguisher between output in flight and a marker that never comes.

**Keep accepting the truncated capture.** The truncation silently corrupts both the current result and every following capture in the same session.

## Consequences

Completed commands no longer return truncated output under reader starvation or flood conditions. An interactive child or interrupted shell pays the bounded drain reads before its partial fallback, and a genuinely unbounded producer is still ended by the command deadline rather than the drain.

## Verification

[The tool suites](../../../../packages/shell/tool-pwsh-persistent/tests/tools.spec.ts) pin the drain-to-completion path, the torn-marker fallback, and the deadline-bounded flood; [the Loader composition suite](../../../../packages/shell/tool-pwsh-persistent/tests/loader-composition.spec.ts) exercises the large-output cascade end to end.
