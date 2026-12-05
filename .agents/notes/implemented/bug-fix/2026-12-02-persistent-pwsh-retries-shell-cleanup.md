# Agent Note: Persistent PowerShell retries shell cleanup

Status: implemented

English | [中文](2026-12-02-persistent-pwsh-retries-shell-cleanup.zh.md)

## Problem

A failed terminal close leaves a live backend session. If the persistent PowerShell tool creates a replacement before that close succeeds, it overwrites the terminal ID it uses for plugin disposal and can leave the first shell alive with its background jobs.

## Decision

The tool invalidates command reuse when shell cleanup starts. It retains the terminal ID until the close succeeds. Each later call retries cleanup before starting a replacement. The terminal service joins concurrent attempts to close the same session, including a close started by the agent or tool's disposal. The tool releases its old cache effect before publishing the replacement.

## Alternatives considered

**Reuse the same shell when close fails.** A terminal backend can fail after sending a signal or stopping input, so a reported close failure does not establish that the shell can accept another command.

**Start a replacement and rely on agent disposal.** The tool can unload while its agent remains live. Retaining the terminal ID keeps the tool able to close the shell through its own lifecycle.

## Consequences

A persistent close failure reaches the next caller as a cleanup error. Successful retry allows that call to start a fresh shell. The [terminal service](../../../../packages/terminal/terminal/README.md) keeps owner-scoped teardown responsible for terminal sessions even if tool disposal also reports a failed close.
