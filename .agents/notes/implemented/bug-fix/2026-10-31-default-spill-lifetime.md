# Agent Note: Default spill storage owns its exit cleanup

Status: implemented

English | [中文](2026-10-31-default-spill-lifetime.zh.md)

## Problem

Importing subprocess output helpers registered a process-exit callback even when no default spill directory existed. Re-imported provider modules accumulated unused callbacks and triggered listener warnings during lifecycle tests, obscuring actual ownership failures.

## Decision

Each local provider, SSH process owner, or bare fallback launch owns the directory it first allocates. The owner registers its exit callback after successful allocation and removes it after collection settles at retirement. Import and caller-owned storage register no default cleanup. Disposal removes an empty directory and preserves completed output. An external cleanup that removes a live owner’s directory causes later spills in that owner to retain only their in-memory tails.

## Alternatives considered

**Raise the process listener limit.** The limit would conceal callbacks with no resource to clean.

**Remove exit cleanup.** Empty directories would remain after normal process termination.

## Consequences

A replacement service allocates its own directory. Retained output outlives the service that produced it and remains available from the published spill path until external cleanup. Spill limits and collector append semantics are defined by the [complete-write note](2026-10-25-subprocess-complete-spill-writes.md).

## Verification

Isolated Node processes count callbacks at import, selection of caller storage, repeated allocation by one owner, and retirement. The exit and disposal cases remove empty directories and preserve completed files. The runtime replacement test reads the original spill after disposal, then verifies new storage and the absence of outgoing listeners. A staged pipe delivery verifies that native range exit precedes the last collection and that a direct observation failure also seals the spill before retirement. The bare launch test verifies listener removal after synchronous spawn failure.
