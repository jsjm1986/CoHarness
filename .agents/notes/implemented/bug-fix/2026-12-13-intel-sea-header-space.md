# Agent Note: Keep Intel macOS executable code in place during SEA injection

Status: implemented

English | [中文](2026-12-13-intel-sea-header-space.zh.md)

## Problem

The official Node 24.24.0 Intel binary has 112 free bytes in its Mach-O header. Adding a single-executable application (SEA) segment and section takes 152 bytes. Moving the code to expand the header breaks thread-local initialization before the SDK can start.

## Decision

The pnpm patch for `@yao-pkg/pkg` checks the output copy with `vtool` on macOS before Intel SEA injection. An unsigned copy needs another 16 bytes for the final signature command. Below 168 bytes, Apple tools remove the original signature, UUID and source version from the copy. A second measurement rejects insufficient space. The SDK build verifies the signed output.

## Alternatives considered

Pinning an older Node patch release would delay security fixes. Editing the download would change the verified input for later builds.

## Consequences

Intel builds need Apple command line tools. A change to header layout can stop packaging with an explicit diagnostic. Native SDK and installed-wheel smoke tests still exercise the finished executable.
