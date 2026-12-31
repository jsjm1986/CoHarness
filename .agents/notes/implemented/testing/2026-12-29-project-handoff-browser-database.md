# Agent Note: PostgreSQL ownership in the Web handoff test

Status: implemented

English | [中文](2026-12-29-project-handoff-browser-database.zh.md)

## Problem

The handoff scenario checks competing answers, read-only access and invalidation while the owner has stopped the workbench. A database in the Gateway job cannot supply a browser worker in another job. Vitest can exit successfully with the only case skipped.

## Decision

The Web plan assigns the file to one serial process after selecting the scenario. The owning CI run creates a private PostgreSQL instance with local peer authentication, a private Unix socket and no TCP listener. Only that child receives the database address. The runner requires a successful Vitest process and a fresh report containing passing cases for the exact file. The fixture registers cleanup before acquiring the browser. The runner stops the database before removing its directory.

## Alternatives considered

Sharing a database across jobs would couple independent runs and let browser tests write outside their own fixture. Running a separate unconditional job would duplicate selection and charge unrelated changes for browser setup. Making local runs require PostgreSQL would also block developers replaying unrelated scenarios.

## Consequences

The selected CI worker needs PostgreSQL server and client binaries and a non-root account. Missing tools, failed startup, absent evidence and skipped cases fail verification. A local skip supplies no delivery evidence. The test still checks the committed project decision independently of the visible receipt and disallows automatic workbench startup.
